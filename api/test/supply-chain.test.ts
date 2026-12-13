// AC-33: 각 부분에 의존성 라이선스 목록 파일이 있다. NFR-16.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderLicenses } from '../scripts/lib/licenses.ts';

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const lock = JSON.parse(read('package-lock.json')) as Parameters<typeof renderLicenses>[0] & { packages: Record<string, { license?: string }> };

describe('의존성 라이선스 목록', () => {
  it('THIRD_PARTY_LICENSES.md는 package-lock.json에서 만든 것과 같다(낡지 않았다)', () => {
    expect(read('THIRD_PARTY_LICENSES.md')).toBe(renderLicenses(lock));
  });

  it('lock의 모든 패키지가 라이선스와 함께 목록에 있고 UNKNOWN이 없다', () => {
    const text = read('THIRD_PARTY_LICENSES.md');
    const entries = Object.entries(lock.packages).filter(([p]) => p !== '');
    expect(entries.length).toBeGreaterThan(10);
    for (const [path, p] of entries) {
      const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
      expect(p.license, name).toBeTruthy();
      expect(text).toContain(`| ${name} |`);
    }
    expect(text).not.toContain('| UNKNOWN |');
  });

  it('렌더러는 라이선스 없는 패키지를 UNKNOWN으로 드러낸다', () => {
    const md = renderLicenses({ packages: { '': {}, 'node_modules/foo': { version: '1.0.0' } } });
    expect(md).toContain('| foo | 1.0.0 | UNKNOWN | prod |');
  });
});
