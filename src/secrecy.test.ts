/**
 * The service account's key never leaves the process, and the access token
 * leaves it only in an `Authorization` header to the Google Ads API. For every
 * command and every way Google (or the network) can go wrong, nothing the run
 * exposes holds a secret: not stdout, not stderr, not a thrown error.
 *
 * "Holds a secret" is `leaksIn`: a whole secret or its first 8 characters. A
 * prefix is a leak too, and it is what a parser error that quotes the start of
 * a body, or a cut made before redaction, would produce.
 *
 * Each scenario is built so that ONE defence is the only thing standing between
 * it and a leak, which is what lets a mutation of that defence fail a test (see
 * `test-support.ts` for the shapes of the secrets).
 */
import type { ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ACCESS_TOKEN,
  CONVERSIONS_FILE,
  CUSTOMER_ID,
  FOREIGN_TOKEN,
  PEM_LINES,
  PRIVATE_KEY,
  RAW_KEY,
  SECRETS,
  SPEC_FILE,
  adsFailure,
  closedPort,
  configText,
  envText,
  execute,
  exposedBy,
  isAds,
  isToken,
  leaksIn,
  sendJson,
  standardGoogle,
  startStandIn,
  type Handler,
  type Result,
  type StandIn,
} from './test-support.js';
import { changeCode } from './changes.js';
import type { CliDeps } from './cli.js';

let standIn: StandIn;

beforeAll(async () => {
  standIn = await startStandIn();
});
afterAll(async () => {
  await standIn.close();
});
beforeEach(() => {
  standIn.requests.length = 0;
  standIn.setHandler(standardGoogle);
});

const COMMANDS: string[][] = [
  ['whoami'],
  ['campaigns'],
  ['daily'],
  ['search-terms'],
  ['keywords'],
  ['negatives'],
  ['ads'],
  ['conversions'],
  ['query', 'SELECT campaign.name FROM campaign'],
  // The changes, as dry runs, which Google is sent to check, and one sent for real.
  ['add-negatives', '--campaign', '111', 'darbas'],
  ['remove-negatives', '--list', '8001', '9101'],
  ['pause', '--ad-group', '5001'],
  ['enable', '--keyword', '5001~7001'],
  ['budget', '--campaign', '111', '12.50'],
  ['bid-ceiling', '--campaign', '111', '1.20'],
  ['create-campaign', '--file', SPEC_FILE],
  ['create-conversions', '--file', CONVERSIONS_FILE],
  ['keyword-urls', '--file', SPEC_FILE],
  ['ad-texts', '--file', SPEC_FILE],
  ['pause', '--campaign', '111', '--apply', changeCode([{ campaignOperation: { update: { resourceName: `customers/${CUSTOMER_ID}/campaigns/111`, status: 'PAUSED' }, updateMask: 'status' } }])],
];

/** Every secret at once, the way an echo would carry them. */
const ECHO = `${ACCESS_TOKEN} ${FOREIGN_TOKEN} ${RAW_KEY} ${PEM_LINES[3]} Bearer ${ACCESS_TOKEN}`;

/** `handler` for the Ads API's paths; the token endpoint keeps answering as it should. */
const onAds = (handler: Handler): Handler => (request, response) => (isAds(request) ? handler(request, response) : standardGoogle(request, response));
/** `handler` for the token endpoint; the Ads API keeps answering as it should. */
const onToken = (handler: Handler): Handler => (request, response) => (isToken(request) ? handler(request, response) : standardGoogle(request, response));

/** Every Ads call is refused with `message` in Google's envelope, in both of its message fields. */
const refusing = (message: string): Handler =>
  onAds((_request, response) => {
    const body = adsFailure(400, 'INVALID_ARGUMENT', 'requestError', 'BAD_RESOURCE_ID', message) as { error: Record<string, unknown> };
    body.error.message = message;
    sendJson(response, 400, body);
  });

/** A successful answer whose printable text fields all carry every secret. */
const echoingInSuccess: Handler = (request, response) => {
  const finish = response.end.bind(response) as (chunk?: unknown) => ServerResponse;
  response.end = ((chunk?: unknown) => {
    if (!isAds(request) || typeof chunk !== 'string') return finish(chunk);
    const decorate = (value: unknown, key = ''): unknown => {
      if (typeof value === 'string' && ['descriptiveName', 'name', 'searchTerm', 'text', 'topic', 'eventSnippet', 'finalUrls'].includes(key)) return `${value} ${ECHO}`;
      if (Array.isArray(value)) return value.map((inner) => decorate(inner, key));
      if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([inner, v]) => [inner, decorate(v, inner)]));
      return value;
    };
    return finish(JSON.stringify(decorate(JSON.parse(chunk))));
  }) as typeof response.end;
  standardGoogle(request, response);
};

