// 서버가 실제로 뜰 때와 같은 조립(buildMemoryApp)으로, 공용 미리보기 VIEWER 토큰과 상태별 데모 계좌를 확인한다.
// 기대값은 기획서 9.1(F01)·AC-9·AC-10의 숫자다. 서버를 띄우지 않고 inject로 요청한다.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEMO_ACCOUNTS } from '../src/adapters/memory/demo.ts';
import { buildMemoryApp } from '../src/http/server.ts';
import { cashOf, pick, positionOf } from './helpers/app.ts';

const PREVIEW_TOKEN = readFileSync(new URL('../fixtures/core-v1/preview-viewer.token', import.meta.url), 'utf8').trim();

async function previewGet(env: NodeJS.ProcessEnv, url: string): Promise<{ status: number; body: unknown }> {
  const app = await buildMemoryApp(env, false);
  const r = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${PREVIEW_TOKEN}` } });
  return { status: r.statusCode, body: JSON.parse(r.body) as unknown };
}

describe('미리보기 시드(memory 서버)', () => {
  it('공용 VIEWER 토큰은 core-v1 계좌 다섯 개와 데모 계좌를 읽고, 데모를 끄면 core-v1 다섯 개만 보인다', async () => {
    const on = await previewGet({}, '/api/v1/accounts');
    expect(on.status).toBe(200);
    const ids = (pick(on.body, 'data') as { account_id: string }[]).map((a) => a.account_id);
    expect(ids.slice(0, 5)).toEqual(['SYN-ACCT-1', 'SYN-ACCT-F02', 'SYN-ACCT-F03', 'SYN-ACCT-F04', 'SYN-ACCT-2']);
    expect(ids.slice(5)).toEqual(DEMO_ACCOUNTS.map((d) => d.accountId));

    const off = await previewGet({ QH_MEMORY_DEMO: '0' }, '/api/v1/accounts');
    expect((pick(off.body, 'data') as unknown[]).length).toBe(5);
  });

  it('F01 데모 계좌 세 개가 단계마다 (1000,303,597,보유0)→(900,202,598,보유1)→(702,0,602,보유3,원가298,평가300,손익2)를 보인다', async () => {
    const app = await buildMemoryApp({}, false);
    const get = async (id: string) =>
      JSON.parse((await app.inject({ method: 'GET', url: `/api/v1/accounts/${id}/assets`, headers: { authorization: `Bearer ${PREVIEW_TOKEN}` } })).body) as unknown;
    const rows: [string, string, string, string, string][] = [
      ['DEMO-F01-S0', '1000.00', '303.00', '597.00', '0'],
      ['DEMO-F01-S1', '900.00', '202.00', '598.00', '1'],
      ['DEMO-F01-S2', '702.00', '0.00', '602.00', '3'],
    ];
    for (const [id, settled, reserved, available, qty] of rows) {
      const b = await get(id);
      expect(pick(cashOf(b, 'USD'), 'settled_cash'), id).toBe(settled);
      expect(pick(cashOf(b, 'USD'), 'reserved'), id).toBe(reserved);
      expect(pick(cashOf(b, 'USD'), 'available'), id).toBe(available);
      expect(pick(positionOf(b, 'SYN-US-A'), 'quantity'), id).toBe(qty);
    }
    const last = positionOf(await get('DEMO-F01-S2'), 'SYN-US-A');
    expect(pick(last, 'cost_basis.amount')).toBe('298.00');
    expect(pick(last, 'market_value.amount')).toBe('300.00');
    expect(pick(last, 'unrealized_pnl.amount')).toBe('2.00');
  });

  it('상태 데모 계좌: 시세 STALE·MISSING·PARTIAL, 원가 UNKNOWN, 대사 READY·BLOCKED·PROVISIONAL, 미결제 매도대금', async () => {
    const app = await buildMemoryApp({}, false);
    const get = async (id: string) =>
      JSON.parse((await app.inject({ method: 'GET', url: `/api/v1/accounts/${id}/assets`, headers: { authorization: `Bearer ${PREVIEW_TOKEN}` } })).body) as unknown;

    const q = await get('DEMO-QUOTE-STATES');
    expect(pick(positionOf(q, 'SYN-US-E'), 'price.state')).toBe('STALE');
    expect(pick(positionOf(q, 'SYN-KR-A'), 'price.state')).toBe('MISSING');
    expect(pick(positionOf(q, 'SYN-KR-E'), 'price.state')).toBe('PARTIAL');
    for (const id of ['SYN-US-E', 'SYN-KR-A', 'SYN-KR-E']) {
      expect(pick(positionOf(q, id), 'market_value.state'), id).toBe('UNKNOWN');
      expect(pick(positionOf(q, id), 'price.price'), id).toBeNull();
    }

    const c = positionOf(await get('DEMO-COST-UNKNOWN'), 'SYN-US-A');
    expect(pick(c, 'cost_basis.state')).toBe('UNKNOWN');
    expect(pick(c, 'market_value.amount')).toBe('500.00');
    expect(pick(c, 'unrealized_pnl.state')).toBe('UNKNOWN');

    expect(pick(await get('DEMO-RECON-READY'), 'data.reconciliation.state')).toBe('READY');
    expect(pick(await get('DEMO-RECON-BLOCKED'), 'data.reconciliation.state')).toBe('BLOCKED');
    expect(pick(await get('DEMO-RECON-PROVISIONAL'), 'data.reconciliation.state')).toBe('PROVISIONAL');

    const s = await get('DEMO-SETTLEMENT-PENDING');
    expect(pick(cashOf(s, 'USD'), 'unsettled_proceeds')).toBe('101.00');
    expect(pick(cashOf(s, 'USD'), 'available')).toBe('900.00'); // 1000 − 하한 100, 미결제 101은 포함하지 않는다
    expect(pick(cashOf(s, 'USD'), 'next_settlement_at')).toBe('2027-03-11T14:30:00Z');
  });
});
