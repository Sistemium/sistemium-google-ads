import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SCOPES } from './auth.js';
import { DRAFT_DESCRIPTION } from './tag-manager-client.js';
import { TAG_MANAGER_CONFIG_FILE } from './tag-manager-config.js';
import {
  ACCESS_TOKEN,
  CHANGE_FILE,
  CLIENT_EMAIL,
  CONTAINER_ID,
  CONTAINER_PATH,
  DRAFT_PATH,
  EDIT_TOKEN,
  ENV_PATH,
  RAW_KEY,
  READ_TOKEN,
  REPO_ROOT,
  WORKSPACE,
  accessOf,
  apiPath,
  assertionIsValid,
  changeText,
  envText,
  eventFilter,
  executeTagManager,
  isAds,
  isTagManager,
  isToken,
  itemsRow,
  sendJson,
  standardGoogle,
  startStandIn,
  tagManagerConfigText,
  tagManagerGoogle,
  type Handler,
  type StandIn,
  type TagManager,
  type TagManagerOptions,
} from './test-support.js';

let standIn: StandIn;
let google: TagManager;

beforeAll(async () => {
  standIn = await startStandIn();
});
afterAll(async () => {
  await standIn.close();
});
beforeEach(() => {
  standIn.requests.length = 0;
  use();
});

function use(options: TagManagerOptions = {}): void {
  google = tagManagerGoogle(options);
  standIn.setHandler(google.handler);
}

const run = (args: string[], overrides: Parameters<typeof executeTagManager>[2] = {}) => executeTagManager(standIn, args, overrides);
const CHANGE = ['change', '--file', CHANGE_FILE];
const withFile = (overrides: Record<string, unknown>) => ({ files: { [CHANGE_FILE]: changeText(overrides) } });
const codeIn = (text: string): string => /--apply ([0-9a-f]{12})$/m.exec(text)?.[1] ?? 'no code';
const writes = () => standIn.requests.filter((request) => isTagManager(request) && request.method !== 'GET');
/** The code a dry run prints, its requests forgotten. */
async function approved(overrides: Parameters<typeof executeTagManager>[2] = {}): Promise<string> {
  const dry = await run(CHANGE, overrides);
  expect(dry).toMatchObject({ code: 0, stderr: '' });
  standIn.requests.length = 0;
  return codeIn(dry.stdout);
}

