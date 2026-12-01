import { describe, expect, it } from 'vitest';
import { customerIdOf, formatCustomerId, loadSettings, parseEnvValues, parseServiceAccountKey } from './credentials.js';
import { GoogleAdsCliError } from './errors.js';
import { conversions, dayIn, money, numberOf, percent, resolvePeriod } from './period.js';
import { REDACTED, createRedactor, foreignText } from './redact.js';
import { CLIENT_EMAIL, CONFIG, PRIVATE_KEY, RAW_KEY, serviceAccountJson } from './test-support.js';

describe('the redactor', () => {
  it('replaces a secret it holds, raw, URL-encoded and JSON-escaped', () => {
    const secret = 'opaque/secret+value"with=quotes';
    const redactor = createRedactor([secret]);
    expect(redactor.redact(`a ${secret} b ${encodeURIComponent(secret)} c ${JSON.stringify(secret)}`)).toBe(`a ${REDACTED} b ${REDACTED} c "${REDACTED}"`);
  });

  it('ignores a value too short to be a secret', () => {
    expect(createRedactor(['abc']).redact('abc abc')).toBe('abc abc');
  });

  it.each([
    ['a Google access token', 'got ya29.a0AfH6SMBxxxxxxxxxxxxxxxxxxxxxxx here', `got ${REDACTED} here`],
    ['a refresh token', 'rt 1//0gAbcdefghijklmnopqrstuvwxyz end', `rt ${REDACTED} end`],
    ['an OAuth client secret', 'cs GOCSPX-abcdefghijklmnop end', `cs ${REDACTED} end`],
    ['a signed JWT', 'jwt eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJhQGIuY29tIn0.c2lnbmF0dXJlLXBhcnQ end', `jwt ${REDACTED} end`],
    ['a Bearer header', 'Authorization: Bearer whatever-it-is, next', `Authorization: Bearer ${REDACTED}, next`],
    ['a credential parameter', 'x?assertion=abc.def&refresh_token=zzz&y=1', `x?assertion=${REDACTED}&refresh_token=${REDACTED}&y=1`],
    ['a credential in JSON', '{"access_token": "abc", "private_key": "k\\"ey", "name": "kept"}', `{"access_token": "${REDACTED}", "private_key": "${REDACTED}", "name": "kept"}`],
    ['a PEM block', 'k -----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY----- end', `k ${REDACTED} end`],
    ['a PEM block cut short', 'k -----BEGIN RSA PRIVATE KEY-----\nMIIabc', `k ${REDACTED}`],
  ])('replaces %s it never held', (_name, text, expected) => {
    expect(createRedactor().redact(text)).toBe(expected);
  });

  it('redacts foreign text before it cuts it, so a cut cannot leave a fragment', () => {
    const secret = 'zq8-a-secret-the-process-holds-0123456789';
    const text = `${'x'.repeat(10)} ${secret}`;
    const shown = foreignText(createRedactor([secret]), text, 25);
    expect(shown).toBe(`${'x'.repeat(10)} ${REDACTED}`);
    expect(shown).not.toContain(secret.slice(0, 8));
  });

  it('flattens control characters, so a field cannot move the terminal', () => {
    expect(foreignText(createRedactor(), 'a\u001b[2Jb\nc\u0007d', 100)).toBe('a [2Jb c d');
  });
});

