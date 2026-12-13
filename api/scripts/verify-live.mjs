/* global fetch */
// 떠 있는 API(memory 저장소, 데모 계좌 켜짐)를 실제 HTTP로 부르고 F01 oracle·405·401/403·health와 대조한다.
// 사용: node scripts/verify-live.mjs http://127.0.0.1:4310   (실패가 하나라도 있으면 exit 1)
import { readFileSync } from 'node:fs';

const base = (process.argv[2] ?? '').replace(/\/$/, '');
if (!/^https?:\/\/[^/\s]+$/.test(base)) {
  console.error('usage: node scripts/verify-live.mjs <base url>');
  process.exit(2);
}
const token = readFileSync(new URL('../fixtures/core-v1/preview-viewer.token', import.meta.url), 'utf8').trim();

async function call(method, path, auth = token) {
  const r = await fetch(base + path, { method, headers: auth === null ? {} : { authorization: `Bearer ${auth}` } });
  const text = await r.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: r.status, body, text };
}

let failed = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`);
}

const usd = (j) => j.data.cash.find((c) => c.currency === 'USD');
const pos = (j, id) => j.data.positions.find((p) => p.instrument_id === id);

// F01 oracle(기획서 9.1): (현금, 예약, 가용, 보유) 단계별
const stages = [
  ['DEMO-F01-S0', ['1000.00', '303.00', '597.00', '0']],
  ['DEMO-F01-S1', ['900.00', '202.00', '598.00', '1']],
  ['DEMO-F01-S2', ['702.00', '0.00', '602.00', '3']],
];
for (const [id, want] of stages) {
  const r = await call('GET', `/api/v1/accounts/${id}/assets`);
  const u = r.body && usd(r.body);
  check(`${id} 200`, r.status, 200);
  check(`${id} (현금,예약,가용,보유)`, u ? [u.settled_cash, u.reserved, u.available, pos(r.body, 'SYN-US-A').quantity] : null, want);
}
const s2 = (await call('GET', '/api/v1/accounts/DEMO-F01-S2/assets')).body;
const p = pos(s2, 'SYN-US-A');
check('F01 원가·평가·손익', [p.cost_basis.amount, p.market_value.amount, p.unrealized_pnl.amount], ['298.00', '300.00', '2.00']);
check('F01 FX 없음 → 통합 순자산 UNKNOWN', [s2.data.combined_net_worth.state, s2.data.combined_net_worth.amount, s2.data.combined_net_worth.reason.code], ['UNKNOWN', null, 'FX_UNVERIFIED']);
check('F01 봉투 필드', ['schema_version', 'request_id', 'correlation_id', 'as_of', 'state', 'data_version', 'source_ref'].every((k) => k in s2) && s2.page.complete === true, true);

// 시세 상태·원가·대사
const q = (await call('GET', '/api/v1/accounts/DEMO-QUOTE-STATES/assets')).body;
check('시세 STALE/MISSING/PARTIAL', ['SYN-US-E', 'SYN-KR-A', 'SYN-KR-E'].map((id) => pos(q, id).price.state), ['STALE', 'MISSING', 'PARTIAL']);
check('시세 비정상이면 가격·평가 없음', ['SYN-US-E', 'SYN-KR-A', 'SYN-KR-E'].map((id) => [pos(q, id).price.price, pos(q, id).market_value.amount]), [[null, null], [null, null], [null, null]]);
const c = pos((await call('GET', '/api/v1/accounts/DEMO-COST-UNKNOWN/assets')).body, 'SYN-US-A');
check('원가 누락 → UNKNOWN(0 아님)', [c.cost_basis.state, c.cost_basis.amount, c.unrealized_pnl.state], ['UNKNOWN', null, 'UNKNOWN']);
for (const [id, want] of [['READY', 'READY'], ['BLOCKED', 'BLOCKED'], ['PROVISIONAL', 'PROVISIONAL']]) {
  const r = (await call('GET', `/api/v1/accounts/DEMO-RECON-${id}/assets`)).body;
  check(`대사 ${id}`, [r.state, r.data.reconciliation.state], [want, want]);
}

// M3 oracle: PF-F04(편차 6%p · turnover 0.06 · 상한 0.10 → 후보), PF-F03(9주 909 > 가용 900 → BLOCKED, 8주 808 → 후보)
const f04 = (acct, what) => call('GET', `/api/v1/accounts/${acct}/${what}`);
const f04Policy = (await f04('DEMO-PF-F04', 'policies')).body;
check('PF-F04 정책 v1 활성 · hash 있음', [f04Policy.data.length, f04Policy.data[0].version, f04Policy.data[0].active, /^[0-9a-f]{64}$/.test(f04Policy.data[0].content_hash)], [1, 1, true, true]);
const f04Dec = (await f04('DEMO-PF-F04', 'rebalances')).body.data[0];
check('PF-F04 판단: 후보 · 편차 0.06 · turnover 0.06', [f04Dec.result, f04Dec.snapshot.max_abs_deviation, f04Dec.snapshot.turnover], ['CANDIDATE', '0.060000', '0.060000']);
const f04Cand = (await f04('DEMO-PF-F04', 'candidates')).body.data;
check('PF-F04 후보: A 6주 매도 @100.00 · 만료 = 생성+15분(장중)', f04Cand.map((x) => [x.instrument_id, x.side, x.quantity, x.limit_price, x.status, x.created_at, x.expires_at]), [['SYN-US-A', 'SELL', '6', '100.00', 'ACTIVE', '2027-03-10T14:30:00Z', '2027-03-10T14:45:00Z']]);
const f03Dec = (await f04('DEMO-PF-F03', 'rebalances')).body.data;
const f03Band = f03Dec.find((d) => d.trigger_type === 'BAND');
check('PF-F03 밴드 목표 9주 → BLOCKED(INSUFFICIENT_AVAILABLE_CASH) · 909 > 900 · 최대 8주 · 수량 축소 없음', [f03Band.result, f03Band.reasons[0].code, f03Band.reasons[0].detail.required_amount, f03Band.reasons[0].detail.available_amount, f03Band.reasons[0].detail.max_affordable_qty, f03Band.snapshot.legs[0].quantity], ['BLOCKED', 'INSUFFICIENT_AVAILABLE_CASH', '909.00', '900.00', '8', '9']);
check('PF-F03 수동 환전 필요 금액 안내(9.00 USD), 환전 호출 없음', f03Band.reasons.filter((r) => r.code === 'FX_MANUAL_CONVERSION_REQUIRED').map((r) => [r.detail.required_amount, r.detail.currency]), [['9.00', 'USD']]);
const f03Cand = (await f04('DEMO-PF-F03', 'candidates')).body.data;
check('PF-F03 수동 8주 후보: 예약 808.00 · 수수료 상한 8.00', f03Cand.map((x) => [x.quantity, x.reservation_amount, x.fee_cap, x.rationale.trigger]), [['8', '808.00', '8.00', 'MANUAL']]);
const f03Detail = (await f04('DEMO-PF-F03', `candidates/${f03Cand[0].candidate_id}`)).body.data;
check('후보 상세: 웹 금융 제어 DISABLED · 승인 이력 없음(PENDING)', [f03Detail.web_controls, f03Detail.approvals, f03Detail.approval_status], ['DISABLED', [], 'PENDING']);
check('후보 쓰기 → 405 · 잘못된 status → 400', [(await call('POST', '/api/v1/accounts/DEMO-PF-F03/candidates')).status, (await call('GET', '/api/v1/accounts/DEMO-PF-F03/candidates?status=BAD')).status], [405, 400]);

// 읽기 전용·권한·health
check('POST /api/v1/accounts → 405', (await call('POST', '/api/v1/accounts')).status, 405);
check('DELETE ledger → 405', (await call('DELETE', '/api/v1/accounts/SYN-ACCT-1/ledger')).status, 405);
const noTok = await call('GET', '/api/v1/accounts', null);
check('토큰 없음 → 401 AUTH_REQUIRED', [noTok.status, noTok.body.error.code], [401, 'AUTH_REQUIRED']);
const forbidden = await call('GET', '/api/v1/accounts/NOT-MY-ACCOUNT/assets');
check('범위 밖 계좌 → 403 ACCOUNT_FORBIDDEN, 스택 없음', [forbidden.status, forbidden.body.error.code, /\bat \S+:\d+|node_modules/.test(forbidden.text)], [403, 'ACCOUNT_FORBIDDEN', false]);
const h = await call('GET', '/api/v1/health', null);
check('health 환경·저장소·상태', [h.status, h.body.data.environment, h.body.data.store, h.body.state, h.body.data.readiness], [200, 'SYNTHETIC', 'memory', 'PROVISIONAL', 'READY']);

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
