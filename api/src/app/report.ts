// 보고(FR-23, AC-25, ADR-17): 기준 시점·시장 거래일·통화·비용·현금·보유·미체결·대사의 잠정/확정과
// candidate → approval → intent → attempt → order → fill → ledger → reconciliation ID 연결을 로컬 파일로 낸다.
// 보고는 읽기뿐이다 — 브로커를 부르지 않고 주문을 다시 내지 않는다(보고 재생성 = 주문 재실행 0).
// 전달(파일 쓰기)이 실패하면 실패를 기록하고 운영 세션을 멈춘다. 재개는 수동(qh resume)이다. 보고 실패를 거래 실패로 다루지 않는다.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { canonicalize, sha256Hex } from '../domain/canonical.ts';
import { formatInstant, parseLocalDate, type Instant } from '../domain/clock.ts';
import { Decimal, type CurrencyCode } from '../domain/decimal.ts';
import { DomainError } from '../domain/errors.ts';
import type { LedgerEvent } from '../domain/ledger.ts';
import { ORDER_TERMINAL } from '../domain/order-state.ts';
import { formatAmount } from '../domain/valuation.ts';
import type { OwnerAuth } from './approval-service.ts';
import { auditInput, auditRejection, reject, type ExecDeps } from './exec-common.ts';
import type { IntentRow, ReportRow } from './oms-ports.ts';
import { loadAssets } from './services.ts';

type Json = null | boolean | string | number | Json[] | { [k: string]: Json };

export type DeliveryStatus = ReportRow['deliveryStatus'];

/** 전달 경계. 구현은 로컬 파일 하나다(외부 전송 없음). 실패하면 던진다. */
export interface ReportSink {
  /** json·md 본문을 내보내고 json 파일 경로를 돌려준다. */
  deliver(reportId: string, json: string, markdown: string): Promise<string>;
}

/** `<dir>/<report_id>.json` · `.md`. 임시 파일에 쓴 뒤 옮겨 반쯤 쓰인 파일이 남지 않게 한다. */
export function fileReportSink(dir: string): ReportSink {
  return {
    deliver: (reportId, json, markdown) => {
      mkdirSync(dir, { recursive: true });
      const jsonPath = `${dir}/${reportId}.json`;
      for (const [path, body] of [[jsonPath, json], [`${dir}/${reportId}.md`, markdown]] as const) {
        writeFileSync(`${path}.tmp`, body, { mode: 0o644 });
        renameSync(`${path}.tmp`, path);
      }
      return Promise.resolve(jsonPath);
    },
  };
}

export interface ReportRequest {
  readonly accountId: string;
  /** 보고 대상 거래일(YYYY-MM-DD). */
  readonly tradingDate: string;
  readonly sink: ReportSink;
  /** 합성 전달 실패 주입. FAILED = 전달 불가, UNKNOWN = 전달 여부를 모름. 둘 다 파일을 쓰지 않는다. */
  readonly injectDelivery?: 'FAILED' | 'UNKNOWN';
}

export interface ReportResult {
  readonly report: ReportRow;
  readonly created: true;
  readonly filePath: string | null;
  /** 이 보고 때문에 세션이 멈췄는가(전달 실패·unknown). */
  readonly sessionStopped: boolean;
  /** 이 보고가 부른 브로커 호출 수. 항상 0이다. */
  readonly brokerCalls: 0;
}

const KNOWN_MARKETS = ['US', 'KR'] as const;

const amount = (d: Decimal, c: CurrencyCode): string => formatAmount(d, c);

/** 한 주문 의도에 딸린 원장 사건: 그 주문을 부모로 하는 체결 사건과, 그 체결을 부모로 하는 수수료·결제 사건. */
function ledgerEventsOfIntent(ledger: readonly LedgerEvent[], intentId: string): LedgerEvent[] {
  const trades = new Set(ledger.filter((e) => e.parentRef === intentId).map((e) => e.eventId));
  return ledger.filter((e) => e.parentRef === intentId || (e.parentRef !== null && trades.has(e.parentRef)));
}

interface Facts {
  readonly [k: string]: Json;
}

