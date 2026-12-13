// AC-26: 저장소 포트 계약 시험이 memory와 PostgreSQL에서 같은 결과를 낸다(F01·PF-F03·PF-F04 여정 포함).
import { describe, expect, it } from 'vitest';
import { defineStoreContract } from '../test/helpers/store-contract.ts';
import { makeMemoryEnv } from '../test/helpers/store-env.ts';
import { runJourney } from '../test/helpers/store-journey.ts';
import { makePgEnv } from './helpers/pg-env.ts';

defineStoreContract('postgres', makePgEnv);

describe('memory와 postgres는 같은 여정에서 같은 응답을 낸다', () => {
  it('F01·대사·원장·정책·수동/밴드 후보·권한 여정의 모든 GET 응답이 memory와 postgres에서 같다(요청 ID·source_ref 제외)', async () => {
    const mem = await makeMemoryEnv();
    const pg = await makePgEnv();
    try {
      const a = await runJourney(mem);
      const b = await runJourney(pg);
      expect(Object.keys(b.observed)).toEqual(Object.keys(a.observed));
      for (const step of Object.keys(a.observed)) expect(b.observed[step], step).toEqual(a.observed[step]);
      expect(b.facts).toEqual(a.facts);
    } finally {
      await mem.close();
      await pg.close();
    }
  });
});
