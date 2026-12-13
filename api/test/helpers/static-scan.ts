// 정적 검사 도구(AC-33, AC-34). 파일 경로는 api 폴더 기준 posix 경로(src/domain/x.ts).
import { readdirSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { stripComments } from '../../scripts/lib/strip-comments.ts';

export { stripComments };

export interface SourceFile {
  readonly path: string;
  readonly text: string;
}

const apiRoot = new URL('../../', import.meta.url).pathname;

export function readSourceTree(dir: string): SourceFile[] {
  const abs = `${apiRoot}${dir}`;
  return (readdirSync(abs, { recursive: true, encoding: 'utf8' }) as string[])
    .filter((f) => f.endsWith('.ts'))
    .sort()
    .map((f) => ({ path: `${dir}/${f}`, text: readFileSync(`${abs}/${f}`, 'utf8') }));
}

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])([^'"]+)\1/g;

export function importSpecifiers(src: string): string[] {
  return [...stripComments(src).matchAll(SPECIFIER)].map((m) => m[2] ?? '');
}

// ------------------------------------------------------------------ AC-34 의존 방향

const OUTER_LAYERS = ['adapters', 'infra', 'app', 'http', 'cli', 'pg', 'fixtures'];
const DOMAIN_ALLOWED_BARE = new Set(['node:crypto']);

/** domain 파일이 domain 밖(바깥 계층·I/O 모듈)을 import하면 설명을 돌려준다. */
export function domainBoundaryViolations(file: SourceFile): string[] {
  if (!file.path.startsWith('src/domain/')) return [];
  const out: string[] = [];
  for (const spec of importSpecifiers(file.text)) {
    if (spec.startsWith('.')) {
      const target = posix.normalize(posix.join(posix.dirname(file.path), spec));
      if (!target.startsWith('src/domain/')) {
        const layer = OUTER_LAYERS.find((l) => target.startsWith(`src/${l}/`) || target === `src/${l}`) ?? 'outside domain';
        out.push(`${file.path}: domain이 ${layer}를 import한다 (${spec})`);
      }
    } else if (!DOMAIN_ALLOWED_BARE.has(spec)) {
      out.push(`${file.path}: domain이 외부 모듈 ${spec}을 import한다`);
    }
  }
  return out;
}

// ------------------------------------------------------------------ AC-33 egress 없음

/** 합성 브로커 어댑터만 바깥 호출 코드를 둘 수 있다(ADR-02 infra, 과제의 adapters 이름 둘 다). */
export const EGRESS_ALLOWED_PREFIXES = ['src/adapters/broker/', 'src/infra/broker/'];

const NETWORK_MODULES = new Set([
  'http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'child_process', 'worker_threads',
  'undici', 'axios', 'node-fetch', 'cross-fetch', 'got', 'superagent', 'request', 'ky', 'needle', 'ws', 'socket.io-client',
  'openai', '@anthropic-ai/sdk', '@google/generative-ai',
]);
const NETWORK_USAGE: readonly [RegExp, string][] = [
  [/(?<![.\w$])fetch\s*\(/, 'fetch()'],
  [/\bglobalThis\s*\.\s*fetch\b/, 'globalThis.fetch'],
  [/\bnew\s+WebSocket\b/, 'WebSocket'],
  [/\bXMLHttpRequest\b/, 'XMLHttpRequest'],
  [/\bnew\s+EventSource\b/, 'EventSource'],
];

export function egressViolations(file: SourceFile): string[] {
  if (EGRESS_ALLOWED_PREFIXES.some((p) => file.path.startsWith(p))) return [];
  const out: string[] = [];
  for (const spec of importSpecifiers(file.text)) {
    const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
    if (NETWORK_MODULES.has(bare) || NETWORK_MODULES.has(bare.split('/')[0] ?? '')) {
      out.push(`${file.path}: 네트워크/프로세스 모듈 import (${spec})`);
    }
  }
  const code = stripComments(file.text);
  for (const [re, label] of NETWORK_USAGE) {
    if (re.test(code)) out.push(`${file.path}: ${label} 호출`);
  }
  return out;
}