/** 읽기 전용 스냅샷에서 보고 사실(facts)을 모은다. 시계·저장소 값만 쓰고 브로커는 부르지 않는다. */
async function gatherFacts(deps: ExecDeps, accountId: string, tradingDate: string): Promise<{ facts: Facts; finality: 'PROVISIONAL' | 'FINAL'; reconId: string | null }> {
  return deps.oms.read(async (tx) => {
    const view = { ...deps, store: tx.store };
    const assets = await loadAssets(view, accountId);
    const asOf: Instant = deps.clock.now();
    const intents: readonly IntentRow[] = await tx.intents(accountId);
    const ledger = await tx.store.ledgerAll(accountId);
    const recon = await tx.store.latestReconciliation(accountId);
    const unknown = intents.filter((i) => i.status === 'UNKNOWN').map((i) => i.intentId);

    // 확정은 대사가 READY이고 그 뒤 원장이 바뀌지 않았고 UNKNOWN 주문이 없을 때뿐이다(그 밖은 모두 잠정).
    const finality: 'PROVISIONAL' | 'FINAL' = assets.reconciliation.state === 'READY' && unknown.length === 0 ? 'FINAL' : 'PROVISIONAL';

    const marketSessions = KNOWN_MARKETS.map((market) => {
      const marketDate = deps.calendar.check(market, asOf).date;
      let session: Json;
      try {
        const day = deps.calendar.sessionOn(market, tradingDate);
        session = { market, date: tradingDate, session_type: day.sessionType, open_at: day.openAt === null ? null : formatInstant(day.openAt), close_at: day.closeAt === null ? null : formatInstant(day.closeAt) };
      } catch (e) {
        if (!(e instanceof DomainError) || e.code !== 'CALENDAR_DATE_UNSUPPORTED') throw e;
        session = { market, date: tradingDate, session_type: 'CALENDAR_DATE_UNSUPPORTED', open_at: null, close_at: null };
      }
      return { market, as_of_market_date: marketDate, report_date_session: session };
    });

    const costs = new Map<CurrencyCode, { fee: Decimal; fills: number }>();
    const chains: Json[] = [];
    for (const i of intents) {
      const fills = await tx.fills(i.intentId);
      const attempt = await tx.attempt(i.intentId);
      const order = await tx.brokerOrder(i.intentId);
      for (const f of fills) {
        const c = costs.get(f.currency) ?? { fee: Decimal.ZERO, fills: 0 };
        costs.set(f.currency, { fee: c.fee.add(f.fee), fills: c.fills + 1 });
      }
      const events = ledgerEventsOfIntent(ledger, i.intentId);
      const topSeq = events.reduce((m, e) => Math.max(m, e.seq), 0);
      chains.push({
        candidate_id: i.candidateId,
        approval_id: i.approvalId,
        intent_id: i.intentId,
        attempt_id: attempt?.attemptId ?? null,
        broker_order_id: order?.brokerOrderId ?? attempt?.brokerOrderId ?? null,
        fill_ids: fills.map((f) => f.fillId),
        ledger_event_ids: events.map((e) => e.eventId),
        // 이 사슬의 마지막 원장 사건까지 본 대사만 연결한다. 그 뒤에 일어난 일이면 아직 대사되지 않았다(null).
        reconciliation_id: recon !== undefined && recon.ledgerSeq >= topSeq ? recon.reconId : null,
      });
    }

    const openOrders = intents.filter((i) => !ORDER_TERMINAL.includes(i.status));
    const history = await tx.store.policyHistory(accountId);
    const reconState = assets.reconciliation.state;

    const facts: Facts = {
      schema_version: 1,
      environment: 'SYNTHETIC',
      account_id: accountId,
      trading_date: tradingDate,
      as_of: formatInstant(asOf),
      market_dates: marketSessions,
      currencies: assets.account.currencies.map((c) => c),
      finality,
      reconciliation: {
        state: reconState,
        recon_id: assets.reconciliation.reconId,
        run_at: assets.reconciliation.runAt,
        ledger_seq_at_recon: recon?.ledgerSeq ?? null,
        ledger_seq_now: assets.ledgerSeq,
        stale: assets.reconciliation.stale,
        reasons: assets.envelopeReasons.map((r) => r.code),
      },
      cash: assets.valuation.cash.map((c) => ({
        currency: c.currency,
        settled_cash: amount(c.settledCash, c.currency),
        reserved: amount(c.reserved, c.currency),
        available: c.available === null ? null : amount(c.available, c.currency),
        unsettled_proceeds: amount(c.unsettledProceeds, c.currency),
      })),
      positions: assets.valuation.positions.map((p) => ({
        instrument_id: p.instrumentId,
        currency: p.currency,
        quantity: p.quantity.toString(),
        reserved_quantity: p.reservedQuantity.toString(),
        cost_basis: p.costBasis.state === 'READY' ? amount(p.costBasis.value, p.currency) : null,
        cost_basis_state: p.costBasis.state,
      })),
      open_orders: openOrders.map((i) => ({ intent_id: i.intentId, status: i.status, instrument_id: i.instrumentId, side: i.side, quantity: i.quantity.toString(), filled_qty: i.filledQty.toString() })),
      unknown_orders: unknown,
      costs: [...costs.entries()].map(([currency, c]) => ({ currency, total_fees: amount(c.fee, currency), fill_count: c.fills })),
      id_chains: chains,
      ledger_seq: assets.ledgerSeq,
      sources: { policy_version_id: history.activeVersionId, calendar_version: deps.calendar.version },
      broker_calls_by_report: 0,
    };
    return { facts, finality, reconId: assets.reconciliation.reconId };
  });
}

