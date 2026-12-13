// 저장소 포트 계약 시험을 memory 어댑터에 돌린다. 같은 시험이 test-db/ 에서 PostgreSQL에도 돌아 같은 결과를 내야 한다(AC-26).
import { defineStoreContract } from './helpers/store-contract.ts';
import { makeMemoryEnv } from './helpers/store-env.ts';

defineStoreContract('memory', makeMemoryEnv);
