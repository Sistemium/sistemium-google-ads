/**
 * The service account's key never leaves the process, and the access token
 * leaves it only in an `Authorization` header to the API it was issued for. For
 * every command of both CLIs and every way Google (or the network) can go wrong, nothing the run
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
  CHANGE_FILE,
  CONVERSIONS_FILE,
  CUSTOMER_ID,
  DB_SECRET,
  EDIT_TOKEN,
  FOREIGN_TOKEN,
  PEM_LINES,
  PRIVATE_KEY,
  RAW_KEY,
  READ_TOKEN,
  SECRETS,
  SPEC_FILE,
  adsFailure,
  changeText,
  closedPort,
  configText,
  containerContents,
  envText,
  execute,
  executeTagManager,
  exposedBy,
  isAds,
  isTagManager,
  isToken,
  leaksIn,
  sendJson,
  startStandIn,
  tagManagerConfigText,
  tagManagerGoogle,
  type Handler,
  type Result,
  type StandIn,
} from './test-support.js';
import { changeCode } from './changes.js';
import { parseTagManagerConfig } from './tag-manager-config.js';
import { changeCode as tagManagerCode, planOf } from './tag-manager-plan.js';
import { parseChangeSpec } from './tag-manager-spec.js';

let standIn: StandIn;
/** Both APIs as they should answer, with a container of its own for each test. */
let standardGoogle: Handler;

beforeAll(async () => {
  standIn = await startStandIn();
});
afterAll(async () => {
  await standIn.close();
});
beforeEach(() => {
  standIn.requests.length = 0;
  standardGoogle = tagManagerGoogle().handler;
  standIn.setHandler(standardGoogle);
});

const TAG_MANAGER = 'tag-manager';
/** The code of the test change, and the change sent for real with it: a draft made, and one of each write. */
const CHANGE_CODE = tagManagerCode(parseTagManagerConfig(tagManagerConfigText()), planOf(parseChangeSpec(changeText()), containerContents()).operations);

/** Each command, of the Ads CLI or, after `tag-manager`, of the Tag Manager CLI. */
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
  [TAG_MANAGER, 'whoami'],
  [TAG_MANAGER, 'tags'],
  [TAG_MANAGER, 'tags', '--from', 'live'],
  [TAG_MANAGER, 'triggers'],
  [TAG_MANAGER, 'variables', '--from', 'live'],
  [TAG_MANAGER, 'show', 'tag', 'GA4 view_cart'],
  [TAG_MANAGER, 'change', '--file', CHANGE_FILE],
  [TAG_MANAGER, 'change', '--file', CHANGE_FILE, '--apply', CHANGE_CODE],
];

/** A way the connection goes wrong, for whichever CLI runs. */
interface Overrides {
  readonly port?: number;
  readonly timeoutMs?: number;
}

/** A command of either CLI, run against the stand-in. */
function run(args: string[], { port, timeoutMs }: Overrides = {}): Promise<Result> {
  const deps = timeoutMs === undefined ? {} : { timeoutMs };
  const base = port === undefined ? null : `http://127.0.0.1:${port}`;
  const token = base === null ? {} : { tokenUrl: `${base}/token` };
  if (args[0] === TAG_MANAGER) return executeTagManager(standIn, args.slice(1), { ...deps, ...token, ...(base === null ? {} : { tagManagerBase: base }) });
  return execute(standIn, args, { ...deps, ...token, ...(base === null ? {} : { adsBase: base }) });
}

/** The token a command's run holds: Google can echo that one, and no other run's. */
const tokenOf = (args: readonly string[]): string => (args[0] !== TAG_MANAGER ? ACCESS_TOKEN : args.includes('--apply') ? EDIT_TOKEN : READ_TOKEN);
/** Every secret of a run at once, the way an echo would carry them. */
const echoOf = (args: readonly string[]): string => `${tokenOf(args)} ${FOREIGN_TOKEN} ${RAW_KEY} ${PEM_LINES[3]} Bearer ${tokenOf(args)}`;