describe('every command', () => {
  it.each([
    ['whoami'],
    ['tags'],
    ['tags', '--from', 'live'],
    ['triggers'],
    ['variables'],
    ['show', 'tag', 'A script'],
    ['change', '--file', CHANGE_FILE],
  ])('%s only reads, with a token that can only read, sent in the header alone', async (...args) => {
    const result = await run(args);
    expect(result).toMatchObject({ code: 0, stderr: '', thrown: null });
    const api = standIn.requests.filter(isTagManager);
    expect(api.length).toBeGreaterThan(0);
    for (const request of api) {
      expect(request.method).toBe('GET');
      expect(request.headers.authorization).toBe(`Bearer ${READ_TOKEN}`);
      expect(`${request.url}${request.body}`).not.toContain(READ_TOKEN);
      expect(request.headers['login-customer-id']).toBeUndefined();
    }
    expect(standIn.requests.filter(isAds)).toEqual([]);
    expect(standIn.requests.filter(isToken)).toHaveLength(1);
    expect(assertionIsValid(standIn.assertions()[0]!)).toBe(true);
    expect(accessOf(standIn.assertions()[0]!)).toBe('tagManagerRead');
  });

  it('follows no redirect, so no credential is carried elsewhere', async () => {
    standIn.setHandler((request, response) => (isTagManager(request) ? void response.writeHead(307, { location: `${standIn.baseUrl}/elsewhere` }).end() : standardGoogle(request, response)));
    const result = await run(['whoami']);
    expect(result.stderr).toBe('error: GOOGLE_REDIRECT: The Tag Manager API answered HTTP 307 with a redirect, which is not followed.');
    expect(standIn.requests.filter((request) => request.path === '/elsewhere')).toEqual([]);
  });

  it('reads the key alone from the env file: an account number is neither needed nor read', async () => {
    const result = await run(['whoami'], { env: `GOOGLE_ADS_SERVICE_ACCOUNT_KEY=${RAW_KEY}\nGOOGLE_ADS_CUSTOMER_ID=not-a-number\n` });
    expect(result).toMatchObject({ code: 0, stderr: '' });
    const missing = await run(['whoami'], { env: 'GOOGLE_ADS_CUSTOMER_ID=123-456-7890\n' });
    expect(missing.stderr).toContain('error: MISSING_CREDENTIALS: GOOGLE_ADS_SERVICE_ACCOUNT_KEY is not set');
    const none = await run(['whoami'], { env: null });
    expect(none.stderr).toContain('hint: The repo-root .env (or the one file TEST_ENV_FILE names) must define GOOGLE_ADS_SERVICE_ACCOUNT_KEY.');
  });

  it.each([
    [['publish']],
    [['constructor']],
    [['whoami', '--from', 'live']],
    [['tags', '--from', 'elsewhere']],
    [['tags', '--apply', '0123456789ab']],
    [['tags', '--file', CHANGE_FILE]],
    [['tags', 'extra']],
    [['show', 'tag']],
    [['show', 'constructor', 'x']],
    [['show', 'folder', 'x']],
    [['change']],
    [[...CHANGE, '--apply', 'yes']],
    [[...CHANGE, '--publish']],
    [[...CHANGE, '--from', 'live']],
    [['change', '--file', '../../etc/passwd']],
    [['change', '--file', '.env']],
    [['change', '--file', 'marketing/tag-manager/../x.json']],
    [['change', '--file', '/marketing/tag-manager/x.json']],
    [['change', '--file', 'marketing/tag-manager/deeper/x.json']],
    [['change', '--file', TAG_MANAGER_CONFIG_FILE]],
  ])('refuses %j as usage, sending nothing to Tag Manager', async (args) => {
    const result = await run(args);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^error: USAGE:/);
    expect(standIn.requests).toEqual([]);
  });

  it('prints the usage with the config\'s folder, and without a config all the same', async () => {
    const own = await run(['--help'], { config: tagManagerConfigText({ changeDir: 'tags' }) });
    expect(own.code).toBe(0);
    expect(own.stdout).toContain('  change --file tags/<name>.json');
    const none = await run(['--help'], { config: null });
    expect(none.stdout).toContain('  change --file <change folder>/<name>.json');
    expect((await run([])).code).toBe(2);
    expect(standIn.requests).toEqual([]);
  });

  it('reads the config, the env file and the change file, and nothing else', async () => {
    const read: string[] = [];
    await executeTagManager(standIn, CHANGE, {}, read);
    expect(read).toEqual([`${REPO_ROOT}/${TAG_MANAGER_CONFIG_FILE}`, ENV_PATH, `${REPO_ROOT}/${CHANGE_FILE}`]);
  });

  it('asks for the config\'s override variable, and then reads that one env file', async () => {
    const read: string[] = [];
    const asked: string[] = [];
    const envFileOverride = (name: string) => {
      asked.push(name);
      return '/elsewhere/keys';
    };
    const result = await executeTagManager(standIn, ['whoami'], { elsewhere: { '/elsewhere/keys': envText() }, envFileOverride }, read);
    expect(result.code).toBe(0);
    expect(asked).toEqual(['TEST_ENV_FILE']);
    expect(read).toEqual([`${REPO_ROOT}/${TAG_MANAGER_CONFIG_FILE}`, '/elsewhere/keys']);
  });
});

