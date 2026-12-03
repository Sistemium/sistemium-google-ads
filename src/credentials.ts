import { createPrivateKey } from 'node:crypto';
import type { ServiceAccountKey } from './auth.js';
import type { EnvFileNames } from './config-file.js';
import { GoogleAdsCliError } from './errors.js';
import type { Redactor } from './redact.js';

/**
 * Where the CLIs get their settings: the env file the repository's config
 * names (`envFile`), at its root. The Ads CLI reads three variables, the Tag
 * Manager CLI the key alone.
 *
 * Not through `dotenv/config` or `process.loadEnvFile`: both put every
 * variable of the file into `process.env`, and the file also holds the
 * repository's other secrets (a database URI, OAuth secrets). The parser reads the names it is asked
 * for and keeps nothing else, and the values are never put in `process.env` or
 * in a message. `process.env` is not a source either: the key is the owner's to
 * replace in the file, and one exported in a shell would outlive the change.
 */

/** The service account's JSON key as Google issues it: base64-encoded onto one line, or the JSON itself on one line. */
export const KEY_VARIABLE = 'GOOGLE_ADS_SERVICE_ACCOUNT_KEY';
/** The Ads account the reports are of, `123-456-7890` or `1234567890`. */
export const CUSTOMER_VARIABLE = 'GOOGLE_ADS_CUSTOMER_ID';
/** Optional: the manager account the service account reaches the account through, when it is a user of a manager and not of the account itself. */
export const LOGIN_CUSTOMER_VARIABLE = 'GOOGLE_ADS_LOGIN_CUSTOMER_ID';

export const VARIABLES = [KEY_VARIABLE, CUSTOMER_VARIABLE, LOGIN_CUSTOMER_VARIABLE] as const;

export interface KeySettings {
  readonly key: ServiceAccountKey;
  /** The raw value as the file holds it, so the redactor can be taught it too. */
  readonly rawKey: string;
}

export interface Settings extends KeySettings {
  /** Ten digits. */
  readonly customerId: string;
  readonly loginCustomerId: string | null;
}

const SERVICE_ACCOUNT_EMAIL = /^[a-z0-9-]{1,80}@[a-z0-9-]{1,80}\.iam\.gserviceaccount\.com$/;

/**
 * The values of `keys` in dotenv-style text: `KEY=value`, an optional `export `,
 * single or double quotes, `#` comments on their own line or after an unquoted
 * value. The last definition of a key wins, as in dotenv. Other keys are
 * skipped without being stored.
 */
export function parseEnvValues(text: string, keys: readonly string[]): Map<string, string> {
  const wanted = new Set(keys);
  const found = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1]!;
    if (!wanted.has(key)) continue;
    let value = match[2]!;
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, '').trim();
    }
    found.set(key, value);
  }
  return found;
}

/** `123-456-7890` or `1234567890` as ten digits; null for anything else. */
export function customerIdOf(text: string): string | null {
  const digits = text.trim().replace(/-/g, '');
  return /^\d{10}$/.test(digits) ? digits : null;
}

/** Ten digits as Google Ads writes them, `123-456-7890`. */
export function formatCustomerId(id: string): string {
  return /^\d{10}$/.test(id) ? `${id.slice(0, 3)}-${id.slice(3, 6)}-${id.slice(6)}` : '?';
}

/** The service account and its key, from the JSON key Google issues. Nothing of the value is quoted on failure. */
export function parseServiceAccountKey(raw: string): ServiceAccountKey {
  const invalid = (): GoogleAdsCliError =>
    new GoogleAdsCliError(
      'INVALID_CREDENTIALS',
      `${KEY_VARIABLE} is not a service account's JSON key.`,
      'It holds the key file Google issues, base64-encoded onto one line (base64 < key.json | tr -d \'\\n\').',
    );
  const text = raw.trim();
  let decoded = text;
  if (!text.startsWith('{')) {
    if (!/^[A-Za-z0-9+/=_-]+$/.test(text)) throw invalid();
    decoded = Buffer.from(text, 'base64').toString('utf8');
  }
  let key: unknown;
  try {
    key = JSON.parse(decoded);
  } catch {
    throw invalid();
  }
  if (typeof key !== 'object' || key === null || Array.isArray(key)) throw invalid();
  const { type, client_email: clientEmail, private_key: privateKey } = key as Record<string, unknown>;
  if (type !== 'service_account' || typeof clientEmail !== 'string' || typeof privateKey !== 'string') throw invalid();
  if (!SERVICE_ACCOUNT_EMAIL.test(clientEmail)) throw invalid();
  try {
    // Parsed here, so a truncated key is reported as such and not as a refusal by Google.
    createPrivateKey(privateKey);
  } catch {
    throw invalid();
  }
  return { clientEmail, privateKey };
}

