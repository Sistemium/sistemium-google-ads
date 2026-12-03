/**
 * The one place that decides what a secret looks like in text.
 *
 * Everything the CLI prints or throws passes through a `Redactor`, and it keeps
 * no other way out. Redaction is the last line of defence, not the first: the
 * private key never leaves the process (only a signature made with it does),
 * the access token only travels in an `Authorization` header, output is built
 * from named fields, and error text is fixed or comes from Google's `message`
 * fields alone.
 *
 * The passes, in this order:
 * - the exact secrets the process holds (the key as `.env` holds it, the PEM,
 *   each line of the PEM's body, the signed assertion, the access token),
 *   raw and in the two encodings a body or a URL may carry them in;
 * - a PEM private key block, whole or cut short;
 * - `Bearer <anything>`, the shape of an echoed header;
 * - `<name>=<anything>` and `"<name>": "<anything>"` for the credential
 *   parameters of OAuth (`access_token`, `assertion`, `refresh_token`,
 *   `client_secret`, `id_token`, `private_key`);
 * - the shapes of Google's credentials, which catch one the process did not
 *   know it held: an access token (`ya29.`), a refresh token (`1//`), an OAuth
 *   client secret (`GOCSPX-`) and a signed JWT (`eyJ….eyJ….…`).
 */

export const REDACTED = '[REDACTED]';

/** A secret shorter than this is not added: replacing "abc" would corrupt unrelated text. */
const MIN_SECRET_LENGTH = 8;

const PEM_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const BEARER = /Bearer\s+[^\s"',;]+/g;
const CREDENTIAL_NAMES = 'access_token|assertion|refresh_token|client_secret|id_token|private_key';
const CREDENTIAL_PARAM = new RegExp(`\\b(${CREDENTIAL_NAMES})=[^&\\s"']+`, 'g');
const CREDENTIAL_JSON = new RegExp(`("(?:${CREDENTIAL_NAMES})"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`, 'g');
const GOOGLE_SHAPES = [
  /ya29\.[A-Za-z0-9_.-]{20,}/g,
  /1\/\/[A-Za-z0-9_-]{20,}/g,
  /GOCSPX-[A-Za-z0-9_-]{10,}/g,
  /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

export interface Redactor {
  /** Teach the redactor a secret this process now holds. Values too short to be one are ignored. */
  addSecret(value: string | null | undefined): void;
  /** `text` with every secret replaced by `[REDACTED]`. */
  redact(text: string): string;
}

/** The ways one secret may appear in text: as is, URL-encoded, and as inside a JSON string. */
function variantsOf(secret: string): string[] {
  const variants = new Set<string>([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]);
  return [...variants].filter((v) => v.length >= MIN_SECRET_LENGTH);
}

export function createRedactor(initial: ReadonlyArray<string | null | undefined> = []): Redactor {
  const secrets = new Set<string>();
  const addSecret = (value: string | null | undefined): void => {
    if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) return;
    for (const variant of variantsOf(value)) secrets.add(variant);
  };
  for (const value of initial) addSecret(value);

  return {
    addSecret,
    redact(text: string): string {
      let out = text;
      // Longest first, so a secret that contains another is replaced whole.
      for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join(REDACTED);
      out = out
        .replace(PEM_BLOCK, REDACTED)
        .replace(BEARER, `Bearer ${REDACTED}`)
        .replace(CREDENTIAL_PARAM, `$1=${REDACTED}`)
        .replace(CREDENTIAL_JSON, `$1"${REDACTED}"`);
      for (const shape of GOOGLE_SHAPES) out = out.replace(shape, REDACTED);
      return out;
    },
  };
}

/** A single line of text from the other side: control characters (an escape sequence included) become spaces. */
export function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Text from the other side, made safe to print: redacted FIRST, then flattened
 * to one line and cut. The order matters: a cut can split a token so that what
 * is left matches neither its exact value nor its shape, and a fragment of a
 * credential is a leak all the same.
 */
export function foreignText(redactor: Redactor, text: string, maxChars: number): string {
  return oneLine(redactor.redact(text)).slice(0, maxChars);
}

/**
 * A value from the other side as indented JSON, whole: every string in it, keys
 * included, is redacted before it is put into JSON, whose escapes could hide a
 * secret from its exact value. JSON escapes the control characters up to 0x1f
 * itself; the ones above become spaces.
 */
export function foreignJson(redactor: Redactor, value: unknown): string {
  const clean = (inner: unknown): unknown => {
    if (typeof inner === 'string') return redactor.redact(inner);
    if (Array.isArray(inner)) return inner.map(clean);
    if (typeof inner === 'object' && inner !== null) return Object.fromEntries(Object.entries(inner).map(([key, field]) => [redactor.redact(key), clean(field)]));
    return inner;
  };
  return JSON.stringify(clean(value), null, 2).replace(/[\u007f-\u009f]/g, ' ');
}