describe('the reports', () => {
  it('whoami names the service account, the container, the published version and our draft', async () => {
    expect((await run(['whoami'])).stdout.split('\n')).toEqual([
      `Service account  ${CLIENT_EMAIL}`,
      `Container        ${CONTAINER_ID}  example.com`,
      'Published        version 43',
      `Our draft        "${WORKSPACE}": none yet: --apply makes it`,
      'API              Tag Manager API v2; this CLI edits its own draft only, with --apply <code>, and cannot publish',
    ]);
    use({ draft: true });
    expect((await run(['whoami'])).stdout).toContain(`"${WORKSPACE}": there`);
    use({ workspaces: [{ name: WORKSPACE, path: `${CONTAINER_PATH}/workspaces/5`, description: 'Ours' }] });
    expect((await run(['whoami'])).stdout).toContain('a draft of that name is there that this CLI did not make');
  });

  it('tags names each tag\'s type, event and triggers, a built-in one by its id', async () => {
    const lines = (await run(['tags'])).stdout.split('\n');
    expect(lines[0]).toBe(`${CONTAINER_ID} · draft "Default Workspace"`);
    expect(lines[1]).toMatch(/^id\s+type\s+paused\s+event\s+fires on\s+name$/);
    expect(lines[2]).toMatch(/^73\s+gaawe\s+view_cart\s+view_cart\s+GA4 view_cart$/);
    expect(lines[3]).toMatch(/^49\s+gaawe\s+generate_lead\s+Form sent \+ built-in 2147479553\s+GA4 generate_lead$/);
    expect(lines[4]).toMatch(/^23\s+ua\s+paused\s+Form sent\s+UA pageview$/);
  });

  it('triggers and variables name what each waits for or reads', async () => {
    const triggers = (await run(['triggers', '--from', 'live'])).stdout;
    expect(triggers).toContain(`${CONTAINER_ID} · published version 43`);
    expect(triggers).toMatch(/^48\s+customEvent\s+form_sent\s+Form sent$/m);
    const variables = (await run(['variables'])).stdout;
    expect(variables).toMatch(/^20\s+v\s+form_id\s+DLV - form_id$/m);
    expect(variables).toMatch(/^21\s+jsm\s+A function$/m);
  });

  it('show prints one of them whole, and --from ours reads our draft', async () => {
    use({ draft: true, edit: (held) => void Object.assign(held.variables[0]!, { notes: 'ours' }) });
    const shown = await run(['show', 'variable', 'DLV - form_id', '--from', 'ours']);
    expect(JSON.parse(shown.stdout.split('\n').slice(1).join('\n'))).toMatchObject({ name: 'DLV - form_id', notes: 'ours', path: `${DRAFT_PATH}/variables/20` });
    expect((await run(['show', 'tag', 'No such'])).stderr).toContain('error: NOT_FOUND: There is no tag of that name.');
    use();
    expect((await run(['tags', '--from', 'ours'])).stderr).toContain(`error: NO_DRAFT: The container has no draft named "${WORKSPACE}".`);
  });

  it('flattens control characters in what people wrote, and prints ? for what is not of its shape', async () => {
    Object.assign(google.live.tags[0]!, { name: 'a\u001b[2Jb\nc', tagId: '7; DROP', type: 'x y' });
    google.live.variables[0]!.notes = 'one\u009b2J';
    const tags = (await run(['tags', '--from', 'live'])).stdout;
    expect(tags).toMatch(/^\?\s+\?\s+view_cart\s+view_cart\s+a \[2Jb c$/m);
    const shown = (await run(['show', 'variable', 'DLV - form_id', '--from', 'live'])).stdout;
    expect(shown).toContain('"notes": "one 2J"');
  });

  it('reads a list over its pages, and not one that goes on and on', async () => {
    use({ draft: true });
    // Our draft is on the second page of the workspaces.
    expect((await run(['tags', '--from', 'ours'])).code).toBe(0);
    expect(standIn.requests.filter((request) => request.url.endsWith('/workspaces?pageToken=page-2'))).toHaveLength(1);
    const endless: Handler = (request, response) => (request.path.endsWith('/workspaces') ? sendJson(response, 200, { workspace: [], nextPageToken: 'more' }) : google.handler(request, response));
    standIn.setHandler(endless);
    expect((await run(['tags'])).stderr).toContain('error: TAG_MANAGER_UNEXPECTED: Tag Manager answered a list of more than 5 pages.');
  });

  it.each<[string, number, Record<string, unknown>, string]>([
    ['the API that is not enabled', 403, { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] }, 'The Tag Manager API is not enabled'],
    ['a container it may not reach', 403, { errors: [{ reason: 'insufficientPermissions' }] }, 'a change needs Edit'],
    ['a quota used up', 429, { status: 'RESOURCE_EXHAUSTED' }, '25 requests in 100 seconds'],
    ['a quota used up, as a 403', 403, { errors: [{ reason: 'rateLimitExceeded' }] }, '25 requests in 100 seconds'],
    ['a token', 401, {}, 'Google refused the access token'],
  ])('says what Tag Manager refused: %s', async (_name, status, error, hint) => {
    standIn.setHandler((request, response) => (isTagManager(request) ? sendJson(response, status, { error: { code: status, message: 'No.', ...error } }) : standardGoogle(request, response)));
    const result = await run(['whoami']);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(new RegExp(`^error: TAG_MANAGER_REFUSED: Tag Manager refused the request \\(HTTP ${status}[^)]*\\): No\\.`));
    expect(result.stderr).toContain(hint);
  });

  it('puts a refusal of Tag Manager\'s on one line of at most 300 characters, with reasons of their shape alone', async () => {
    const error = { code: 400, message: `bad\u001b[2J\n${'x'.repeat(1000)}`, status: 'INVALID_ARGUMENT', errors: [{ reason: 'a reason\u001b[2J' }], details: [{ reason: 'badRequest' }, { reason: 'badRequest' }, { reason: 7 }] };
    standIn.setHandler((request, response) => (isTagManager(request) ? sendJson(response, 400, { error }) : standardGoogle(request, response)));
    const result = await run(['whoami']);
    expect(result.stderr).toBe(`error: TAG_MANAGER_REFUSED: Tag Manager refused the request (HTTP 400, INVALID_ARGUMENT, badRequest): bad [2J ${'x'.repeat(292)}`);
  });

  it.each<[string, Record<string, unknown>]>([
    ['another container', { path: CONTAINER_PATH, publicId: 'GTM-OTHER99' }],
    ['a path that is not a container\'s', { path: `${CONTAINER_PATH}/workspaces/1`, publicId: CONTAINER_ID }],
    ['a path that climbs', { path: 'accounts/1/containers/../2', publicId: CONTAINER_ID }],
  ])('stops when the lookup answers %s', async (_name, answer) => {
    standIn.setHandler((request, response) => (request.path.endsWith('containers:lookup') ? sendJson(response, 200, answer) : google.handler(request, response)));
    const result = await run(['whoami']);
    expect(result.stderr).toContain(`error: TAG_MANAGER_UNEXPECTED: Tag Manager answered a container other than ${CONTAINER_ID}.`);
    expect(standIn.requests.filter(isTagManager)).toHaveLength(1);
  });
});