/** The redactor taught the key every way it may be quoted: as the file holds it, the PEM, and each line of the PEM's body. */
export function teachKey(redactor: Redactor, settings: KeySettings): void {
  redactor.addSecret(settings.rawKey);
  redactor.addSecret(settings.key.privateKey);
  // Each line of the PEM's body too: a key quoted in part is a leak all the same.
  for (const line of settings.key.privateKey.split(/\r?\n/)) if (!line.startsWith('-----')) redactor.addSecret(line.trim());
}

/**
 * The values of `names` from the first file that defines each, in the order
 * given. `readText` answers null for a file that does not exist; any other
 * read failure is reported without the system's message.
 */
function readVariables(envFiles: readonly string[], readText: (path: string) => string | null, where: EnvFileNames, names: readonly string[], needed: string): Map<string, string> {
  const values = new Map<string, string>();
  let found = 0;
  for (const path of envFiles) {
    let text: string | null;
    try {
      text = readText(path);
    } catch {
      throw new GoogleAdsCliError('ENV_FILE_UNREADABLE', 'An environment file exists but cannot be read.', 'Check its permissions.');
    }
    if (text === null) continue;
    found += 1;
    for (const [key, value] of parseEnvValues(text, names)) {
      if (!values.has(key) && value !== '') values.set(key, value);
    }
  }
  if (found === 0) {
    throw new GoogleAdsCliError(
      'ENV_FILE_NOT_FOUND',
      'No environment file was found.',
      `The repo-root ${where.envFile} (or the one file ${where.envFileVariable} names) must define ${needed}.`,
    );
  }
  return values;
}

function rawKeyOf(values: ReadonlyMap<string, string>): string {
  const rawKey = values.get(KEY_VARIABLE);
  if (!rawKey) throw new GoogleAdsCliError('MISSING_CREDENTIALS', `${KEY_VARIABLE} is not set in the environment file.`, 'The owner creates the service account and its key.');
  return rawKey;
}

/** The Tag Manager CLI's settings: the key, and no other variable is read. */
export function loadKey(envFiles: readonly string[], readText: (path: string) => string | null, where: EnvFileNames): KeySettings {
  const rawKey = rawKeyOf(readVariables(envFiles, readText, where, [KEY_VARIABLE], KEY_VARIABLE));
  return { key: parseServiceAccountKey(rawKey), rawKey };
}

/** The Ads CLI's settings: the key and the account. */
export function loadSettings(envFiles: readonly string[], readText: (path: string) => string | null, where: EnvFileNames): Settings {
  const values = readVariables(envFiles, readText, where, VARIABLES, `${KEY_VARIABLE} and ${CUSTOMER_VARIABLE}`);
  const rawKey = rawKeyOf(values);
  const rawCustomer = values.get(CUSTOMER_VARIABLE);
  if (!rawCustomer) throw new GoogleAdsCliError('MISSING_CREDENTIALS', `${CUSTOMER_VARIABLE} is not set in the environment file.`, 'It is the Ads account\'s number, shown at the top of the Google Ads screen.');
  // Never echo a value: a key pasted into the wrong variable would be printed by a message that showed it.
  const customerId = customerIdOf(rawCustomer);
  if (customerId === null) throw new GoogleAdsCliError('INVALID_CREDENTIALS', `${CUSTOMER_VARIABLE} is not a ten-digit Ads account number.`);
  const rawLogin = values.get(LOGIN_CUSTOMER_VARIABLE);
  const loginCustomerId = rawLogin === undefined ? null : customerIdOf(rawLogin);
  if (rawLogin !== undefined && loginCustomerId === null) {
    throw new GoogleAdsCliError('INVALID_CREDENTIALS', `${LOGIN_CUSTOMER_VARIABLE} is not a ten-digit Ads account number.`);
  }
  return { key: parseServiceAccountKey(rawKey), rawKey, customerId, loginCustomerId };
}