describe('the settings', () => {
  it('reads the names it is asked for and nothing else', () => {
    const values = parseEnvValues('# c\nexport A=1\nB="two words"\nC=x # note\nD=secret\nA=last\n', ['A', 'B', 'C']);
    expect([...values]).toEqual([['A', 'last'], ['B', 'two words'], ['C', 'x']]);
  });

  it('takes an account number with or without hyphens, and nothing else', () => {
    expect(customerIdOf('123-456-7890')).toBe('1234567890');
    expect(customerIdOf(' 1234567890 ')).toBe('1234567890');
    expect(customerIdOf('123456789')).toBeNull();
    expect(customerIdOf('123-456-789a')).toBeNull();
    expect(formatCustomerId('1234567890')).toBe('123-456-7890');
  });

  it('takes the key base64-encoded or as JSON on one line', () => {
    expect(parseServiceAccountKey(RAW_KEY)).toEqual({ clientEmail: CLIENT_EMAIL, privateKey: PRIVATE_KEY });
    expect(parseServiceAccountKey(serviceAccountJson())).toEqual({ clientEmail: CLIENT_EMAIL, privateKey: PRIVATE_KEY });
  });

  it.each([
    ['a user\'s OAuth client', serviceAccountJson({ type: 'authorized_user' })],
    ['an address that is not a service account\'s', serviceAccountJson({ client_email: 'someone@gmail.com' })],
    ['a key that is not a key', serviceAccountJson({ private_key: '-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----\n' })],
    ['not JSON', 'eyJub3Q'],
  ])('refuses %s, quoting nothing', (_name, raw) => {
    let caught: unknown = null;
    try {
      parseServiceAccountKey(raw);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GoogleAdsCliError);
    expect((caught as GoogleAdsCliError).code).toBe('INVALID_CREDENTIALS');
    expect((caught as GoogleAdsCliError).message).not.toContain(raw.slice(0, 12));
  });

  it('takes each variable from the first file that defines it', () => {
    const files: Record<string, string> = {
      '/a/.env': 'GOOGLE_ADS_CUSTOMER_ID=1111111111\n',
      '/b/.env': `GOOGLE_ADS_SERVICE_ACCOUNT_KEY=${RAW_KEY}\nGOOGLE_ADS_CUSTOMER_ID=2222222222\nGOOGLE_ADS_LOGIN_CUSTOMER_ID=333-333-3333\n`,
    };
    const settings = loadSettings(['/missing/.env', '/a/.env', '/b/.env'], (path) => files[path] ?? null, CONFIG);
    expect(settings).toMatchObject({ customerId: '1111111111', loginCustomerId: '3333333333', rawKey: RAW_KEY, key: { clientEmail: CLIENT_EMAIL } });
  });

  it('reports an unreadable file without the system\'s message', () => {
    expect(() =>
      loadSettings(['/x/.env'], () => {
        throw new Error('EACCES: permission denied, open /x/.env');
      }, CONFIG),
    ).toThrow('An environment file exists but cannot be read.');
  });
});

describe('the period and the figures', () => {
  it('reads today in the account\'s time zone', () => {
    // 23:30 UTC on the 21st is already the 22nd in Vilnius and still the 21st in Los Angeles.
    const now = new Date('2026-11-21T23:30:00Z');
    expect(dayIn(now, 'Europe/Vilnius')).toBe('2026-11-22');
    expect(dayIn(now, 'America/Los_Angeles')).toBe('2026-11-21');
    expect(() => dayIn(now, 'Not/AZone')).toThrow(GoogleAdsCliError);
  });

  it('counts --days back from today, today included, and across a month', () => {
    expect(resolvePeriod({}, '2026-11-22')).toEqual({ from: '2026-11-16', to: '2026-11-22' });
    expect(resolvePeriod({ days: '1' }, '2026-11-22')).toEqual({ from: '2026-11-22', to: '2026-11-22' });
    expect(resolvePeriod({ days: '3' }, '2026-03-01')).toEqual({ from: '2026-02-27', to: '2026-03-01' });
    expect(resolvePeriod({ from: '2026-11-01' }, '2026-11-22')).toEqual({ from: '2026-11-01', to: '2026-11-22' });
  });

  it.each([
    [{ days: '0' }],
    [{ days: '401' }],
    [{ days: '7.5' }],
    [{ to: '2026-11-10' }],
    [{ from: '2026-11-10', to: '2026-11-01' }],
    [{ from: '2026-02-30' }],
    [{ from: '2024-01-01', to: '2026-11-22' }],
  ])('refuses %j', (options) => {
    expect(() => resolvePeriod(options, '2026-11-22')).toThrow(GoogleAdsCliError);
  });

  it('reads Google\'s numbers whether they come as strings or numbers', () => {
    expect(numberOf('15000000')).toBe(15_000_000);
    expect(numberOf('2.0')).toBe(2);
    expect(numberOf(0.04)).toBe(0.04);
    expect(numberOf('12; DROP')).toBe(0);
    expect(numberOf(undefined)).toBe(0);
    expect(money('15000000')).toBe('15.00');
    expect(money(312500)).toBe('0.31');
    expect(conversions('2.0')).toBe('2');
    expect(conversions(1.5)).toBe('1.50');
    expect(percent(0.1333)).toBe('13.33%');
  });
});
