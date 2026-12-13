// AC-36: api/에 Dockerfile과 k8s/(Deployment qh-api-stable · qh-api-canary, Service qh-api)가 있다.
// 시험 환경 규칙: 같은 이미지의 stable·canary 짝, readinessProbe, 리소스 requests, ClusterIP Service만. 네임스페이스·비밀값·hostPath·privileged 없음.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, root), 'utf8');

interface Doc {
  readonly kind: string;
  readonly name: string;
  readonly text: string;
}

function k8sDocs(): Doc[] {
  const files = readdirSync(new URL('k8s/', root)).filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'));
  return files.flatMap((f) =>
    read(`k8s/${f}`)
      .split(/^---\s*$/m)
      .filter((d) => /^kind:/m.test(d))
      .map((text) => ({ kind: /^kind:\s*(\S+)/m.exec(text)?.[1] ?? '', name: /^metadata:\s*\n(?:\s+.*\n)*?\s+name:\s*(\S+)/m.exec(text)?.[1] ?? '', text })),
  );
}

describe('AC-36 배포 산출물', () => {
  it('Dockerfile은 Node 24 이미지로 비밀 없이 non-root로 서버를 시작한다', () => {
    const d = read('Dockerfile');
    expect(d).toMatch(/^FROM node:24/m);
    expect(d).toMatch(/^USER node$/m);
    expect(d).toMatch(/^CMD \["node", "src\/http\/server\.ts"\]$/m);
    expect(d).toMatch(/npm ci --omit=dev/);
    expect(d).not.toMatch(/DATABASE_URL\s*=|PASSWORD|TOKEN\s*=/i); // 접속 정보는 실행할 때 받는다
    // 이미지에 마이그레이션 파일이 들어 있어야 같은 이미지로 migrate를 돌릴 수 있다
    expect(d).toMatch(/COPY migrations/);
  });

  it('k8s/에는 Deployment qh-api-stable · qh-api-canary와 ClusterIP Service qh-api가 있다', () => {
    const docs = k8sDocs();
    expect(docs.map((x) => `${x.kind}/${x.name}`).sort()).toEqual(['Deployment/qh-api-canary', 'Deployment/qh-api-stable', 'Service/qh-api']);
    const svc = docs.find((x) => x.kind === 'Service');
    expect(svc?.text).toMatch(/type:\s*ClusterIP/);
    expect(svc?.text).toMatch(/selector:\s*\n\s+app:\s*qh-api\s*\n/); // 두 Deployment가 같은 app 라벨을 가진다
  });

  it('stable·canary는 같은 이미지·같은 포트이고 readinessProbe(/health)와 리소스 requests가 있으며 app=qh-api 라벨로 Service에 잡힌다', () => {
    const [stable = '', canary = ''] = ['qh-api-stable', 'qh-api-canary'].map((n) => k8sDocs().find((x) => x.name === n)?.text ?? '');
    const image = (t: string) => /image:\s*(\S+)/.exec(t)?.[1];
    expect(image(stable)).toBeDefined();
    expect(image(stable)).toBe(image(canary));
    for (const t of [stable, canary]) {
      expect(t).toMatch(/readinessProbe:\s*\n\s+httpGet:\s*\n\s+path:\s*\/health\s*\n\s+port:\s*4310/);
      expect(t).toMatch(/resources:\s*\n\s+requests:\s*\n(?:\s+\S+: \S+\n)*\s+cpu:/);
      expect(t).toMatch(/^\s{8}app:\s*qh-api$/m); // Pod 템플릿 라벨
    }
    expect(/track:\s*stable/.test(stable) && /track:\s*canary/.test(canary)).toBe(true);
  });

  it('k8s/에는 네임스페이스·비밀값·hostPath·privileged가 없다', () => {
    const all = k8sDocs().map((d) => d.text.replace(/^\s*#.*$/gm, '')).join('\n'); // 주석은 뺀다
    expect(all).not.toMatch(/namespace:|kind:\s*Secret|secretKeyRef|hostPath|privileged|hostNetwork|DATABASE_URL/);
  });
});
