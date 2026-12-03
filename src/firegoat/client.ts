import type { FiregoatApi, FiregoatFrictionBoard, FiregoatFrictionDetail, FiregoatInsight, FiregoatRun, FiregoatFeedback } from './types.ts';

export type FiregoatClientOptions = {
  /** Org API key. Defaults to `process.env.FIREGOAT_API_KEY`. */
  apiKey?: string;
  /** Defaults to `https://firegoat.ai/evals/api/v1`. */
  baseUrl?: string;
  /** Per-request timeout in milliseconds. Defaults to 30 seconds. */
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export class FiregoatApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'FiregoatApiError';
    this.status = status;
    this.code = code;
  }
}

const DEFAULT_BASE_URL = 'https://firegoat.ai/evals/api/v1';

/** Read-only client for the Firegoat v1 REST API. */
export class FiregoatClient implements FiregoatApi {
  readonly #apiKey: string | undefined;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: FiregoatClientOptions = {}) {
    this.#apiKey = options.apiKey ?? process.env.FIREGOAT_API_KEY;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#fetch = options.fetch ?? fetch;
  }

  listCompletedRuns(params: { completedSince: string; limit: number }): Promise<FiregoatRun[]> {
    return this.#get('/runs', { completedSince: params.completedSince, limit: String(params.limit) });
  }

  listInsights(params: { updatedSince: string; limit: number }): Promise<FiregoatInsight[]> {
    return this.#get('/insights', { updatedSince: params.updatedSince, limit: String(params.limit) });
  }

  listFriction(params: { period?: '7d' }): Promise<FiregoatFrictionBoard> {
    return this.#get('/friction', params.period ? { period: params.period } : {});
  }

  listFeedback(params: { limit: number; offset: number }): Promise<FiregoatFeedback[]> {
    return this.#get('/feedback', { limit: String(params.limit), offset: String(params.offset) });
  }

  getReport(slug: string): Promise<unknown> {
    return this.#get(`/reports/${encodeURIComponent(slug)}`, {});
  }

  getFriction(frictionId: string): Promise<FiregoatFrictionDetail> {
    return this.#get(`/friction/${encodeURIComponent(frictionId)}`, {});
  }

  async #get<T>(path: string, query: Record<string, string>): Promise<T> {
    if (!this.#apiKey) {
      throw new Error('FIREGOAT_API_KEY is not set');
    }

    const search = new URLSearchParams(query).toString();
    const url = `${this.#baseUrl}${path}${search ? `?${search}` : ''}`;
    const response = await this.#fetch(url, {
      headers: { Authorization: `Bearer ${this.#apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(this.#timeoutMs),
    });

    if (!response.ok) {
      const body = (await response.json().catch(() => undefined)) as { error?: string; code?: string } | undefined;
      throw new FiregoatApiError(
        `Firegoat GET ${path} failed with ${response.status}${body?.error ? `: ${body.error}` : ''}`,
        response.status,
        body?.code,
      );
    }

    return (await response.json()) as T;
  }
}