describe('a dry run', () => {
  it('says what would change and from what, and sends nothing', async () => {
    const result = await run(CHANGE);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    const lines = result.stdout.split('\n');
    expect(lines.slice(0, -1)).toEqual([
      `Container        ${CONTAINER_ID}`,
      `Worked out from  published version 43; a new draft "${WORKSPACE}" will start from it`,
      '- New variable "DLV - plan": reads "lead.plan" from the dataLayer',
      '- New trigger "CE generate_lead": fires on the event "generate_lead"',
      '- New trigger "CE add_to_cart": fires on the event "add_to_cart"',
      '- New GA4 tag "GA4 add_to_cart": sends the event "add_to_cart", a copy of "GA4 view_cart", on "CE add_to_cart"',
      '- Tag "GA4 generate_lead": fires also on "CE generate_lead"; sends also form_id = {{DLV - form_id}}',
      '- Delete the Universal Analytics tag "UA pageview"',
      'Operations       6',
    ]);
    expect(lines.at(-1)).toMatch(/^DRY RUN: nothing was changed in Tag Manager\. .* --apply [0-9a-f]{12}$/);
    expect(writes()).toEqual([]);
  });

  it('stays within Tag Manager\'s quota: 25 requests for it and its --apply together, at 10 operations', async () => {
    const triggers = Array.from({ length: 10 }, (_, n) => ({ name: `CE ${n}`, customEvent: `event_${n}` }));
    const file = withFile({ variables: [], triggers, copies: [], changes: [], deleteUniversalAnalytics: [] });
    const dry = await run(CHANGE, file);
    const applied = await run([...CHANGE, '--apply', codeIn(dry.stdout)], file);
    expect(applied.stdout).toContain('DONE: all 10');
    expect(standIn.requests.filter(isTagManager).length).toBeLessThanOrEqual(25);
    use();
    const eleven = await run(CHANGE, withFile({ triggers: [...triggers, { name: 'CE x', customEvent: 'x' }], variables: [], copies: [], changes: [], deleteUniversalAnalytics: [] }));
    expect(eleven.stderr).toContain('error: CHANGE_REFUSED: The change is 11 operations, and one run makes at most 10. Split the file.');
  });

  it('is refused while a version newer than the published one waits: a new draft would start from it', async () => {
    use({ newest: '44' });
    const result = await run(CHANGE);
    expect(result.stderr).toContain('error: UNPUBLISHED_VERSION: The newest version (44) is not the published one (43)');
  });

  it('is refused when a person\'s draft has our draft\'s name', async () => {
    use({ workspaces: [{ name: WORKSPACE, path: `${CONTAINER_PATH}/workspaces/5`, description: 'Pavasario pakeitimai' }] });
    const dry = await run(CHANGE);
    expect(dry.stderr).toContain('error: DRAFT_TAKEN: The draft the config names was not made by this CLI');
    const apply = await run([...CHANGE, '--apply', '0123456789ab']);
    expect(apply.stderr).toContain('error: DRAFT_TAKEN');
    expect(writes()).toEqual([]);
  });

  it('is refused when the container has two drafts of our draft\'s name: it could be either', async () => {
    use({ draft: true, workspaces: [{ name: WORKSPACE, path: `${CONTAINER_PATH}/workspaces/5`, description: DRAFT_DESCRIPTION }] });
    expect((await run(CHANGE)).stderr).toContain('error: TAG_MANAGER_UNEXPECTED: The container has more than one draft of that name.');
  });

  it('is refused when the tag to change was read without a fingerprint: the write could not be guarded', async () => {
    standIn.setHandler((request, response) => {
      if (!request.path.endsWith('versions:live')) return google.handler(request, response);
      const tags = google.live.tags.map((tag) => ({ ...tag, path: `${CONTAINER_PATH}/versions/43/tags/${String(tag.tagId)}` }));
      return sendJson(response, 200, { containerVersionId: '43', tag: tags, trigger: google.live.triggers, variable: google.live.variables });
    });
    expect((await run(CHANGE)).stderr).toContain('error: CHANGE_REFUSED: A change of a tag does not carry the fingerprint the tag was read with.');
  });

  it('is refused when a tag comes without its name or type: the plan would miss it', async () => {
    google.live.tags.push({ name: 'No type' } as never);
    expect((await run(CHANGE)).stderr).toContain('error: TAG_MANAGER_UNEXPECTED: Tag Manager answered a tag, trigger or variable without a name or a type.');
  });
});

