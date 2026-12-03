import { createSign } from 'node:crypto';
import { GoogleAdsCliError } from './errors.js';
import { DEFAULT_TIMEOUT_MS, asString, exchange } from './http.js';
import { foreignText, type Redactor } from './redact.js';

/**
 * An access token for the Google Ads API or the Tag Manager API, from the
 * service account's key.
 *
 * No client library: a service-account token is one signed JWT exchanged at one
 * endpoint (RFC 7523). The private key never leaves the process; only the
 * signature made with it does, in the body of one POST to Google's token
 * endpoint, and the access token that comes back is taught to the redactor
 * before anything else reads it. Both live in memory only, for one run, and
 * the token leaves this file only as the one `Authorization` header.
 */

/** Pinned. Tests pass another; the CLI's entry cannot, or the signed assertion could be sent to any host. */
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/**
 * What a token may be asked for: a closed choice, so that the Ads command can
 * never get a Tag Manager token, or the other way round, and no command can ask
 * for anything else.
 *
 * - `ads`: the one scope the Google Ads API has. What the token may DO is the
 *   service account's access level in the account.
 * - `tagManagerRead`: reports and dry runs.
 * - `tagManagerEdit`: an `--apply`, which edits a draft. The scopes that make a
 *   version, publish, delete a container or touch users and accounts are not
 *   here, so whatever rights the container gives the service account, the token
 *   carries none of those.
 */
export const SCOPES = {
  ads: 'https://www.googleapis.com/auth/adwords',
  tagManagerRead: 'https://www.googleapis.com/auth/tagmanager.readonly',
  tagManagerEdit: 'https://www.googleapis.com/auth/tagmanager.readonly https://www.googleapis.com/auth/tagmanager.edit.containers',
} as const;

export type Access = keyof typeof SCOPES;

const ERROR_CODE = /^[a-z_]{3,40}$/;
const MAX_MESSAGE_CHARS = 300;

export interface ServiceAccountKey {
  readonly clientEmail: string;
  /** PEM, as Google issues it in the key's `private_key`. */
  readonly privateKey: string;
}

export interface TokenSourceOptions<A extends Access> {
  readonly key: ServiceAccountKey;
  readonly access: A;
  readonly redactor: Redactor;
  readonly now: () => Date;
  readonly fetchImpl: typeof fetch;
  /** Tests only. */
  readonly tokenUrl?: string;
  readonly timeoutMs?: number;
}

/** The RFC 7523 assertion Google exchanges for an access token. */
export function signAssertion(key: ServiceAccountKey, access: Access, now: Date, audience: string): string {
  const iat = Math.floor(now.getTime() / 1000);
  const encode = (value: object): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  const header = encode({ alg: 'RS256', typ: 'JWT' });
  // Google refuses an assertion whose `exp` is more than an hour after `iat`.
  const claims = encode({ iss: key.clientEmail, scope: SCOPES[access], aud: audience, iat, exp: iat + 3600 });
  const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(key.privateKey).toString('base64url');
  return `${header}.${claims}.${signature}`;
}

function hintFor(code: string | null): string | null {
  if (code === 'invalid_grant') return 'Google refused the service account\'s key: it may have been deleted or disabled, or this machine\'s clock is off. The owner issues a new key; no session can.';
  if (code === 'invalid_client' || code === 'unauthorized_client') return 'Google does not accept this service account. The owner checks it in the Cloud console.';
  return null;
}

/** The token of one run, for one access. A client takes the source of its own API's access and no other's. */
export class TokenSource<A extends Access> {
  readonly access: A;
  private readonly options: TokenSourceOptions<A>;
  private token: Promise<string> | null = null;

  constructor(options: TokenSourceOptions<A>) {
    this.access = options.access;
    this.options = options;
    options.redactor.addSecret(options.key.privateKey);
  }

  /** The one header the token travels in. One token per run: it is good for an hour, and a run takes seconds. */
  async authorization(): Promise<{ readonly Authorization: string }> {
    this.token ??= this.fetchToken();
    const token = await this.token;
    return { Authorization: `Bearer ${token}` };
  }

  private async fetchToken(): Promise<string> {
    const { key, redactor, now, fetchImpl } = this.options;
    const url = this.options.tokenUrl ?? TOKEN_URL;
    const assertion = signAssertion(key, this.options.access, now(), TOKEN_URL);
    redactor.addSecret(assertion);
    const { status, json } = await exchange(
      fetchImpl,
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      },
      'Google\'s token endpoint',
      this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    const token = asString(json.access_token);
    // Taught before anything else looks at the answer, so that no message built from it can carry the token.
    redactor.addSecret(token);
    if (status >= 400 || token === null) {
      const raw = asString(json.error);
      const code = raw !== null && ERROR_CODE.test(raw) ? raw : null;
      const description = asString(json.error_description);
      const parts = [`HTTP ${status}`];
      if (code !== null) parts.push(code);
      const text = description === null ? 'no description' : foreignText(redactor, description, MAX_MESSAGE_CHARS);
      throw new GoogleAdsCliError('GOOGLE_TOKEN_REFUSED', `Google issued no access token (${parts.join(', ')}): ${text}`, hintFor(code));
    }
    if (token.length < 20 || /\s/.test(token)) {
      throw new GoogleAdsCliError('GOOGLE_TOKEN_REFUSED', 'Google answered with an access token of an unexpected shape.');
    }
    return token;
  }
}
