import type { Envelope, ErrorBody } from './types';

// C3 봉투 해석 + 요청 순번(역순 응답 폐기) + 계좌 전환 시 캐시 폐기 + 401/403 처리.
// 이 모듈은 서버가 준 값을 그대로 돌려줄 뿐 금액·비중을 계산하지 않는다.

export type ApiErrorKind =
  | 'token_missing'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'bad_request'
  | 'unavailable'
  | 'network'
  | 'protocol'
  | 'server';

interface ErrorText {
  title: string;
  reason: string;
  nextAction: string;
}

const DEFAULT_TEXT: Record<ApiErrorKind, ErrorText> = {
  token_missing: {
    title: '접근 토큰이 설정되지 않았습니다',
    reason: '이 화면은 읽기 전용 VIEWER 토큰으로만 서버를 조회할 수 있는데, 웹에 토큰이 없습니다.',
    nextAction: 'VITE_QH_VIEWER_TOKEN 환경 변수에 VIEWER 토큰을 넣고 개발 서버를 다시 시작하세요.',
  },
  unauthorized: {
    title: '토큰이 등록되지 않았거나 회수되었습니다',
    reason: '서버가 이 VIEWER 토큰을 인정하지 않아 이전에 받은 데이터를 모두 지웠습니다.',
    nextAction:
      'OWNER가 qh auth viewer add로 토큰을 등록해야 합니다(미리보기는 api 폴더에서 npm run seed:preview). 등록 뒤 다시 시도하세요.',
  },
  forbidden: {
    title: '이 계좌를 볼 권한이 없습니다',
    reason: '현재 토큰의 열람 범위에 이 계좌가 들어 있지 않아 이전에 받은 데이터를 지웠습니다.',
    nextAction: '열람 가능한 다른 계좌를 선택하거나, OWNER에게 이 계좌의 열람 권한을 요청하세요.',
  },
  not_found: {
    title: '요청한 데이터를 찾을 수 없습니다',
    reason: '서버에 해당 계좌나 항목이 없습니다.',
    nextAction: '계좌 선택에서 다른 계좌를 고르거나 목록을 새로 불러오세요.',
  },
  bad_request: {
    title: '요청 형식이 올바르지 않습니다',
    reason: '서버가 조회 조건을 받아들이지 않았습니다.',
    nextAction: '화면을 새로 불러온 뒤에도 같으면 개발자에게 알려 주세요.',
  },
  unavailable: {
    title: '서버가 데이터를 읽지 못하고 있습니다',
    reason: 'API 서버의 데이터베이스에 연결할 수 없거나 마이그레이션이 끝나지 않았습니다.',
    nextAction: '잠시 뒤 다시 시도하세요. 계속되면 API 서버 상태(/health)를 확인하세요.',
  },
  network: {
    title: '서버에 연결할 수 없습니다',
    reason: 'API 서버로 요청이 닿지 않았습니다.',
    nextAction: 'API 서버가 실행 중인지 확인한 뒤 다시 시도하세요.',
  },
  protocol: {
    title: '서버 응답을 해석할 수 없습니다',
    reason: '응답이 계약(봉투)과 다른 모양이라 값을 화면에 쓰지 않았습니다.',
    nextAction: '다시 시도하고, 같으면 API와 웹의 계약 버전이 맞는지 확인하세요.',
  },
  server: {
    title: '서버에서 오류가 났습니다',
    reason: '서버가 요청을 처리하지 못했습니다.',
    nextAction: '잠시 뒤 다시 시도하세요.',
  },
};

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number | null;
  /** 서버가 준 오류 코드(없으면 null). 화면 문구의 주인공이 아니라 구분용이다. */
  readonly code: string | null;
  readonly title: string;
  readonly reason: string;
  readonly nextAction: string;
  readonly requestId: string | null;

  constructor(
    kind: ApiErrorKind,
    init: { status?: number | null; code?: string | null; reason?: string | null; nextAction?: string | null; requestId?: string | null } = {},
  ) {
    const text = DEFAULT_TEXT[kind];
    super(text.title);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = init.status ?? null;
    this.code = init.code ?? null;
    this.title = text.title;
    this.reason = init.reason || text.reason;
    this.nextAction = init.nextAction || text.nextAction;
    this.requestId = init.requestId ?? null;
  }
}

/** 더 새로운 요청이 있거나 계좌가 바뀌어 버려진 응답. 호출자는 조용히 무시한다. */
export class SupersededError extends Error {
  constructor() {
    super('superseded');
    this.name = 'SupersededError';
  }
}

export interface GetOptions {
  /** 같은 channel의 요청은 마지막 것만 살아남는다. 기본값은 path. */
  channel?: string;
  /** 계좌 범위 요청이면 계좌 ID. 활성 계좌가 바뀌면 이 요청의 응답은 버려진다. */
  accountId?: string | null;
}

export interface ApiClient {
  get<T>(path: string, options?: GetOptions): Promise<Envelope<T>>;
  /** 같은 path의 마지막 성공 응답(활성 계좌 것만 남는다). */
  peek<T>(path: string): Envelope<T> | undefined;
  setActiveAccount(accountId: string | null): void;
  clearCache(): void;
}

