// M4 시험 보조: 실행 환경(memory 또는 PostgreSQL)을 만들고 보호 CLI(runCli)를 사람이 치는 것처럼 부른다.
// 기대값은 여기서 계산하지 않는다 — 시험이 기획서 9.1(F01~F04)·수용 기준에서 직접 적는다.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../../src/http/server.ts';
import { runCli, type CliOutcome } from '../../src/cli/qh.ts';
import { openMemoryRuntime, type Runtime } from '../../src/cli/runtime.ts';

// 시험 전용 가짜 값(형식만 실제와 같다).
export const VIEWER = 'fake-qh-m4-test-viewer-token-0000000001'; // agentcrew:allow-secret

export interface ExecHarness {
  readonly rt: Runtime;
  readonly home: string;
  readonly app: FastifyInstance;
  /** `qh <args>`를 실행한다. env로 QH_HOME 등을 바꿀 수 있다. */
  qh(args: readonly string[], env?: Record<string, string | undefined>): Promise<CliOutcome>;
  /** 성공(exit 0)을 기대하고 data를 돌려준다. */
  qhOk(args: readonly string[]): Promise<Record<string, unknown>>;
  get(url: string, token?: string | null): Promise<{ status: number; body: unknown }>;
  close(): Promise<void>;
}

export const tmpHome = (): string => mkdtempSync(`${tmpdir()}/qh-m4-`);

/** init까지 마친 환경. rt를 주면 그 실행 환경(예: PostgreSQL)을 쓴다. */
export async function makeExec(runtime: Runtime = openMemoryRuntime()): Promise<ExecHarness> {
  const rt = runtime;
  const home = tmpHome();
  const viewerFile = `${home}/viewer-in.token`;
  writeFileSync(viewerFile, `${VIEWER}\n`, { mode: 0o600 });
  const app = createApp({ deps: rt.deps, oms: rt.oms });
  const qh = (args: readonly string[], env: Record<string, string | undefined> = {}): Promise<CliOutcome> => runCli(args, rt, { QH_HOME: home, QH_REPORT_DIR: `${home}/reports`, ...env });
  const init = await qh(['init', '--fixture', 'core-v1', '--viewer-token-file', viewerFile]);
  if (init.exitCode !== 0) throw new Error(`init failed: ${JSON.stringify(init.result)}`);
  return {
    rt,
    home,
    app,
    qh,
    qhOk: async (args) => {
      const out = await qh(args);
      if (out.exitCode !== 0) throw new Error(`qh ${args.join(' ')} → ${out.exitCode} ${JSON.stringify(out.result)}`);
      return out.result.data as Record<string, unknown>;
    },
    get: async (url, token = VIEWER) => {
      const headers: Record<string, string> = token === null ? {} : { authorization: `Bearer ${token}` };
      const r = await app.inject({ method: 'GET', url, headers });
      return { status: r.statusCode, body: r.body === '' ? null : (JSON.parse(r.body) as unknown) };
    },
    close: async () => {
      await app.close();
      await rt.close();
    },
  };
}

type Dict = Record<string, unknown>;
export const dict = (v: unknown): Dict => v as Dict;

/** 시나리오를 돌리고 라벨(후보·승인 ID 등)을 돌려준다. */
export async function seedScenario(h: ExecHarness, name: string): Promise<Record<string, Record<string, string>>> {
  const data = await h.qhOk(['seed', '--scenario', name]);
  return data['labels'] as Record<string, Record<string, string>>;
}

export function approveArgs(account: string, label: Record<string, string>, extra: string[] = []): string[] {
  return [
    'approve', '--candidate', label['candidate_id'] ?? '', '--account', account, '--env', 'SYNTHETIC', '--hash', label['hash'] ?? '',
    '--policy-version', label['policy_version'] ?? '', '--action', label['action'] ?? '', '--qty', label['qty'] ?? '', ...extra,
  ];
}

/** 자산 응답에서 USD 현금 한 줄과 SYN-US-A 보유를 읽는다(HTTP, 원본 응답). */
export async function usd(h: ExecHarness, account: string): Promise<{ settled: string; reserved: string; available: string | null; unsettled: string; qty: string; cost: unknown }> {
  const r = await h.get(`/api/v1/accounts/${account}/assets`);
  const data = dict(dict(r.body)['data']);
  const cash = (data['cash'] as Dict[]).find((c) => c['currency'] === 'USD') ?? {};
  const pos = (data['positions'] as Dict[]).find((p) => p['instrument_id'] === 'SYN-US-A');
  return {
    settled: String(cash['settled_cash']),
    reserved: String(cash['reserved']),
    available: cash['available'] === null ? null : String(cash['available']),
    unsettled: String(cash['unsettled_proceeds']),
    qty: pos === undefined ? '0' : String(pos['quantity']),
    cost: pos === undefined ? null : dict(pos['cost_basis'])['amount'],
  };
}

export const submitCalls = async (h: ExecHarness, clientOrderId?: string): Promise<number> =>
  (await h.rt.oms.brokerCalls({ op: 'SUBMIT', ...(clientOrderId === undefined ? {} : { clientOrderId }) })).length;