/** Either API's paths. */
const isApi = (request: Parameters<Handler>[0]): boolean => isAds(request) || isTagManager(request);
/** `handler` for the APIs' paths; the token endpoint keeps answering as it should. */
const onApi = (handler: Handler): Handler => (request, response) => (isApi(request) ? handler(request, response) : standardGoogle(request, response));
/** `handler` for the token endpoint; the APIs keep answering as they should. */
const onToken = (handler: Handler): Handler => (request, response) => (isToken(request) ? handler(request, response) : standardGoogle(request, response));

/** Every API call is refused with `message` in Google's envelope, in every one of its message fields. */
const refusing = (message: string): Handler =>
  onApi((request, response) => {
    if (isTagManager(request)) return sendJson(response, 400, { error: { code: 400, message, status: 'INVALID_ARGUMENT', errors: [{ message, reason: message, domain: 'global' }], details: [{ reason: message }] } });
    const body = adsFailure(400, 'INVALID_ARGUMENT', 'requestError', 'BAD_RESOURCE_ID', message) as { error: Record<string, unknown> };
    body.error.message = message;
    sendJson(response, 400, body);
  });

/** A successful answer whose printable text fields all carry every secret. */
const echoingInSuccess = (args: readonly string[]): Handler => (request, response) => {
  const finish = response.end.bind(response) as (chunk?: unknown) => ServerResponse;
  response.end = ((chunk?: unknown) => {
    if (!isApi(request) || typeof chunk !== 'string') return finish(chunk);
    // A draft is found by its name, and what `show` prints too: there the names stay, and all the rest carries the secrets.
    const fields = isTagManager(request) ? (request.path.endsWith('/workspaces') ? [] : args.includes('show') ? ['value', 'notes'] : ['name', 'value', 'notes']) : ['descriptiveName', 'name', 'searchTerm', 'text', 'topic', 'eventSnippet', 'finalUrls'];
    const decorate = (value: unknown, key = ''): unknown => {
      if (typeof value === 'string' && fields.includes(key)) return `${value} ${echoOf(args)}`;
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
  readonly handler?: (args: readonly string[]) => Handler;
  readonly overrides?: () => Promise<Overrides>;
  /** Strings, beyond the secrets, that must not appear anywhere. */
  readonly alsoMustNotAppear?: readonly string[];
  readonly fails: boolean;
  /** The echoed message is printed, redacted (rather than dropped). */
  readonly redactedMessage?: boolean;
  /** Every name Google sends carries the secrets, so a command that finds a thing by its name finds none. */
  readonly echoesNames?: boolean;
}

/** Commands that find the account's things by the names their file gives. */
const BY_NAME: ReadonlySet<string> = new Set(['keyword-urls', 'ad-texts', 'change']);

const SCENARIOS: Scenario[] = [
  { name: 'success, with every secret echoed in the text fields Google returns', handler: echoingInSuccess, fails: false, echoesNames: true },
  { name: 'a refusal that echoes the access token', handler: (args) => refusing(`Token ${tokenOf(args)} is not valid here`), fails: true, redactedMessage: true },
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
    handler: (args) => onToken((_request, response) => sendJson(response, 400, { error: 'invalid_grant', access_token: tokenOf(args), error_description: `Not issuing ${tokenOf(args)}` })),
    fails: true,
    redactedMessage: true,
  },
  {
    name: 'an API answer that is not JSON and starts with the token',
    handler: (args) => onApi((_request, response) => void response.writeHead(200, { 'content-type': 'text/plain' }).end(`${tokenOf(args)} is the token ${echoOf(args)}`)),
    fails: true,
  },
  {
    name: 'a token answer that is not JSON and quotes the key',
    handler: () => onToken((_request, response) => void response.writeHead(500, { 'content-type': 'text/plain' }).end(`${PRIVATE_KEY} ${RAW_KEY}`)),
    fails: true,
  },
  {
    name: 'a gateway error page that quotes the secrets',
    handler: (args) => onApi((_request, response) => void response.writeHead(502, { 'content-type': 'text/html' }).end(`<html>${echoOf(args)} Bad gateway</html>`)),
    fails: true,
  },
  {
    name: 'a connection that is refused',
    overrides: async () => ({ port: await closedPort() }),
    fails: true,
  },
  { name: 'a Google that never answers', handler: () => onApi(() => undefined), overrides: async () => ({ timeoutMs: 150 }), fails: true },
  { name: 'a connection cut mid-request', handler: () => onApi((_request, response) => response.destroy()), fails: true },
];

function assertNothingLeaked(result: Result, scenario: Scenario): void {
  expect(result.thrown).toBeNull();
  const secrets = [...SECRETS, ...standIn.assertions(), ...(scenario.alsoMustNotAppear ?? [])];
  expect(leaksIn(exposedBy(result), secrets)).toEqual([]);
  // Wherever an access token travelled, it travelled in the header, and only to the API it was issued for.
  for (const request of standIn.requests) {
    const rest = [request.url, request.body, ...Object.entries(request.headers).filter(([name]) => name !== 'authorization').map(([, value]) => String(value))].join('\n');
    expect(leaksIn(rest, [ACCESS_TOKEN, READ_TOKEN, EDIT_TOKEN, RAW_KEY, ...PEM_LINES])).toEqual([]);
    if (isAds(request)) expect(request.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    if (isTagManager(request)) expect([`Bearer ${READ_TOKEN}`, `Bearer ${EDIT_TOKEN}`]).toContain(request.headers.authorization);
    if (isToken(request)) expect(request.headers.authorization).toBeUndefined();
    // The assertion goes in the token request's body and nowhere else.
    if (!isToken(request)) expect(leaksIn([request.url, request.body, JSON.stringify(request.headers)].join('\n'), standIn.assertions())).toEqual([]);
    else expect(request.url).toBe('/token');
  }
}

describe.each(SCENARIOS)('$name', (scenario) => {
  it.each(COMMANDS)('%s leaks nothing', async (...args) => {
    if (scenario.handler) standIn.setHandler(scenario.handler(args));
    const result = await run(args, await scenario.overrides?.());

    assertNothingLeaked(result, scenario);
    // Looked up by a name that no longer matches, the campaign is not found: a refusal, which leaks nothing either.
    const fails = scenario.fails || (scenario.echoesNames === true && args.some((arg) => BY_NAME.has(arg)));
    expect(result.code).toBe(fails ? 1 : 0);
    if (scenario.redactedMessage) expect(result.stderr).toContain('[REDACTED]');
    if (fails) expect(result.stderr).toMatch(/^error: [A-Z_]+:/);
    else expect(result.stdout).toContain('[REDACTED]');
  });
});

describe('an --apply of the Tag Manager CLI whose writes are the problem', () => {
  const APPLY = [TAG_MANAGER, 'change', '--file', CHANGE_FILE, '--apply', CHANGE_CODE];
  const onWrite = (handler: Handler): Handler => (request, response) => (isTagManager(request) && request.method !== 'GET' && !request.path.endsWith('/workspaces') ? handler(request, response) : standardGoogle(request, response));

  it.each<[string, () => Handler, boolean]>([
    ['made as they should be', () => standardGoogle, false],
    ['refused with every secret echoed', () => onWrite(refusing(echoOf(APPLY))), true],
    ['answered with something that is not JSON', () => onWrite((_request, response) => void response.writeHead(200).end(echoOf(APPLY))), true],
    ['cut', () => onWrite((_request, response) => response.destroy()), true],
    ['answered with every secret in the place of an id', () => onWrite((_request, response) => sendJson(response, 200, { triggerId: echoOf(APPLY), tagId: echoOf(APPLY) })), true],
  ])('%s: leaks nothing', async (name, handler, fails) => {
    standIn.setHandler(handler());
    const result = await run(APPLY);
    assertNothingLeaked(result, { name, fails });
    expect(result.code).toBe(fails ? 1 : 0);
    expect(standIn.requests.filter((request) => isTagManager(request) && request.method !== 'GET').length).toBeGreaterThan(1);
  });
});

describe('an error nobody threw on purpose', () => {
  it.each([
    ['the Ads CLI', (deps: { readText: (path: string) => string | null }) => execute(standIn, ['create-campaign', '--file', SPEC_FILE], deps), configText()],
    ['the Tag Manager CLI', (deps: { readText: (path: string) => string | null }) => executeTagManager(standIn, ['change', '--file', CHANGE_FILE], deps), tagManagerConfigText()],
  ])('%s reports it by its class alone', async (_name, start, config) => {
    const result = await start({
      readText: (path) => {
        if (path.endsWith('.config.json')) return config;
        if (path.endsWith('.env')) return envText();
        throw new RangeError(`cannot read ${path}: ${DB_SECRET}`);
      },
    });
    expect(result).toMatchObject({ code: 1, stdout: '', thrown: null, stderr: 'error: INTERNAL: an unexpected RangeError was raised; its message is withheld on purpose.' });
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

  it.each([
    ['a key cut short', `GOOGLE_ADS_SERVICE_ACCOUNT_KEY=${RAW_KEY.slice(0, 900)}\n`],
    ['the PEM in the key\'s place', `GOOGLE_ADS_SERVICE_ACCOUNT_KEY=${PEM_LINES.join('')}\n`],
  ])('%s, to the Tag Manager CLI: refused, nothing sent, nothing quoted', async (_name, env) => {
    const result = await executeTagManager(standIn, ['whoami'], { env });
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

  it.each([
    ['the key as the container', { container: RAW_KEY }],
    ['the key as the workspace', { workspace: RAW_KEY }],
    ['a line of the private key as the workspace', { workspace: PEM_LINES[2]! }],
    ['the key as the change folder', { changeDir: RAW_KEY }],
    ['the key as the env file', { envFile: RAW_KEY }],
    ['the key as the override variable', { envFileVariable: RAW_KEY }],
    ['the key as a field\'s name', { [RAW_KEY]: 1 }],
  ])('%s, to the Tag Manager CLI: refused, nothing sent, nothing quoted', async (_name, overrides) => {
    for (const args of [['whoami'], ['--help']]) {
      const result = await executeTagManager(standIn, args, { config: tagManagerConfigText(overrides) });
      expect(result.thrown).toBeNull();
      // The usage is printed all the same, without a word of the config.
      expect(result.code).toBe(args[0] === '--help' ? 0 : 1);
      if (args[0] !== '--help') expect(result.stderr).toMatch(/^error: CONFIG_INVALID:/);
      expect(leaksIn(exposedBy(result))).toEqual([]);
      expect(standIn.requests).toEqual([]);
    }
  });
});

describe('a change file that is itself the problem', () => {
  it.each([
    ['the key itself', RAW_KEY],
    ['the env file pasted in its place', envText()],
    ['the key as a field\'s name', changeText({ [RAW_KEY]: 1 })],
    ['the key as a trigger\'s event', changeText({ triggers: [{ name: 'x', customEvent: RAW_KEY }] })],
    ['the key as an event parameter', changeText({ changes: [{ tag: 'GA4 view_cart', addParameters: { a: RAW_KEY } }] })],
    ['the key as a tag\'s name', changeText({ changes: [{ tag: RAW_KEY, addTriggers: ['Form sent'] }] })],
    ['a line of the private key as a tag\'s name', changeText({ changes: [{ tag: PEM_LINES[3], addTriggers: ['Form sent'] }] })],
  ])('%s: no write is sent, nothing is quoted', async (_name, text) => {
    const result = await executeTagManager(standIn, ['change', '--file', CHANGE_FILE], { files: { [CHANGE_FILE]: text } });
    expect(result.thrown).toBeNull();
    expect(result.code).toBe(1);
    expect(leaksIn(exposedBy(result), [...SECRETS, ...standIn.assertions()])).toEqual([]);
    for (const request of standIn.requests.filter(isTagManager)) expect(request.method).toBe('GET');
  });
});
