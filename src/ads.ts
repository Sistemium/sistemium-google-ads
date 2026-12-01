import type { TokenSource } from './auth.js';
import { checkOperations, type Operation } from './changes.js';
import type { Limits } from './config.js';
import { GoogleAdsCliError } from './errors.js';
import { DEFAULT_TIMEOUT_MS, asArray, asRecord, asString, exchange, type Json } from './http.js';
import { foreignText, type Redactor } from './redact.js';

/**
 * A narrow client for the Google Ads API over REST. What it guarantees, each
 * pinned by a test against a stand-in server:
 *
 * - **It knows three calls**, and builds their paths itself: `googleAds:search`
 *   (GAQL, which is SELECT only), `customers:listAccessibleCustomers`, and
 *   `googleAds:mutate`. A mutate is checked by `checkOperations` before it is
 *   sent (no campaign switched on, budgets capped by the config's limits,
 *   only negatives removed, this account only), and it is one transaction:
 *   all of it or nothing.
 * - **The access token is sent in an `Authorization: Bearer` header and
 *   nowhere else**: not in the URL, not in the body.
 * - **Nothing the other side sent is passed on as it came.** Only named fields
 *   are read; Google's `message` fields are the only foreign text allowed into
 *   an error, and only after the redaction pass.
 */

/**
 * The latest version on 2026-11-22 (released 2026-10-14, sunset November 2027,
 * developers.google.com/google-ads/api/docs/sunset-dates). Moving it is a
 * deliberate change, checked against the live API by hand.
 *
 * No `developer-token` header is sent: Google sunset developer tokens on
 * 2026-09-09, calls ignore one, and a future major version will refuse it. The
 * access level belongs to the service account's Cloud project now.
 */
export const ADS_VERSION = 'v26';
export const ADS_BASE = 'https://googleads.googleapis.com';

/** Search answers fixed pages of 10 000 rows; the CLI reads at most this many pages. */
const MAX_PAGES = 10;
const MAX_MESSAGE_CHARS = 300;
const ERROR_KIND = /^[a-zA-Z]{3,60}$/;
const ERROR_VALUE = /^[A-Z][A-Z0-9_]{2,80}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{4,64}$/;
const PAGE_TOKEN = /^[A-Za-z0-9_\-=+/.]{1,2048}$/;
const FIELD_NAME = /^[a-z][a-z0-9_]{0,60}$/;
const RESOURCE_NAME = /^customers\/\d{10}\/[A-Za-z]{2,40}\/[A-Za-z0-9~_-]{1,120}$/;

export interface AdsClientOptions {
  readonly tokens: TokenSource;
  readonly customerId: string;
  readonly loginCustomerId: string | null;
  /** The config's site and limits, which `checkOperations` holds every change to. */
  readonly limits: Limits;
  readonly redactor: Redactor;
  readonly fetchImpl: typeof fetch;
  /** Tests only: the CLI's entry never sets it, or the token could be sent to any host. */
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
}

/** One `errorCode` of a GoogleAdsFailure, as `authorizationError USER_PERMISSION_DENIED`. */
export interface AdsErrorCode {
  readonly kind: string;
  readonly value: string;
}

/** A refusal by the Google Ads API, reduced to what is safe to print. */
export class AdsApiError extends GoogleAdsCliError {
  readonly status: number;
  readonly codes: readonly AdsErrorCode[];

  constructor(status: number, codes: readonly AdsErrorCode[], message: string, hint: string | null) {
    super('GOOGLE_ADS_REFUSED', message, hint);
    this.name = 'AdsApiError';
    this.status = status;
    this.codes = codes;
  }
}

function hintFor(status: number, codes: readonly AdsErrorCode[], rpcStatus: string | null): string | null {
  const has = (kind: string, value?: string): boolean => codes.some((code) => code.kind === kind && (value === undefined || code.value === value));
  if (has('authorizationError', 'CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION') || codes.some((code) => code.value.startsWith('DEVELOPER_TOKEN'))) {
    return 'The service account\'s Cloud project has test access only. The owner applies for Explorer access on the Google Ads API overview page of the Cloud console.';
  }
  if (has('authorizationError', 'USER_PERMISSION_DENIED') || has('authorizationError', 'CUSTOMER_NOT_ENABLED')) {
    return 'The service account may not do this in the account. The owner adds its e-mail address in Google Ads under Admin, Access and security: Read only lets the CLI read, and a change needs Standard.';
  }
  if (has('authenticationError') || status === 401) return 'Google refused the access token. Run whoami; the owner issues a new key if it was disabled.';
  if (has('quotaError')) return 'Google is rate limiting this project. Try again later.';
  if (has('policyViolationError') || has('policyFindingError')) {
    return 'Google\'s advertising policies refuse a text of the change. Drop or reword it; an exemptible one may instead be submitted for review, which is the owner\'s call.';
  }
  if (has('queryError') || has('requestError')) return 'The query is not valid GAQL for this API version.';
  if (rpcStatus === 'PERMISSION_DENIED') return 'The Google Ads API may not be enabled in the service account\'s Cloud project.';
  return null;
}

export class AdsClient {
  private readonly options: AdsClientOptions;

  constructor(options: AdsClientOptions) {
    this.options = options;
  }

  /** The rows GAQL `query` selects, at most `maxRows`, each as the API sent it (camelCase fields). */
  async search(query: string, maxRows: number): Promise<Json[]> {
    const rows: Json[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const body: Record<string, string> = pageToken === null ? { query } : { query, pageToken };
      const json = await this.send('POST', `/customers/${this.options.customerId}/googleAds:search`, body);
      for (const row of asArray(json.results)) {
        const record = asRecord(row);
        if (record !== null) rows.push(record);
        if (rows.length >= maxRows) return rows;
      }
      const next = asString(json.nextPageToken);
      if (next === null || next === '' || !PAGE_TOKEN.test(next)) return rows;
      pageToken = next;
    }
    return rows;
  }

