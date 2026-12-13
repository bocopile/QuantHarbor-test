// AC-35 / ARC-08: docs/traceability.csv는 136개 추적 ID를 모두 갖고, 상태가 실제 시험과 맞는다.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { findTestBlocks } from '../scripts/lib/check-tests.ts';
import { loadCoreV1 } from '../src/fixtures/core-v1.ts';

const here = new URL('.', import.meta.url).pathname;
const csvText = readFileSync(new URL('../../docs/traceability.csv', import.meta.url), 'utf8');

/** 따옴표 필드를 지원하는 작은 CSV 파서. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? '';
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const [header, ...body] = parseCsv(csvText);
const rows = body.map((r) => Object.fromEntries((header ?? []).map((h, i) => [h, r[i] ?? ''])) as Record<string, string>);
const byId = new Map(rows.map((r) => [r['id'] ?? '', r]));

// Part A 0.2 요구사항 번호표: AI 14 · ARC 8 · CORE 3 · EXT 20 · FR 32 · NFR 16 · PF 20 · SIM 15 · UI 8 = 136
const FAMILIES: Record<string, number> = { AI: 14, ARC: 8, CORE: 3, EXT: 20, FR: 32, NFR: 16, PF: 20, SIM: 15, UI: 8 };
const EXPECTED_IDS = Object.entries(FAMILIES).flatMap(([fam, n]) => Array.from({ length: n }, (_, i) => `${fam}-${String(i + 1).padStart(2, '0')}`));

function allTestTitles(): Set<string> {
  const titles = new Set<string>();
  for (const f of readdirSync(here).filter((x) => x.endsWith('.test.ts'))) {
    for (const b of findTestBlocks(readFileSync(`${here}${f}`, 'utf8'))) titles.add(b.name);
  }
  return titles;
}

describe('추적표(AC-35)', () => {
  it('추적표에 Part A의 136개 추적 ID가 모두 한 번씩 있다', () => {
    expect(EXPECTED_IDS).toHaveLength(136);
    expect(rows.map((r) => r['id']).sort()).toEqual([...EXPECTED_IDS].sort());
    expect(byId.size).toBe(136);
  });

  it('열 이름과 상태 값은 약속한 집합이다', () => {
    expect(header).toEqual(['id', 'title', 'milestone', 'related_ids', 'scope', 'status', 'test_name', 'reason_or_plan']);
    for (const r of rows) {
      expect(['IN_SCOPE', 'DEFERRED', 'BLOCKED'], r['id']).toContain(r['scope']);
      expect(['VERIFIED', 'PARTIAL', 'PLANNED', 'DEFERRED', 'BLOCKED'], r['id']).toContain(r['status']);
      expect(r['title']?.length, `${r['id']} title`).toBeGreaterThan(0);
    }
  });

  it('범위 밖 항목은 DEFERRED와 사유를, 미측정 항목은 BLOCKED와 사유를 가진다', () => {
    for (const r of rows.filter((x) => x['scope'] === 'DEFERRED')) {
      expect(r['status'], r['id']).toBe('DEFERRED');
      expect(r['reason_or_plan']?.length, `${r['id']} reason`).toBeGreaterThan(10);
    }
    const blocked = rows.filter((x) => x['status'] === 'BLOCKED');
    expect(blocked.map((r) => r['id']).sort()).toEqual(['NFR-07', 'NFR-09', 'SIM-13']);
    for (const r of blocked) expect(r['reason_or_plan']?.length, r['id']).toBeGreaterThan(10);
    expect(loadCoreV1().raw.blocked.map((b) => b.id).sort()).toEqual(['NFR-07', 'NFR-09', 'SIM-13']);
  });

  it('이번 범위 항목은 시험 이름과 상태를 가지고, VERIFIED·PARTIAL의 시험 이름은 실제로 있는 시험 제목이다', () => {
    const titles = allTestTitles();
    const inScope = rows.filter((x) => x['scope'] === 'IN_SCOPE');
    expect(inScope.length).toBeGreaterThan(40);
    for (const r of inScope) {
      expect(r['test_name']?.length, `${r['id']} test_name`).toBeGreaterThan(0);
      if (r['status'] === 'VERIFIED' || r['status'] === 'PARTIAL') {
        for (const name of (r['test_name'] ?? '').split(' | ')) expect(titles.has(name), `${r['id']}: "${name}"`).toBe(true);
      } else {
        expect(r['status'], r['id']).toBe('PLANNED');
        expect(r['test_name'], r['id']).toMatch(/^예정: /);
      }
    }
  });

  it('CORE-01은 VERIFIED이고 CORE 단계 요구(CORE-01~03·UI-01·03·04·08)는 범위 안, 나머지 화면과 M5~M7 요구는 범위 밖이다', () => {
    expect(byId.get('CORE-01')?.['status']).toBe('VERIFIED');
    for (const id of ['CORE-01', 'CORE-02', 'CORE-03', 'UI-01', 'UI-03', 'UI-04', 'UI-08']) expect(byId.get(id)?.['scope'], id).toBe('IN_SCOPE');
    for (const id of ['UI-02', 'UI-05', 'UI-06', 'UI-07', 'FR-24', 'AI-01', 'SIM-02', 'PF-12']) expect(byId.get(id)?.['scope'], id).toBe('DEFERRED');
  });
});
