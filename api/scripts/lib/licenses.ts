// package-lock.json에서 의존성·라이선스 목록(THIRD_PARTY_LICENSES.md)을 만든다(AC-33).
interface LockPackage {
  version?: string;
  license?: string;
  dev?: boolean;
}
interface Lock {
  packages: Record<string, LockPackage>;
}

export function renderLicenses(lock: Lock): string {
  const rows = Object.entries(lock.packages)
    .filter(([path]) => path !== '')
    .map(([path, p]) => ({
      name: path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length),
      version: p.version ?? '?',
      license: p.license ?? 'UNKNOWN',
      scope: p.dev === true ? 'dev' : 'prod',
    }))
    .sort((a, b) => (a.name + a.version).localeCompare(b.name + b.version));
  const lines = [
    '# 의존성 라이선스 목록 (api)',
    '',
    '`package-lock.json`에서 생성한다. 직접 고치지 말고 `npm run licenses`로 다시 만든다.',
    '',
    '| 패키지 | 버전 | 라이선스 | 범위 |',
    '|---|---|---|---|',
    ...rows.map((r) => `| ${r.name} | ${r.version} | ${r.license} | ${r.scope} |`),
    '',
  ];
  return lines.join('\n');
}
