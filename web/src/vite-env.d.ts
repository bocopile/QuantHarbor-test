/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 웹 번들에 넣는 읽기 전용 VIEWER 토큰. OWNER 토큰은 절대 넣지 않는다. */
  readonly VITE_QH_VIEWER_TOKEN?: string;
  /** API 기준 주소(기본 /api/v1 — 개발 서버가 API_URL로 프록시한다). */
  readonly VITE_API_BASE?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
