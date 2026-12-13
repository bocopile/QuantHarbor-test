// AC-34 의존 방향, AC-33 외부 egress 없음. 검사기가 위반을 실제로 잡는지(짝 시험)와 실제 소스가 깨끗한지를 함께 본다.
import { describe, expect, it } from 'vitest';
import { domainBoundaryViolations, egressViolations, readSourceTree, stripComments } from './helpers/static-scan.ts';

const domainFile = (text: string) => ({ path: 'src/domain/x.ts', text });

describe('AC-34 domain 의존 방향', () => {
  it('실제 src/domain은 adapters·infra·app·http·cli·pg를 import하지 않는다', () => {
    const files = readSourceTree('src').filter((f) => f.path.startsWith('src/domain/'));
    expect(files.length).toBeGreaterThanOrEqual(7);
    expect(files.flatMap(domainBoundaryViolations)).toEqual([]);
  });

  it('domain이 http·cli·adapters·pg·infra·app 폴더를 import하면 위반이다', () => {
    for (const layer of ['http', 'cli', 'adapters', 'pg', 'infra', 'app']) {
      const v = domainBoundaryViolations(domainFile(`import { x } from '../${layer}/thing.ts';`));
      expect(v, layer).toHaveLength(1);
      expect(v[0]).toContain(layer);
    }
  });

  it('동적 import·require·side-effect import·pg 패키지도 잡고, 같은 domain 안과 node:crypto는 허용한다', () => {
    expect(domainBoundaryViolations(domainFile(`const m = await import('../http/server.ts');`))).toHaveLength(1);
    expect(domainBoundaryViolations(domainFile(`const m = require('../cli/qh.ts');`))).toHaveLength(1);
    expect(domainBoundaryViolations(domainFile(`import '../adapters/boot.ts';`))).toHaveLength(1);
    expect(domainBoundaryViolations(domainFile(`import pg from 'pg';`))).toHaveLength(1);
    expect(domainBoundaryViolations(domainFile(`import fs from 'node:fs';`))).toHaveLength(1);
    expect(domainBoundaryViolations(domainFile(`import { a } from './decimal.ts';\nimport { createHash } from 'node:crypto';`))).toEqual([]);
  });

  it('주석 안의 import 문구는 위반으로 세지 않는다', () => {
    expect(domainBoundaryViolations(domainFile(`// import x from '../http/a.ts'\n/* import y from '../cli/b.ts' */\nexport const a = 1;`))).toEqual([]);
  });
});

describe('AC-33 외부 egress 없음(정적 검사)', () => {
  it('실제 api/src 어디에도 합성 브로커 어댑터 밖의 HTTP 클라이언트 import·fetch 호출이 없다', () => {
    const files = readSourceTree('src');
    expect(files.length).toBeGreaterThan(5);
    expect(files.flatMap(egressViolations)).toEqual([]);
  });

  it('fetch 호출과 HTTP 클라이언트 import는 합성 브로커 어댑터 밖에서 위반이다', () => {
    const at = (path: string, text: string) => egressViolations({ path, text });
    expect(at('src/domain/x.ts', `const r = await fetch('https://example.invalid');`)).toHaveLength(1);
    expect(at('src/http/x.ts', `import https from 'node:https';`)).toHaveLength(1);
    expect(at('src/app/x.ts', `import axios from 'axios';`)).toHaveLength(1);
    expect(at('src/app/x.ts', `import { request } from 'undici';`)).toHaveLength(1);
    expect(at('src/app/x.ts', `import net from 'node:net';`)).toHaveLength(1);
    expect(at('src/app/x.ts', `import { exec } from 'node:child_process';`)).toHaveLength(1);
    expect(at('src/app/x.ts', `import OpenAI from 'openai';`)).toHaveLength(1);
    expect(at('src/app/x.ts', `const ws = new WebSocket('wss://x');`)).toHaveLength(1);
    expect(at('src/app/x.ts', `globalThis.fetch('x')`)).toHaveLength(1);
  });

  it('같은 코드가 합성 브로커 어댑터 안에 있으면 허용한다', () => {
    const code = `import http from 'node:http';\nconst r = await fetch('http://127.0.0.1:1');`;
    expect(egressViolations({ path: 'src/adapters/broker/synthetic.ts', text: code })).toEqual([]);
    expect(egressViolations({ path: 'src/infra/broker/synthetic.ts', text: code })).toEqual([]);
    expect(egressViolations({ path: 'src/adapters/other/x.ts', text: code }).length).toBeGreaterThan(0);
  });

  it('메서드 이름이 fetch인 호출·주석·문자열은 오탐하지 않는다', () => {
    expect(egressViolations({ path: 'src/app/x.ts', text: `repo.fetch(1);\n// fetch('x')\nconst s = "we do not fetch";` })).toEqual([]);
  });

  it('stripComments는 문자열 안의 //는 남기고 주석만 지운다', () => {
    expect(stripComments(`const u = "http://x"; // tail\n/* b */const z = 1;`)).toBe(`const u = "http://x"; \nconst z = 1;`);
  });
});