interface Scenario {
  readonly name: string;
  readonly handler?: () => Handler;
  readonly overrides?: () => Promise<Partial<CliDeps>>;
  /** Strings, beyond the secrets, that must not appear anywhere. */
  readonly alsoMustNotAppear?: readonly string[];
  readonly fails: boolean;
  /** The echoed message is printed, redacted (rather than dropped). */
  readonly redactedMessage?: boolean;
  /** Every name Google sends carries the secrets, so a command that finds a thing by its name finds none. */
  readonly echoesNames?: boolean;
}

/** Commands that find the account's things by the names their file gives. */
const BY_NAME: ReadonlySet<string> = new Set(['keyword-urls', 'ad-texts']);

const SCENARIOS: Scenario[] = [
  { name: 'success, with every secret echoed in the text fields Google returns', handler: () => echoingInSuccess, fails: false, echoesNames: true },
  { name: 'a refusal that echoes the access token', handler: () => refusing(`Token ${ACCESS_TOKEN} is not valid here`), fails: true, redactedMessage: true },
  { name: 'a refusal that echoes a Google token the process never held', handler: () => refusing(`Token ${FOREIGN_TOKEN} expired`), fails: true, redactedMessage: true },
  { name: 'a refusal that echoes the key as .env holds it', handler: () => refusing(`Key ${RAW_KEY} rejected`), fails: true, redactedMessage: true },
  { name: 'a refusal that echoes one line of the private key', handler: () => refusing(`Key line ${PEM_LINES[5]} rejected`), fails: true, redactedMessage: true },
  {
    name: 'a refusal that echoes the start of a PEM block it was never given',
    handler: () => refusing('Bad key -----BEGIN PRIVATE KEY----- MIIopaquekeymaterial00000000 and more'),
    alsoMustNotAppear: ['opaquekeymaterial'],
    fails: true,
    redactedMessage: true,
  },
  {
    name: 'a refusal that echoes the Authorization header',
    handler: () => refusing('Rejected header Authorization: Bearer opaque.header-value-77, retry'),
    alsoMustNotAppear: ['opaque.header-value-77'],
    fails: true,
    redactedMessage: true,
  },
  {
    name: 'a refusal that echoes a URL with a token in it',
    handler: () => refusing('Bad request https://googleads.googleapis.com/v26/customers?access_token=opaquequeryvalue99&x=1'),
    alsoMustNotAppear: ['opaquequeryvalue99'],
    fails: true,
    redactedMessage: true,
  },
  {
    name: 'a refusal that echoes credentials as JSON',
    handler: () => refusing('Body was {"assertion": "opaqueassertion55", "refresh_token": "opaquerefresh66"}'),
    alsoMustNotAppear: ['opaqueassertion55', 'opaquerefresh66'],
    fails: true,
    redactedMessage: true,
  },
  {
    name: 'a token endpoint that echoes the assertion it was sent',
    handler: () =>
      onToken((request, response) => {
        const assertion = new URLSearchParams(request.body).get('assertion') ?? '';
        sendJson(response, 400, { error: 'invalid_grant', error_description: `Assertion ${assertion} has a bad signature` });
      }),
    fails: true,
    redactedMessage: true,
  },
  {
    name: 'a token endpoint that refuses while echoing the token it would have issued',
    handler: () => onToken((_request, response) => sendJson(response, 400, { error: 'invalid_grant', access_token: ACCESS_TOKEN, error_description: `Not issuing ${ACCESS_TOKEN}` })),
    fails: true,
    redactedMessage: true,
  },
  {
    name: 'an Ads answer that is not JSON and starts with the token',
    handler: () => onAds((_request, response) => void response.writeHead(200, { 'content-type': 'text/plain' }).end(`${ACCESS_TOKEN} is the token ${ECHO}`)),
    fails: true,
  },
  {
    name: 'a token answer that is not JSON and quotes the key',
    handler: () => onToken((_request, response) => void response.writeHead(500, { 'content-type': 'text/plain' }).end(`${PRIVATE_KEY} ${RAW_KEY}`)),
    fails: true,
  },
  {
    name: 'a gateway error page that quotes the secrets',
    handler: () => onAds((_request, response) => void response.writeHead(502, { 'content-type': 'text/html' }).end(`<html>${ECHO} Bad gateway</html>`)),
    fails: true,
  },
  {
    name: 'a connection that is refused',
    overrides: async () => {
      const port = await closedPort();
      return { adsBase: `http://127.0.0.1:${port}`, tokenUrl: `http://127.0.0.1:${port}/token` };
    },
    fails: true,
  },
  { name: 'a Google that never answers', handler: () => onAds(() => undefined), overrides: async () => ({ timeoutMs: 150 }), fails: true },
  { name: 'a connection cut mid-request', handler: () => onAds((_request, response) => response.destroy()), fails: true },
];

