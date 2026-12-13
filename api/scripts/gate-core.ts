// `npm run gate:core` — CORE(M0~M4) 관문. test → test:db → F01~F06 CLI 여정을 순서대로 돌리고 docs/evidence/core-gate.json에 판정을 쓴다.
// 종료 코드: PASS 0 · BLOCKED 1(DATABASE_URL 없음 등 — PASS가 아니다) · FAIL 2.
import { runGate } from './lib/gate-core.ts';

const apiRoot = new URL('../', import.meta.url).pathname;
const outFile = process.env['QH_GATE_OUT'] ?? new URL('../../docs/evidence/core-gate.json', import.meta.url).pathname;

const evidence = await runGate({ apiRoot, outFile, env: process.env });
for (const s of evidence.steps) console.log(`${s.verdict.padEnd(7)} ${s.command} (exit ${s.exit_code})${s.tests === null ? '' : ` — ${s.tests.passed} passed, ${s.tests.failed} failed, ${s.tests.skipped} skipped`}${s.verdict === 'PASS' ? '' : ` — ${s.note}`}`);
for (const j of evidence.journeys) console.log(`${j.verdict.padEnd(7)} journey ${j.id} — ${j.detail}`);
console.log(`gate:core = ${evidence.verdict} (tested_sha: ${evidence.tested_sha}) → ${outFile}`);
if (evidence.verdict === 'BLOCKED') console.error(evidence.blocked_reason ?? 'BLOCKED: unknown');
process.exit(evidence.verdict === 'PASS' ? 0 : evidence.verdict === 'BLOCKED' ? 1 : 2);