export type ReportRelation = 'FIRST' | 'REGENERATED' | 'FINALIZES' | 'CORRECTS';

/** 같은 계좌·거래일의 직전 보고와의 관계. 같은 내용이면 재생성, 잠정→확정이면 확정, 그 밖의 달라진 내용은 정정이다. */
function relationTo(prev: ReportRow | undefined, contentHash: string, finality: 'PROVISIONAL' | 'FINAL'): ReportRelation {
  if (prev === undefined) return 'FIRST';
  if (prev.contentHash === contentHash) return 'REGENERATED';
  return prev.finality === 'PROVISIONAL' && finality === 'FINAL' ? 'FINALIZES' : 'CORRECTS';
}

const STATE_KO: Readonly<Record<string, string>> = { READY: '일치', PROVISIONAL: '잠정', BLOCKED: '차단(불일치)', UNKNOWN: '미실행' };

/** 사람이 읽는 보고. 잠정 보고에는 '확정'이라는 말을 쓰지 않는다. */
export function renderMarkdown(content: { readonly [k: string]: Json }, reportId: string, finality: 'PROVISIONAL' | 'FINAL'): string {
  const rec = content['reconciliation'] as { [k: string]: Json };
  const lines: string[] = [];
  lines.push(`# 보고 ${reportId}`, '');
  lines.push(`- 구분: ${finality === 'FINAL' ? '확정(FINAL)' : '잠정(PROVISIONAL)'}`);
  lines.push(`- 계좌: ${String(content['account_id'])} (SYNTHETIC)`);
  lines.push(`- 거래일: ${String(content['trading_date'])}`);
  lines.push(`- 기준 시점: ${String(content['as_of'])}`);
  lines.push(`- 대사: ${STATE_KO[String(rec['state'])] ?? String(rec['state'])} (${String(rec['recon_id'] ?? '없음')})${rec['stale'] === true ? ' — 마지막 대사 뒤 원장이 바뀜' : ''}`);
  const rel = content['relation'] as { [k: string]: Json };
  lines.push(`- 관계: ${String(rel['kind'])}${rel['supersedes'] === null ? '' : ` (이전 ${String(rel['supersedes'])})`}`, '');
  lines.push('## 현금');
  for (const c of content['cash'] as { [k: string]: Json }[]) {
    lines.push(`- ${String(c['currency'])}: 결제 ${String(c['settled_cash'])} · 예약 ${String(c['reserved'])} · 가용 ${String(c['available'] ?? '알 수 없음')} · 미결제 ${String(c['unsettled_proceeds'])}`);
  }
  lines.push('', '## 보유');
  for (const p of content['positions'] as { [k: string]: Json }[]) {
    lines.push(`- ${String(p['instrument_id'])}: ${String(p['quantity'])}주 · 예약 ${String(p['reserved_quantity'])} · 장부원가 ${String(p['cost_basis'] ?? '알 수 없음')} ${String(p['currency'])}`);
  }
  lines.push('', '## 미체결');
  const open = content['open_orders'] as { [k: string]: Json }[];
  if (open.length === 0) lines.push('- 없음');
  for (const o of open) lines.push(`- ${String(o['intent_id'])}: ${String(o['status'])} ${String(o['side'])} ${String(o['instrument_id'])} ${String(o['filled_qty'])}/${String(o['quantity'])}`);
  lines.push('', '## 비용');
  const costs = content['costs'] as { [k: string]: Json }[];
  if (costs.length === 0) lines.push('- 체결 없음');
  for (const c of costs) lines.push(`- ${String(c['currency'])}: 수수료 ${String(c['total_fees'])} (${String(c['fill_count'])}건)`);
  lines.push('', '## ID 연결 (candidate → approval → intent → attempt → order → fill → ledger → reconciliation)');
  const chains = content['id_chains'] as { [k: string]: Json }[];
  if (chains.length === 0) lines.push('- 없음');
  for (const ch of chains) {
    lines.push(`- ${String(ch['candidate_id'])} → ${String(ch['approval_id'])} → ${String(ch['intent_id'])} → ${String(ch['attempt_id'] ?? '-')} → ${String(ch['broker_order_id'] ?? '-')} → [${(ch['fill_ids'] as string[]).join(', ')}] → [${(ch['ledger_event_ids'] as string[]).join(', ')}] → ${String(ch['reconciliation_id'] ?? '대사 전')}`);
  }
  lines.push('', '브로커 호출: 0건(보고는 읽기만 한다).', '');
  return lines.join('\n');
}

