import { GoogleAdsCliError } from './errors.js';

/**
 * The one way this package sends a request, and how what comes back is read.
 * The three callers (the token exchange, the Ads API and the Tag Manager API)
 * go through here, so the rules below hold for every request:
 *
 * - **No redirect is followed**, so a credential cannot be forwarded anywhere.
 * - **A body is parsed and only named fields are read.** A body that is not
 *   JSON is reported by its status alone: the parser's own message quotes the
 *   start of the body.
 * - **A failed fetch is reported by its class**, `TimeoutError` or the socket's
 *   error code, and the original is dropped: no `cause`.
 * - **One attempt.** A retry is a second request nobody asked for, and a change
 *   sent twice may be made twice.
 */

export const DEFAULT_TIMEOUT_MS = 30_000;

const CODE_FIELD = /^[A-Z][A-Z0-9_]{2,40}$/;

export type Json = Record<string, unknown>;

export function asRecord(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export interface Exchange {
  readonly status: number;
  /** The body parsed as a JSON object. */
  readonly json: Json;
}

/**
 * `init` sent once to `url`; the answer parsed as a JSON object, whatever its
 * status. `who` names the other side in a message ("Google's token endpoint").
 * With `emptyIsFine` a success with no body at all is an empty object: what Tag
 * Manager answers a deletion with.
 */
export async function exchange(fetchImpl: typeof fetch, url: string, init: RequestInit, who: string, timeoutMs: number, emptyIsFine = false): Promise<Exchange> {
  let status: number;
  let text: string;
  try {
    const response = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    status = response.status;
    text = await response.text();
  } catch (error) {
    throw networkFailure(error, who, timeoutMs);
  }
  if (status >= 300 && status < 400) {
    throw new GoogleAdsCliError('GOOGLE_REDIRECT', `${who} answered HTTP ${status} with a redirect, which is not followed.`);
  }
  if (emptyIsFine && status < 300 && text === '') return { status, json: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not the parser's message: it quotes the start of the body.
    throw new GoogleAdsCliError('GOOGLE_BAD_BODY', `${who} answered HTTP ${status} with a body that is not JSON.`);
  }
  const json = asRecord(parsed);
  if (json === null) throw new GoogleAdsCliError('GOOGLE_BAD_BODY', `${who} answered HTTP ${status} with JSON that is not an object.`);
  return { status, json };
}

/** `error` is anything fetch threw; only its name and its socket code are read. */
function networkFailure(error: unknown, who: string, timeoutMs: number): GoogleAdsCliError {
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new GoogleAdsCliError('GOOGLE_TIMEOUT', `${who} did not answer within ${Math.round(timeoutMs / 1000)} s.`);
  }
  const cause = error instanceof Error ? (error as { cause?: { code?: unknown } }).cause : undefined;
  const socketCode = typeof cause?.code === 'string' && CODE_FIELD.test(cause.code) ? cause.code : null;
  return new GoogleAdsCliError('GOOGLE_UNREACHABLE', socketCode === null ? `${who} could not be reached.` : `${who} could not be reached (${socketCode}).`);
}
