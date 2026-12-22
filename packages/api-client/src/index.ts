/**
 * Typed client for the MediConnect API (/api/v1). Types come from the backend's
 * OpenAPI contract (src/generated/schema.ts, never edited by hand).
 *
 * - Web apps: cookies (credentials: 'include'); no token is ever stored in JS.
 * - Native apps: pass getAccessToken; tokens live in secure storage, not here.
 * - Realtime (Reverb hints): import from '@mediconnect/api-client/realtime'. It is a subpath on purpose:
 *   pusher-js needs native netinfo, so the root entry must stay free of it.
 */
import createClient, { type Client } from 'openapi-fetch';
import type { components, paths } from './generated/schema.js';
import { readCookie } from './cookies.js';

export type { components, paths };

/** Error envelope (api-specification.md §1.2). */
export interface ApiErrorBody {
  success: false;
  message: string;
  errors: Record<string, string[]>;
  code: string;
  reason_code?: string | null;
  request_id: string | null;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** The rule behind `code`, when the API names one (`accreditation_exists`, ...). */
  readonly reasonCode: string | null;
  readonly errors: Record<string, string[]>;
  readonly requestId: string | null;

  constructor(status: number, body: Partial<ApiErrorBody> | undefined) {
    super(body?.message ?? `Request failed with status ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.code ?? 'UNKNOWN';
    this.reasonCode = body?.reason_code ?? null;
    this.errors = body?.errors ?? {};
    this.requestId = body?.request_id ?? null;
  }
}

export interface ApiClientOptions {
  /** e.g. "https://api.mediconnect.ph/api/v1" */
  baseUrl: string;
  /** Native clients: returns the current access token (or null when signed out). */
  getAccessToken?: () => string | null | Promise<string | null>;
  /** Web clients keep the default "include" so the Sanctum session cookie is sent. */
  credentials?: RequestCredentials;
  fetch?: typeof globalThis.fetch;
  /**
   * Web (cookie) clients: send Laravel's X-XSRF-TOKEN header, read from the
   * XSRF-TOKEN cookie, on every state-changing request. Call ensureCsrfCookie()
   * once before the first one (e.g. before login).
   */
  csrf?: boolean;
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Fetches Sanctum's CSRF cookie for cookie (web) clients. baseUrl is the API
 * base ("https://api.example/api/v1"); the cookie endpoint lives at the origin.
 */
export async function ensureCsrfCookie(baseUrl: string, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<void> {
  const response = await fetchImpl(new URL('/sanctum/csrf-cookie', baseUrl).toString(), { credentials: 'include' });
  if (!response.ok) {
    throw new ApiError(response.status, { message: 'Could not start a secure session.' });
  }
}

export type ApiClient = Client<paths>;

export function createApiClient(options: ApiClientOptions): ApiClient {
  const client = createClient<paths>({
    baseUrl: options.baseUrl,
    credentials: options.credentials ?? 'include',
    headers: { Accept: 'application/json' },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });

  const { getAccessToken, csrf } = options;

  if (csrf) {
    client.use({
      onRequest({ request }) {
        const token = UNSAFE_METHODS.has(request.method) ? readCookie('XSRF-TOKEN') : null;
        if (token) {
          request.headers.set('X-XSRF-TOKEN', token);
        }
        return request;
      },
    });
  }

  if (getAccessToken) {
    client.use({
      async onRequest({ request }) {
        const token = await getAccessToken();
        if (token) {
          request.headers.set('Authorization', `Bearer ${token}`);
        }
        return request;
      },
    });
  }

  return client;
}

let makeKey: () => string = () => globalThis.crypto.randomUUID();

/**
 * For engines without Web Crypto (Hermes, on phones): the app supplies a maker of random UUIDs once, at start-up.
 * It must be a secure generator. Never one built on Math.random.
 */
export function setIdempotencyKeyMaker(maker: () => string): void {
  makeKey = maker;
}

/**
 * A new Idempotency-Key for a critical write. Create one per user action and
 * reuse it for every retry of that same action (api-specification.md §1.4).
 */
export function newIdempotencyKey(): string {
  return makeKey();
}

/** The envelope's `data` type, distributed over responses that are unions of envelopes. */
export type EnvelopeData<D> = D extends { data?: infer T } ? T : never;

/**
 * Returns the envelope's `data` on success, throws ApiError otherwise.
 */
export function unwrap<R extends { data?: unknown; error?: unknown; response: Response }>(result: R): EnvelopeData<NonNullable<R['data']>> {
  if (result.error !== undefined || !result.response.ok) {
    throw new ApiError(result.response.status, result.error as Partial<ApiErrorBody> | undefined);
  }

  return (result.data as { data?: unknown } | undefined)?.data as EnvelopeData<NonNullable<R['data']>>;
}