  /**
   * Sends a change as one transaction. With `validateOnly` Google checks it
   * and changes nothing, and nothing is returned; otherwise the names of what
   * was created or changed, in the order of the operations.
   */
  async mutate(operations: readonly Operation[], validateOnly: boolean): Promise<string[]> {
    checkOperations(operations, this.options.customerId, this.options.limits);
    const json = await this.send('POST', `/customers/${this.options.customerId}/googleAds:mutate`, { mutateOperations: operations, partialFailure: false, validateOnly });
    if (validateOnly) return [];
    const names: string[] = [];
    for (const entry of asArray(json.mutateOperationResponses)) {
      for (const result of Object.values(asRecord(entry) ?? {})) {
        const name = asString(asRecord(result)?.resourceName);
        if (name !== null && RESOURCE_NAME.test(name)) names.push(name);
      }
    }
    return names;
  }

  /** The accounts the service account may reach directly, as ten-digit ids. */
  async accessibleCustomers(): Promise<string[]> {
    const json = await this.send('GET', '/customers:listAccessibleCustomers', null);
    return asArray(json.resourceNames)
      .map((name) => /^customers\/(\d{10})$/.exec(asString(name) ?? '')?.[1] ?? null)
      .filter((id): id is string => id !== null);
  }

  private async send(method: 'GET' | 'POST', path: string, body: Record<string, unknown> | null): Promise<Json> {
    const token = await this.options.tokens.accessToken();
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
    if (body !== null) headers['Content-Type'] = 'application/json';
    if (this.options.loginCustomerId !== null) headers['login-customer-id'] = this.options.loginCustomerId;
    const url = `${this.options.baseUrl ?? ADS_BASE}/${ADS_VERSION}${path}`;
    const { status, json } = await exchange(
      this.options.fetchImpl,
      url,
      { method, headers, body: body === null ? undefined : JSON.stringify(body) },
      'The Google Ads API',
      this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    const failure = asRecord(json.error);
    if (failure !== null || status >= 400) throw this.refusal(status, failure);
    return json;
  }

  private refusal(status: number, failure: Json | null): AdsApiError {
    const { redactor } = this.options;
    const rpcStatus = asString(failure?.status);
    const codes: AdsErrorCode[] = [];
    const messages: string[] = [];
    let requestId: string | null = null;
    let location: string | null = null;
    let policy: string | null = null;
    for (const detail of asArray(failure?.details)) {
      const record = asRecord(detail);
      const id = asString(record?.requestId);
      if (id !== null && REQUEST_ID.test(id)) requestId = id;
      for (const entry of asArray(record?.errors)) {
        const error = asRecord(entry);
        for (const [kind, value] of Object.entries(asRecord(error?.errorCode) ?? {})) {
          if (ERROR_KIND.test(kind) && typeof value === 'string' && ERROR_VALUE.test(value)) codes.push({ kind, value });
        }
        location ??= locationOf(error);
        policy ??= policyOf(error);
        const text = asString(error?.message);
        // The value Google names is one this CLI sent (a headline, a keyword): shown, after the redaction pass, to find it.
        const trigger = asString(asRecord(error?.trigger)?.stringValue);
        if (text !== null && messages.length < 3) messages.push(trigger === null ? text : `${text} (value "${trigger}")`);
      }
    }
    if (messages.length === 0) {
      const text = asString(failure?.message);
      if (text !== null) messages.push(text);
    }
    const parts = [`HTTP ${status}`];
    if (rpcStatus !== null && ERROR_VALUE.test(rpcStatus)) parts.push(rpcStatus);
    for (const code of codes.slice(0, 3)) parts.push(`${code.kind} ${code.value}`);
    if (location !== null) parts.push(`at ${location}`);
    if (requestId !== null) parts.push(`request ${requestId}`);
    const message = messages.length === 0 ? 'no message' : foreignText(redactor, messages.join(' / '), MAX_MESSAGE_CHARS);
    if (policy !== null) {
      const policyText = foreignText(redactor, policy, MAX_MESSAGE_CHARS);
      return new AdsApiError(status, codes, `Google Ads refused the request (${parts.join(', ')}): ${message} Policy: ${policyText}`, hintFor(status, codes, rpcStatus));
    }
    return new AdsApiError(status, codes, `Google Ads refused the request (${parts.join(', ')}): ${message}`, hintFor(status, codes, rpcStatus));
  }
}

/** Where a mutate error points, as `mutate_operations[3].campaign_operation.create.name`, or null. */
function locationOf(error: Json | null): string | null {
  const parts: string[] = [];
  for (const element of asArray(asRecord(error?.location)?.fieldPathElements)) {
    const record = asRecord(element);
    const name = asString(record?.fieldName);
    if (name === null || !FIELD_NAME.test(name)) return null;
    const index = record?.index;
    parts.push(typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < 100_000 ? `${name}[${index}]` : name);
    if (parts.length >= 8) break;
  }
  return parts.length === 0 ? null : parts.join('.');
}

/** A policy violation's name, the policy's key and whether Google lets it be submitted for review, or null. */
function policyOf(error: Json | null): string | null {
  const details = asRecord(asRecord(error?.details)?.policyViolationDetails);
  if (details === null) return null;
  const name = asString(details.externalPolicyName);
  const key = asString(asRecord(details.key)?.policyName);
  const parts = [name ?? key ?? 'unnamed'];
  if (key !== null && name !== null) parts.push(`(${key})`);
  if (typeof details.isExemptible === 'boolean') parts.push(details.isExemptible ? 'exemptible' : 'not exemptible');
  return parts.join(' ');
}