/**
 * 보고를 만들고 전달한다. 같은 상태에서 다시 만들면 새 보고(REGENERATED)가 남을 뿐 주문·원장·예약은 바뀌지 않는다.
 * 전달이 실패(FAILED)하거나 알 수 없으면(UNKNOWN) 보고 행에 그대로 기록하고, 운영 세션이 ACTIVE였다면 STOPPED로 바꾼다.
 */
export function generateReport(deps: ExecDeps, auth: OwnerAuth, req: ReportRequest): Promise<ReportResult> {
  return auditRejection(deps, auth, 'report', req.accountId, 'account', req.accountId, async () => {
    try {
      parseLocalDate(req.tradingDate);
    } catch {
      throw reject('SCHEMA_REQUIRED_FIELD_MISSING', '--date must be a real calendar date (YYYY-MM-DD)', { field: 'date' });
    }
    if ((await deps.store.account(req.accountId)) === undefined) throw reject('ACCOUNT_MISMATCH', 'unknown account', { account_id: req.accountId });

    const { facts, finality, reconId } = await gatherFacts(deps, req.accountId, req.tradingDate);
    const contentHash = sha256Hex(canonicalize(facts));
    const history = (await deps.oms.reports(req.accountId)).filter((r) => r.tradingDate === req.tradingDate);
    const prev = history.at(-1);
    const generation = (await deps.oms.reports(req.accountId)).length + 1;
    const reportId = `RPT-${sha256Hex(`${req.accountId}|${req.tradingDate}|${contentHash}|${generation}`).slice(0, 16)}`;
    const content: { readonly [k: string]: Json } = { ...facts, relation: { kind: relationTo(prev, contentHash, finality), supersedes: prev?.reportId ?? null, generation } };

    let delivery: DeliveryStatus = 'DELIVERED';
    let filePath: string | null = null;
    if (req.injectDelivery !== undefined) {
      delivery = req.injectDelivery;
    } else {
      try {
        const reportJson = JSON.stringify({ report_id: reportId, finality, content_hash: contentHash, content }, null, 2);
        filePath = await req.sink.deliver(reportId, `${reportJson}\n`, renderMarkdown(content, reportId, finality));
      } catch {
        delivery = 'FAILED';
      }
    }

    const now = deps.clock.now();
    const report: ReportRow = { reportId, accountId: req.accountId, tradingDate: req.tradingDate, finality, reconId, content, contentHash, filePath, deliveryStatus: delivery, createdAt: now };
    let sessionStopped = false;
    await deps.oms.transact(async (tx) => {
      await tx.insertReport(report);
      await tx.insertOutbox({
        outboxId: `OUT-${reportId}`,
        kind: 'DELIVER_REPORT',
        refId: reportId,
        payload: { report_id: reportId, account_id: req.accountId },
        status: delivery === 'DELIVERED' ? 'DONE' : delivery === 'FAILED' ? 'FAILED' : 'UNKNOWN',
        createdAt: now,
        updatedAt: now,
      });
      if (delivery !== 'DELIVERED') {
        const s = await tx.session();
        if (s?.status === 'ACTIVE') {
          await tx.setSession({ status: 'STOPPED', reasonCode: 'REPORT_DELIVERY_FAILED', changedBy: auth.principalId ?? 'SYSTEM', changedAt: now });
          sessionStopped = true;
        }
      }
      await tx.audit(auditInput(deps, auth, 'report', req.accountId, 'report', reportId, delivery === 'DELIVERED' ? 'ALLOWED' : 'REJECTED', delivery === 'DELIVERED' ? null : 'REPORT_DELIVERY_FAILED', { finality, delivery_status: delivery }));
    });
    return { report, created: true as const, filePath, sessionStopped, brokerCalls: 0 as const };
  });
}