describe('--apply', () => {
  it('makes exactly the change of its code, in a new draft of its own, and a second run finds nothing to do', async () => {
    const result = await run([...CHANGE, '--apply', await approved()]);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain(`DONE: all 6 are in the draft "${WORKSPACE}". Nothing is published: the owner reviews and publishes it in Tag Manager.`);
    expect(writes().map((request) => [request.method, apiPath(request)])).toEqual([
      ['POST', `${CONTAINER_PATH}/workspaces`],
      ['POST', `${DRAFT_PATH}/variables`],
      ['POST', `${DRAFT_PATH}/triggers`],
      ['POST', `${DRAFT_PATH}/triggers`],
      ['POST', `${DRAFT_PATH}/tags`],
      ['PUT', `${DRAFT_PATH}/tags/49?fingerprint=949`],
      ['DELETE', `${DRAFT_PATH}/tags/23`],
    ]);
    const [draft, variable, trigger, , tag, changed] = writes().map((request) => (request.body === '' ? null : (JSON.parse(request.body) as Record<string, unknown>)));
    expect(draft).toEqual({ name: WORKSPACE, description: DRAFT_DESCRIPTION });
    expect(variable).toEqual({
      name: 'DLV - plan',
      type: 'v',
      parameter: [
        { type: 'integer', key: 'dataLayerVersion', value: '2' },
        { type: 'boolean', key: 'setDefaultValue', value: 'false' },
        { type: 'template', key: 'name', value: 'lead.plan' },
      ],
    });
    expect(trigger).toEqual({ name: 'CE generate_lead', type: 'customEvent', customEventFilter: eventFilter('generate_lead') });
    // The copy's event and triggers are its own; the settings and the conditions it does not fire under are the copied tag's.
    expect(tag).toEqual({
      name: 'GA4 add_to_cart',
      type: 'gaawe',
      parameter: [
        { type: 'template', key: 'eventName', value: 'add_to_cart' },
        { type: 'template', key: 'measurementIdOverride', value: 'G-TEST' },
        { type: 'list', key: 'eventSettingsTable', list: [itemsRow] },
      ],
      tagFiringOption: 'oncePerEvent',
      monitoringMetadata: { type: 'map' },
      blockingTriggerId: ['71'],
      firingTriggerId: ['103'],
    });
    // The changed tag is the tag as it was, its present triggers first.
    expect(changed).toMatchObject({ name: 'GA4 generate_lead', notes: 'kept', path: `${DRAFT_PATH}/tags/49`, firingTriggerId: ['48', '2147479553', '102'] });
    expect((changed!.parameter as unknown[]).slice(0, 2)).toEqual([
      { type: 'template', key: 'eventName', value: 'generate_lead' },
      { type: 'template', key: 'measurementIdOverride', value: 'G-TEST' },
    ]);
    expect((changed!.parameter as unknown[])[2]).toEqual({
      type: 'list',
      key: 'eventSettingsTable',
      list: [{ type: 'map', map: [{ type: 'template', key: 'parameter', value: 'form_id' }, { type: 'template', key: 'parameterValue', value: '{{DLV - form_id}}' }] }],
    });

    standIn.requests.length = 0;
    const again = await run(CHANGE);
    expect(again.stdout).toContain('Nothing to change: all the file asks for is there already.');
    expect(again.stdout).toContain(`our draft "${WORKSPACE}", which is there already`);
    expect((await run([...CHANGE, '--apply', '0123456789ab'])).stdout).toContain('Nothing to change');
    expect(writes()).toEqual([]);
    // The published version is as it was.
    expect(google.live.tags.map((item) => item.name)).toContain('UA pageview');
  });

  it('asks for the right to edit a draft, and for no other', async () => {
    const code = await approved();
    await run([...CHANGE, '--apply', code]);
    expect(standIn.assertions().map(accessOf)).toEqual(['tagManagerEdit']);
    expect(SCOPES.tagManagerEdit).toBe('https://www.googleapis.com/auth/tagmanager.readonly https://www.googleapis.com/auth/tagmanager.edit.containers');
    for (const request of standIn.requests.filter(isTagManager)) {
      expect(request.headers.authorization).toBe(`Bearer ${EDIT_TOKEN}`);
      expect(`${request.url}${request.body}`).not.toContain(EDIT_TOKEN);
      expect(request.headers.authorization).not.toContain(ACCESS_TOKEN);
    }
  });

  it('uses the draft that is there, and makes no other', async () => {
    use({ draft: true });
    const result = await run([...CHANGE, '--apply', await approved()]);
    expect(result.stdout).toContain('DONE: all 6');
    expect(writes().map(apiPath)).not.toContain(`${CONTAINER_PATH}/workspaces`);
  });

  it('refuses another change\'s code before anything is sent, a draft included', async () => {
    const result = await run([...CHANGE, '--apply', '0123456789ab']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('error: CHANGE_DIFFERS: --apply 0123456789ab is not this change\'s code');
    expect(writes()).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, Parameters<typeof executeTagManager>[2]]>([
    ['the file was edited', {}, withFile({ triggers: [{ name: 'CE generate_lead', customEvent: 'generate_lead' }, { name: 'CE add_to_cart', customEvent: 'add_to_basket' }] })],
    ['the tag it changes was edited', { notes: 'edited' }, {}],
    ['the config names another draft', {}, { config: tagManagerConfigText({ workspace: 'Other drafts' }) }],
  ])('refuses the code when %s since the dry run', async (_name, edit, overrides) => {
    const code = await approved();
    Object.assign(google.live.tags[1]!, edit);
    const result = await run([...CHANGE, '--apply', code], overrides);
    expect(result.stderr).toContain('error: CHANGE_DIFFERS');
    expect(writes()).toEqual([]);
  });

  it('puts nothing into a new draft that does not hold what the published version does', async () => {
    use({ edit: (held) => void Object.assign(held.tags[1]!, { firingTriggerId: ['48'] }) });
    const code = await approved();
    const result = await run([...CHANGE, '--apply', code]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`error: CHANGE_DIFFERS: The new draft "${WORKSPACE}" was made and does not hold what the published version does`);
    expect(writes().map(apiPath)).toEqual([`${CONTAINER_PATH}/workspaces`]);
    // The next dry run is worked out from that draft, and its own code makes the change.
    const second = await approved();
    expect(second).not.toBe(code);
    expect((await run([...CHANGE, '--apply', second])).stdout).toContain('DONE: all 6');
  });

  it('is refused by Tag Manager, and stops, when somebody edits the tag after it was read', async () => {
    use({ draft: true });
    const code = await approved();
    standIn.setHandler((request, response) => {
      if (request.method === 'PUT') Object.assign(google.draft()!.tags.find((tag) => tag.tagId === '49')!, { fingerprint: '777' });
      return google.handler(request, response);
    });
    const result = await run([...CHANGE, '--apply', code]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`STOPPED after 4 of 6. What is done stays in the draft "${WORKSPACE}", and the one that failed may be in it too. The next dry run gives the rest.`);
    expect(result.stderr).toContain('error: TAG_MANAGER_REFUSED: Tag Manager refused the request (HTTP 412, conditionNotMet)');
    expect(result.stderr).toContain('hint: Somebody edited it since it was read.');
    expect(writes().some((request) => request.method === 'DELETE')).toBe(false);
  });

  it('says what is done when it stops half-way, and the next dry run gives the rest', async () => {
    const code = await approved();
    standIn.setHandler((request, response) =>
      request.method === 'POST' && request.path.endsWith('/tags') ? sendJson(response, 500, { error: { message: 'Backend error.' } }) : google.handler(request, response),
    );
    const stopped = await run([...CHANGE, '--apply', code]);
    expect(stopped.code).toBe(1);
    expect(stopped.stdout).toContain('done: New trigger "CE add_to_cart"');
    expect(stopped.stdout).toContain('STOPPED after 3 of 6.');
    expect(stopped.stdout).not.toContain('DONE');
    standIn.setHandler(google.handler);
    const rest = await run(CHANGE);
    expect(rest.stdout).not.toContain('New trigger');
    expect(rest.stdout).toContain('- New GA4 tag "GA4 add_to_cart"');
    expect(rest.stdout).toContain('Operations       3');
    expect((await run([...CHANGE, '--apply', codeIn(rest.stdout)])).stdout).toContain('DONE: all 3');
  });

  it('reports an empty answer to anything but a deletion as a bad body', async () => {
    const code = await approved();
    standIn.setHandler((request, response) => (request.method === 'POST' && isTagManager(request) ? void response.writeHead(200).end() : google.handler(request, response)));
    expect((await run([...CHANGE, '--apply', code])).stderr).toBe('error: GOOGLE_BAD_BODY: The Tag Manager API answered HTTP 200 with a body that is not JSON.');
  });

  it.each([
    ['elsewhere', 'accounts/6001/containers/7002/workspaces/9'],
    ['nowhere', 'workspaces'],
    ['deeper', `${CONTAINER_PATH}/workspaces/9/tags/1`],
  ])('writes nothing when Tag Manager says the new draft is %s', async (_name, path) => {
    const code = await approved();
    standIn.setHandler((request, response) => (request.method === 'POST' && request.path.endsWith('/workspaces') ? sendJson(response, 200, { path }) : google.handler(request, response)));
    const result = await run([...CHANGE, '--apply', code]);
    expect(result.stderr).toContain('error: TAG_MANAGER_UNEXPECTED: Tag Manager named a draft in an unexpected form.');
    expect(writes()).toHaveLength(1);
  });
});