function assertNothingLeaked(result: Result, scenario: Scenario): void {
  expect(result.thrown).toBeNull();
  const secrets = [...SECRETS, ...standIn.assertions(), ...(scenario.alsoMustNotAppear ?? [])];
  expect(leaksIn(exposedBy(result), secrets)).toEqual([]);
  // Wherever the access token travelled, it travelled in the header, and only to the Ads API.
  for (const request of standIn.requests) {
    const rest = [request.url, request.body, ...Object.entries(request.headers).filter(([name]) => name !== 'authorization').map(([, value]) => String(value))].join('\n');
    expect(leaksIn(rest, [ACCESS_TOKEN, RAW_KEY, ...PEM_LINES])).toEqual([]);
    if (isToken(request)) expect(request.headers.authorization).toBeUndefined();
    // The assertion goes in the token request's body and nowhere else.
    if (!isToken(request)) expect(leaksIn([request.url, request.body, JSON.stringify(request.headers)].join('\n'), standIn.assertions())).toEqual([]);
    else expect(request.url).toBe('/token');
  }
}

describe.each(SCENARIOS)('$name', (scenario) => {
  it.each(COMMANDS)('%s leaks nothing', async (...args) => {
    if (scenario.handler) standIn.setHandler(scenario.handler());
    const overrides = scenario.overrides ? await scenario.overrides() : {};
    const result = await execute(standIn, args, overrides);

    assertNothingLeaked(result, scenario);
    // Looked up by a name that no longer matches, the campaign is not found: a refusal, which leaks nothing either.
    const fails = scenario.fails || (scenario.echoesNames === true && BY_NAME.has(args[0] ?? ''));
    expect(result.code).toBe(fails ? 1 : 0);
    if (scenario.redactedMessage) expect(result.stderr).toContain('[REDACTED]');
    if (fails) expect(result.stderr).toMatch(/^error: [A-Z_]+:/);
    else expect(result.stdout).toContain('[REDACTED]');
  });
});

describe('an environment file that is itself the problem', () => {
  it.each([
    ['the key in the account number', `GOOGLE_ADS_SERVICE_ACCOUNT_KEY=${RAW_KEY}\nGOOGLE_ADS_CUSTOMER_ID=${RAW_KEY}\n`],
    ['the key in the manager number', `GOOGLE_ADS_SERVICE_ACCOUNT_KEY=${RAW_KEY}\nGOOGLE_ADS_CUSTOMER_ID=1234567890\nGOOGLE_ADS_LOGIN_CUSTOMER_ID=${RAW_KEY}\n`],
    ['a key cut short', `GOOGLE_ADS_SERVICE_ACCOUNT_KEY=${RAW_KEY.slice(0, 900)}\nGOOGLE_ADS_CUSTOMER_ID=1234567890\n`],
    ['a key whose PEM is cut short', `GOOGLE_ADS_SERVICE_ACCOUNT_KEY=${Buffer.from(JSON.stringify({ type: 'service_account', client_email: 'a@b.iam.gserviceaccount.com', private_key: PRIVATE_KEY.slice(0, 600) })).toString('base64')}\nGOOGLE_ADS_CUSTOMER_ID=1234567890\n`],
  ])('%s: refused, nothing sent, nothing quoted', async (_name, env) => {
    const result = await execute(standIn, ['whoami'], { env });
    expect(result.thrown).toBeNull();
    expect(result.code).toBe(1);
    expect(leaksIn(exposedBy(result), [...SECRETS, RAW_KEY.slice(0, 900)])).toEqual([]);
    expect(standIn.requests).toEqual([]);
  });
});

describe('a config file that is itself the problem', () => {
  // The config is read before the key is, so the redactor knows no secret yet: only a message that quotes nothing keeps it out.
  it.each([
    ['the key as the site', configText({ site: RAW_KEY })],
    ['the key as the campaign folder', configText({ campaignDir: RAW_KEY })],
    ['the key as the env file', configText({ envFile: RAW_KEY })],
    ['the key as the override variable', configText({ envFileVariable: RAW_KEY })],
    ['the key as the question address', configText({ questionUrl: RAW_KEY })],
    ['the key as a field\'s name', configText({ [RAW_KEY]: 1 })],
    ['a line of the private key as a field\'s name', configText({ [PEM_LINES[2]!]: 1 })],
    ['the env file pasted in its place', envText()],
    ['the key itself', RAW_KEY],
  ])('%s: refused, nothing sent, nothing quoted', async (_name, config) => {
    const result = await execute(standIn, ['whoami'], { config });
    expect(result.thrown).toBeNull();
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error: CONFIG_INVALID:/);
    expect(leaksIn(exposedBy(result))).toEqual([]);
    expect(standIn.requests).toEqual([]);
  });
});