export interface ApiClientOptions {
  baseUrl: string;
  token: string | undefined;
  fetchImpl?: typeof fetch;
}

interface CacheEntry {
  accountId: string | null;
  envelope: Envelope<unknown>;
}

const DATA_STATES = ['READY', 'PROVISIONAL', 'UNKNOWN', 'EMPTY', 'ZERO', 'MISSING', 'STALE', 'PARTIAL', 'FAILED', 'BLOCKED'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEnvelope(value: unknown): value is Envelope<unknown> {
  return (
    isRecord(value) &&
    value.schema_version === 1 &&
    typeof value.request_id === 'string' &&
    typeof value.as_of === 'string' &&
    typeof value.state === 'string' &&
    DATA_STATES.includes(value.state) &&
    typeof value.data_version === 'string' &&
    typeof value.source_ref === 'string' &&
    'data' in value
  );
}

function errorBody(value: unknown): ErrorBody['error'] & { request_id: string | null } | null {
  if (!isRecord(value) || !isRecord(value.error)) return null;
  const e = value.error;
  return {
    code: typeof e.code === 'string' ? e.code : '',
    reason: typeof e.reason === 'string' ? e.reason : '',
    next_action: typeof e.next_action === 'string' ? e.next_action : null,
    request_id: typeof value.request_id === 'string' ? value.request_id : null,
  };
}

function kindForStatus(status: number): ApiErrorKind {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 400) return 'bad_request';
  if (status === 503) return 'unavailable';
  return 'server';
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const token = options.token?.trim() ? options.token.trim() : undefined;
  const doFetch: typeof fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));

  const cache = new Map<string, CacheEntry>();
  const latestSeq = new Map<string, number>();
  const inflight = new Map<string, { seq: number; accountId: string | null; controller: AbortController }>();
  let seqCounter = 0;
  let activeAccount: string | null = null;

  function dropAccountCache(accountId: string): void {
    for (const [key, entry] of cache) if (entry.accountId === accountId) cache.delete(key);
  }

  function isCurrent(channel: string, seq: number, accountId: string | null): boolean {
    if (latestSeq.get(channel) !== seq) return false;
    return accountId === null || accountId === activeAccount;
  }

  function setActiveAccount(accountId: string | null): void {
    if (accountId === activeAccount) return;
    activeAccount = accountId;
    // 이전 계좌의 캐시와 진행 중 요청을 지운다.
    for (const [key, entry] of cache) {
      if (entry.accountId !== null && entry.accountId !== accountId) cache.delete(key);
    }
    for (const [channel, req] of inflight) {
      if (req.accountId !== null && req.accountId !== accountId) {
        req.controller.abort();
        inflight.delete(channel);
      }
    }
  }

  async function get<T>(path: string, opts: GetOptions = {}): Promise<Envelope<T>> {
    const channel = opts.channel ?? path;
    const accountId = opts.accountId ?? null;
    if (!token) throw new ApiError('token_missing');
    // 어떤 계좌를 요청한다는 것은 그 계좌가 활성이라는 뜻이다(다른 계좌의 캐시·진행 중 요청을 버린다).
    if (accountId) setActiveAccount(accountId);

    const seq = ++seqCounter;
    latestSeq.set(channel, seq);
    inflight.get(channel)?.controller.abort();
    const controller = new AbortController();
    inflight.set(channel, { seq, accountId, controller });

    const finish = (): void => {
      if (inflight.get(channel)?.seq === seq) inflight.delete(channel);
    };

    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${path}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: controller.signal,
      });
    } catch {
      finish();
      if (!isCurrent(channel, seq, accountId)) throw new SupersededError();
      throw new ApiError('network');
    }

    let body: unknown;
    let bodyOk = true;
    try {
      body = await response.json();
    } catch {
      bodyOk = false;
    }
    finish();

    // 더 새로운 요청이 있거나 계좌가 바뀌었으면 이 응답은 어떤 상태도 바꾸지 못한다(AC-32).
    if (!isCurrent(channel, seq, accountId)) throw new SupersededError();

    if (!response.ok) {
      const parsed = bodyOk ? errorBody(body) : null;
      const err = new ApiError(kindForStatus(response.status), {
        status: response.status,
        code: parsed?.code || null,
        reason: parsed?.reason || null,
        nextAction: parsed?.next_action ?? null,
        requestId: parsed?.request_id ?? null,
      });
      if (err.kind === 'unauthorized') cache.clear();
      else if (err.kind === 'forbidden' || err.kind === 'not_found') {
        if (accountId) dropAccountCache(accountId);
      }
      throw err;
    }

    if (!bodyOk || !isEnvelope(body)) {
      throw new ApiError('protocol', { status: response.status });
    }
    cache.set(path, { accountId, envelope: body });
    return body as Envelope<T>;
  }

  return {
    get,
    peek<T>(path: string): Envelope<T> | undefined {
      return cache.get(path)?.envelope as Envelope<T> | undefined;
    },
    setActiveAccount,
    clearCache(): void {
      cache.clear();
    },
  };
}
