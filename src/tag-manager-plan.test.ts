import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { TokenSource } from './auth.js';
import { GoogleAdsCliError } from './errors.js';
import { createRedactor } from './redact.js';
import { checkWrite, parameterRow, triggerBody, variableBody, type Draft, type Entity, type Write } from './tag-manager-check.js';
import { TagManagerClient } from './tag-manager-client.js';
import { parseTagManagerConfig, type TagManagerConfig } from './tag-manager-config.js';
import { changeCode, draftOf, planOf, rehearse, writeOf, type State } from './tag-manager-plan.js';
import { parseChangeSpec } from './tag-manager-spec.js';
import { CONTAINER_PATH, DRAFT_PATH, changeText, containerContents, eventFilter, itemsRow, tagManagerConfigText } from './test-support.js';

/**
 * What a Tag Manager change may ask for, how it is worked out, and the last
 * check that no write gets past, whatever built it.
 */

const CONFIG: TagManagerConfig = parseTagManagerConfig(tagManagerConfigText());
const spec = (overrides: Record<string, unknown> = {}) => parseChangeSpec(changeText(overrides));
const NOTHING = { variables: [], triggers: [], copies: [], changes: [], deleteUniversalAnalytics: [] };
const alone = (overrides: Record<string, unknown>) => spec({ ...NOTHING, ...overrides });

/** The test container as our draft holds it. */
function state(): State & { tags: Entity[]; triggers: Entity[]; variables: Entity[] } {
  const contents = containerContents();
  contents.tags = contents.tags.map((tag) => ({ ...tag, path: `${DRAFT_PATH}/tags/${String(tag.tagId)}`, fingerprint: `9${String(tag.tagId)}`, workspaceId: '9' }));
  return contents;
}

function refusal(run: () => unknown): GoogleAdsCliError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GoogleAdsCliError);
    return error as GoogleAdsCliError;
  }
  throw new Error('nothing was refused');
}

describe('parseTagManagerConfig', () => {
  it('reads the config of a repository', () => {
    expect(CONFIG).toEqual({ container: 'GTM-TEST123', workspace: 'CLI drafts', changeDir: 'marketing/tag-manager', envFile: '.env', envFileVariable: 'TEST_ENV_FILE' });
    expect(parseTagManagerConfig(tagManagerConfigText({ note: undefined, workspace: 'Juodraščiai', envFile: '.env.local' }))).toMatchObject({ workspace: 'Juodraščiai', envFile: '.env.local' });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['an unknown field, by its name', { baseUrl: 'http://127.0.0.1:1' }, '"baseUrl" is not one of its fields'],
    ['a scope', { scope: 'https://www.googleapis.com/auth/tagmanager.publish' }, '"scope" is not one of its fields'],
    ['no container', { container: undefined }, 'container is missing.'],
    ['a container that is another id', { container: 'G-ABCDEF1' }, 'container must be a container\'s id'],
    ['a container with a query', { container: 'GTM-ABC1&x=1' }, 'container must be a container\'s id'],
    ['a container in lower case', { container: 'gtm-abc1234' }, 'container must be a container\'s id'],
    ['no workspace', { workspace: undefined }, 'workspace is missing.'],
    ['the Default Workspace', { workspace: 'Default Workspace' }, 'workspace must not be the Default Workspace'],
    ['the Default Workspace in other letters', { workspace: 'DEFAULT  workspace' }, 'workspace must not be the Default Workspace'],
    ['a workspace with a slash', { workspace: 'a/b' }, 'workspace must be the name'],
    ['a workspace with a space at its end', { workspace: 'drafts ' }, 'workspace must be the name'],
    ['a workspace that is too long', { workspace: 'x'.repeat(51) }, 'workspace must be the name'],
    ['a change folder that climbs out', { changeDir: '../marketing' }, 'changeDir must be a folder inside the repository'],
    ['an env file that is another file', { envFile: 'package.json' }, 'envFile must be the name of an env file'],
    ['an override variable that is a credential', { envFileVariable: 'GOOGLE_ADS_SERVICE_ACCOUNT_KEY' }, 'envFileVariable must be a variable name'],
    ['a note that is not a text', { note: 1 }, 'note must be a text.'],
  ])('refuses %s', (_name, overrides, message) => {
    const error = refusal(() => parseTagManagerConfig(tagManagerConfigText(overrides)));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toContain(`tag-manager.config.json: ${message}`);
  });
});

describe('parseChangeSpec', () => {
  it.each<[string, Record<string, unknown>]>([
    ['an unknown field', { html: '<script>' }],
    ['no note', { note: undefined }],
    ['an empty note', { note: ' ' }],
    ['a trigger with another condition', { triggers: [{ name: 'x', customEvent: 'x', filter: [] }] }],
    ['a trigger on no event', { triggers: [{ name: 'x' }] }],
    ['a trigger on an expression', { triggers: [{ name: 'x', customEvent: '.*' }] }],
    ['a trigger on a variable', { triggers: [{ name: 'x', customEvent: '{{x}}' }] }],
    ['a new name with a tag in it', { triggers: [{ name: '<b>', customEvent: 'x' }] }],
    ['a new name with a brace', { variables: [{ name: '{{x}}', dataLayer: 'x' }] }],
    ['a new name on two lines', { variables: [{ name: 'a\nb', dataLayer: 'x' }] }],
    ['a new name with a space at its end', { variables: [{ name: 'a ', dataLayer: 'x' }] }],
    ['a variable of another type', { variables: [{ name: 'x', dataLayer: 'x', type: 'jsm' }] }],
    ['a variable that is an expression', { variables: [{ name: 'x', dataLayer: 'window["x"]' }] }],
    ['a copy without triggers', { copies: [{ name: 'x', copyOf: 'y', event: 'z', triggers: [] }] }],
    ['a copy with another setting', { copies: [{ name: 'x', copyOf: 'y', event: 'z', triggers: ['t'], parameter: [] }] }],
    ['a copy of another event name', { copies: [{ name: 'x', copyOf: 'y', event: 'a b', triggers: ['t'] }] }],
    ['a change that takes triggers off', { changes: [{ tag: 'x', removeTriggers: ['t'] }] }],
    ['a change that adds nothing', { changes: [{ tag: 'x' }] }],
    ['a parameter that is a function', { changes: [{ tag: 'x', addParameters: { form_id: 'function(){}' } }] }],
    ['a parameter that is an address', { changes: [{ tag: 'x', addParameters: { form_id: 'https://evil.example' } }] }],
    ['a parameter with a script in a variable\'s place', { changes: [{ tag: 'x', addParameters: { form_id: '{{<script>}}' } }] }],
    ['a parameter that is more than one variable', { changes: [{ tag: 'x', addParameters: { form_id: '{{a}}{{b}}' } }] }],
    ['a parameter of another name', { changes: [{ tag: 'x', addParameters: { 'form id': 'x' } }] }],
    ['a parameter that is not a text', { changes: [{ tag: 'x', addParameters: { form_id: 1 } }] }],
    ['a list that is not one', { triggers: {} }],
    ['an entry that is not an object', { triggers: ['x'] }],
    ['one trigger twice', { triggers: [{ name: 'x', customEvent: 'a' }, { name: 'x', customEvent: 'b' }] }],
    ['one variable twice', { variables: [{ name: 'x', dataLayer: 'a' }, { name: 'x', dataLayer: 'b' }] }],
    ['one tag changed twice', { changes: [{ tag: 'x', addTriggers: ['a'] }, { tag: 'x', addTriggers: ['b'] }] }],
    ['one tag changed and deleted', { changes: [{ tag: 'x', addTriggers: ['a'] }], deleteUniversalAnalytics: ['x'] }],
    ['one tag copied and changed', { copies: [{ name: 'n', copyOf: 'x', event: 'e', triggers: ['a'] }], changes: [{ tag: 'x', addTriggers: ['a'] }] }],
    ['one trigger twice on a tag', { changes: [{ tag: 'x', addTriggers: ['a', 'a'] }] }],
    ['nothing', {}],
  ])('refuses %s', (_name, overrides) => {
    expect(refusal(() => alone(overrides)).code).toBe('SPEC_INVALID');
  });

  it('refuses what is not one JSON object of a file\'s size', () => {
    for (const text of ['{', '[]', 'KEY=value', JSON.stringify({ note: 'x'.repeat(2000) })]) expect(refusal(() => parseChangeSpec(text)).code).toBe('SPEC_INVALID');
    expect(refusal(() => parseChangeSpec(changeText() + ' '.repeat(100_000))).message).toBe('The file is too long.');
  });

  it('refuses a file that asks for what it may and for something else besides', () => {
    expect(refusal(() => spec({ html: '<script>' })).message).toContain('The file has a field that is not one of');
    expect(() => spec({})).not.toThrow();
  });

  it('quotes no value it refuses', () => {
    const value = 'Opaque+Value/Pasted=Into.The.File_0123456789 {}';
    for (const overrides of [{ [value]: 1 }, { triggers: [{ name: value, customEvent: 'x' }] }, { triggers: [{ [value]: 'x' }] }, { changes: [{ tag: 'x', addParameters: { [value]: 'x' } }] }, { changes: [{ tag: 'x', addParameters: { a: value } }] }]) {
      const error = refusal(() => alone(overrides));
      expect(`${error.message} ${String(error.hint)}`).not.toContain(value.slice(0, 8));
    }
  });
});

describe('the plan', () => {
  const refused = (overrides: Record<string, unknown>, message: string, edit: (state: ReturnType<typeof containerContents>) => void = () => undefined) => {
    const contents = state();
    edit(contents);
    const error = refusal(() => planOf(alone(overrides), contents));
    expect(error.code).toBe('CHANGE_REFUSED');
    expect(error.message).toContain(message);
  };

  it('copies, changes and deletes no tag of another kind', () => {
    refused({ copies: [{ name: 'New', copyOf: 'A script', event: 'x', triggers: ['Form sent'] }] }, 'is not a GA4 event tag, so it is not copied');
    refused({ changes: [{ tag: 'A script', addTriggers: ['view_cart'] }] }, 'is not a GA4 event tag, so it is not changed');
    refused({ deleteUniversalAnalytics: ['A script'] }, 'is not a Universal Analytics tag, so it is not deleted');
    refused({ deleteUniversalAnalytics: ['GA4 view_cart'] }, 'is not a Universal Analytics tag, so it is not deleted');
  });

  it('needs the tags and triggers it names to be there, once', () => {
    refused({ changes: [{ tag: 'GA4 view_cart', addTriggers: ['No such'] }] }, 'There is no trigger named "No such".');
    refused({ changes: [{ tag: 'No such', addTriggers: ['Form sent'] }] }, 'There is no tag named "No such".');
    refused({ changes: [{ tag: 'GA4 view_cart', addTriggers: ['Form sent'] }] }, 'There is more than one trigger named "Form sent".', (held) => void held.triggers.push({ ...held.triggers[2]!, triggerId: '99' }));
  });

  it('refuses a name something else has', () => {
    const trigger = { triggers: [{ name: 'CE x', customEvent: 'x' }] };
    refused(trigger, 'The trigger "CE x" exists and is set up differently.', (held) => void held.triggers.push({ name: 'CE x', type: 'customEvent', triggerId: '90', customEventFilter: eventFilter('other') }));
    refused(trigger, 'set up differently', (held) => void held.triggers.push({ name: 'CE x', type: 'customEvent', triggerId: '90', customEventFilter: eventFilter('x'), filter: [{ type: 'equals' }] }));
    refused(trigger, 'set up differently', (held) => void held.triggers.push({ name: 'CE x', type: 'pageview', triggerId: '90', customEventFilter: eventFilter('x') }));
    refused({ variables: [{ name: 'A function', dataLayer: 'x' }] }, 'The variable "A function" exists and reads something else.');
    refused({ variables: [{ name: 'DLV - form_id', dataLayer: 'x' }] }, 'exists and reads something else');
    const copy = { copies: [{ name: 'GA4 generate_lead', copyOf: 'GA4 view_cart', event: 'generate_lead', triggers: ['Form sent'] }] };
    refused(copy, 'The tag "GA4 generate_lead" exists and is set up differently.');
    // A copy that is there is the one asked for only with the conditions it does not fire under.
    const made = { copies: [{ name: 'GA4 copy', copyOf: 'GA4 view_cart', event: 'view_cart', triggers: ['Form sent'] }] };
    const there = (overrides: Record<string, unknown>) => (held: ReturnType<typeof containerContents>) => void held.tags.push({ ...held.tags[0]!, name: 'GA4 copy', tagId: '80', firingTriggerId: ['48'], ...overrides });
    const contents = state();
    there({})(contents);
    expect(planOf(alone(made), contents).operations).toEqual([]);
    refused(made, 'set up differently', there({ blockingTriggerId: [] }));
    refused(made, 'set up differently', there({ firingTriggerId: ['48', '70'] }));
    refused(made, 'set up differently', there({ type: 'html' }));
  });

  it('copies no tag whose copy would do something else', () => {
    const copy = { copies: [{ name: 'New', copyOf: 'GA4 view_cart', event: 'x', triggers: ['Form sent'] }] };
    refused(copy, 'is paused', (held) => void Object.assign(held.tags[0]!, { paused: true }));
    refused(copy, 'runs with other tags or on a calendar (setupTag)', (held) => void Object.assign(held.tags[0]!, { setupTag: [{ tagName: 'A script' }] }));
    refused(copy, '(teardownTag)', (held) => void Object.assign(held.tags[0]!, { teardownTag: [{ tagName: 'A script' }] }));
    refused(copy, '(scheduleEndMs)', (held) => void Object.assign(held.tags[0]!, { scheduleEndMs: '1' }));
    refused(copy, 'names no event', (held) => void Object.assign(held.tags[0]!, { parameter: [] }));
  });

  it('adds an event parameter, and never changes one the tag sends', () => {
    const change = (addParameters: Record<string, string>) => ({ changes: [{ tag: 'GA4 view_cart', addParameters }] });
    refused(change({ items: '{{other}}' }), 'The tag "GA4 view_cart" sends items already, as something else.');
    refused({ changes: [{ tag: 'GA4 generate_lead', addParameters: { a: 'b' } }] }, 'in Tag Manager\'s old form', (held) => void (held.tags[1]!.parameter as unknown[]).push({ type: 'list', key: 'eventParameters', list: [] }));
    expect(planOf(alone(change({ items: '{{items}}' })), state()).operations).toEqual([]);
    const { operations, lines } = planOf(alone(change({ items: '{{items}}', plan: 'basic' })), state());
    expect(lines).toEqual(['Tag "GA4 view_cart": sends also plan = basic']);
    expect(operations[0]).toMatchObject({ kind: 'updateTag', triggers: [], parameter: [{ key: 'eventName' }, { key: 'measurementIdOverride' }, { key: 'eventSettingsTable', list: [itemsRow, parameterRow('plan', 'basic')] }] });
  });

  it('leaves out what is there already', () => {
    expect(planOf(alone({ changes: [{ tag: 'GA4 generate_lead', addTriggers: ['Form sent'] }] }), state()).operations).toEqual([]);
    expect(planOf(alone({ variables: [{ name: 'DLV - form_id', dataLayer: 'form_id' }] }), state()).operations).toEqual([]);
    expect(planOf(alone({ deleteUniversalAnalytics: ['Gone already'] }), state()).operations).toEqual([]);
  });
});

describe('the code', () => {
  const code = (contents: State, target = CONFIG, file = spec()) => changeCode(target, planOf(file, contents).operations);

  it('does not depend on where an entity is kept, or on the order of its fields', () => {
    const moved = state();
    moved.tags = moved.tags.map((tag) => ({ ...Object.fromEntries(Object.entries(tag).reverse()), path: 'elsewhere', fingerprint: '1', workspaceId: '3', accountId: '5', containerId: '6', tagManagerUrl: 'https://x' }) as unknown as Entity);
    expect(code(moved)).toBe(code(state()));
    const reordered = state();
    reordered.tags[1] = { ...reordered.tags[1]!, parameter: [...(reordered.tags[1]!.parameter as unknown[])].reverse() };
    expect(code(reordered)).toBe(code(state()));
  });

  it('depends on the file, the container, the draft and everything in the tags it touches', () => {
    const others = [
      code(state(), { ...CONFIG, container: 'GTM-OTHER99' }),
      code(state(), { ...CONFIG, workspace: 'Other drafts' }),
      code(state(), CONFIG, spec({ deleteUniversalAnalytics: [] })),
      code({ ...state(), tags: state().tags.map((tag) => (tag.tagId === '49' ? { ...tag, firingTriggerId: ['48', '70'] } : tag)) }),
      code({ ...state(), tags: state().tags.map((tag) => (tag.tagId === '49' ? { ...tag, notes: 'edited' } : tag)) }),
      code({ ...state(), tags: state().tags.map((tag) => (tag.tagId === '73' ? { ...tag, blockingTriggerId: [] } : tag)) }),
      code({ ...state(), tags: state().tags.map((tag) => (tag.tagId === '23' ? { ...tag, tagId: '24' } : tag)) }),
    ];
    expect(new Set([code(state()), ...others]).size).toBe(others.length + 1);
  });

  it('does not change for a change nobody meant to touch', () => {
    // Pinned: an owner may have approved a dry run's code before the package was updated.
    expect(code(state())).toBe('e6db835fc102');
  });
});

describe('the last check', () => {
  const draft = (edit: (tags: Entity[]) => void = () => undefined): Draft => {
    const contents = state();
    edit(contents.tags);
    return draftOf(CONTAINER_PATH, DRAFT_PATH, contents);
  };
  const tag = (id: string): Entity => state().tags.find((item) => item.tagId === id)!;
  const lead = tag('49');
  const cart = tag('73');
  const eventName = (value: string) => ({ type: 'template', key: 'eventName', value });
  const copyBody = { name: 'New', type: 'gaawe', parameter: [eventName('x'), ...(cart.parameter as unknown[]).slice(1)], tagFiringOption: 'oncePerEvent', monitoringMetadata: { type: 'map' }, blockingTriggerId: ['71'], firingTriggerId: ['70'] };
  const post = (collection: string, body: Record<string, unknown> | null): Write => ({ method: 'POST', path: `${DRAFT_PATH}/${collection}`, fingerprint: null, body });
  const put = (overrides: Record<string, unknown> = {}, write: Partial<Write> = {}): Write => ({ method: 'PUT', path: `${DRAFT_PATH}/tags/49`, fingerprint: '949', body: { ...lead, ...overrides }, ...write });
  const remove = (id: string, write: Partial<Write> = {}): Write => ({ method: 'DELETE', path: `${DRAFT_PATH}/tags/${id}`, fingerprint: null, body: null, ...write });
  const withTable = (rows: unknown[], more: Record<string, unknown> = {}) => [...(lead.parameter as unknown[]), { type: 'list', key: 'eventSettingsTable', list: rows, ...more }];
  const cartPut = (table: unknown, parameter: unknown[] = (cart.parameter as unknown[]).slice(0, 2)): Write => ({ method: 'PUT', path: `${DRAFT_PATH}/tags/73`, fingerprint: '973', body: { ...cart, parameter: table === null ? parameter : [...parameter, table] } });
  const tableOf = (...rows: unknown[]) => ({ type: 'list', key: 'eventSettingsTable', list: rows });

  it.each<[string, Write]>([
    ['a trigger on an event', post('triggers', triggerBody('CE x', 'x'))],
    ['a Data Layer Variable', post('variables', variableBody('DLV x', 'x.y'))],
    ['a copy of a GA4 tag', post('tags', copyBody)],
    ['a trigger more for a tag', put({ firingTriggerId: ['48', '2147479553', '70'] })],
    ['an event parameter more for a tag without any', put({ parameter: withTable([parameterRow('a', '{{b}}')]) })],
    ['an event parameter more for a tag with some', cartPut(tableOf(itemsRow, parameterRow('plan', 'basic')))],
    ['a Universal Analytics tag deleted', remove('23')],
  ])('lets %s through', (_name, write) => {
    expect(() => checkWrite(write, draft())).not.toThrow();
  });

  it.each<[string, Write, string]>([
    // Where.
    ['a collection of another draft', { ...post('triggers', triggerBody('CE x', 'x')), path: `${CONTAINER_PATH}/workspaces/3/triggers` }, 'other than a variable, a trigger or a tag of our draft'],
    ['a collection of another container', { ...post('triggers', triggerBody('CE x', 'x')), path: 'accounts/6001/containers/7002/workspaces/9/triggers' }, 'other than a variable, a trigger or a tag of our draft'],
    ['a Custom template', post('templates', { name: 'x', templateData: '<script>' }), 'other than a variable, a trigger or a tag of our draft'],
    ['a version', { ...post('tags', {}), path: `${DRAFT_PATH}:create_version` }, 'other than a variable, a trigger or a tag of our draft'],
    ['the draft itself deleted', { ...remove('23'), path: DRAFT_PATH }, 'a tag that was not read in our draft'],
    ['a tag of another draft', { ...remove('23'), path: `${CONTAINER_PATH}/workspaces/3/tags/23` }, 'a tag that was not read in our draft'],
    ['a trigger deleted', { ...remove('48'), path: `${DRAFT_PATH}/triggers/48` }, 'a tag that was not read in our draft'],
    ['a tag nobody read', remove('777'), 'a tag that was not read in our draft'],
    ['a path that climbs', remove('../tags/23'), 'a tag that was not read in our draft'],
    ['a write in another way', put({}, { method: 'PATCH' as never }), 'in a way this CLI does not know'],
    // What is created.
    ['a Custom HTML tag', post('tags', { ...copyBody, type: 'html' }), 'a tag that is not a GA4 event'],
    ['a Custom JavaScript variable', post('variables', { ...variableBody('x', 'y'), type: 'jsm' }), 'not a Data Layer Variable'],
    ['a variable with a setting more', post('variables', { ...variableBody('x', 'y'), formatValue: {} }), 'not a Data Layer Variable'],
    ['a variable that reads an expression', post('variables', variableBody('x', 'a[0]()')), 'not a Data Layer Variable'],
    ['a trigger of another type', post('triggers', { ...triggerBody('x', 'y'), type: 'pageview' }), 'not on one dataLayer event'],
    ['a trigger with a condition more', post('triggers', { ...triggerBody('x', 'y'), filter: [] }), 'not on one dataLayer event'],
    ['a trigger on any event', post('triggers', triggerBody('x', '.*')), 'not on one dataLayer event'],
    ['a name with a tag in it', post('triggers', triggerBody('<b>', 'y')), 'without a proper name'],
    ['a creation with a fingerprint', { ...post('triggers', triggerBody('x', 'y')), fingerprint: '1' }, 'without a body'],
    ['a creation without a body', post('tags', null), 'without a body'],
    ['a copy with other settings', post('tags', { ...copyBody, parameter: [eventName('x'), { type: 'template', key: 'measurementIdOverride', value: 'G-OTHER' }] }), 'not a copy of a GA4 event tag'],
    ['a copy without the blocking trigger', post('tags', { ...copyBody, blockingTriggerId: undefined }), 'not a copy of a GA4 event tag'],
    ['a copy that runs another tag first', post('tags', { ...copyBody, setupTag: [{ tagName: 'A script' }] }), 'more than a copy has'],
    ['a copy with an event of another shape', post('tags', { ...copyBody, parameter: [eventName('<script>'), ...copyBody.parameter.slice(1)] }), 'without a proper event'],
    ['a copy without triggers', post('tags', { ...copyBody, firingTriggerId: [] }), 'that no trigger fires'],
    ['a copy on a trigger of elsewhere', post('tags', { ...copyBody, firingTriggerId: ['999'] }), 'a trigger that is not in our draft'],
    // What is changed.
    ['a tag of another type changed', { method: 'PUT', path: `${DRAFT_PATH}/tags/45`, fingerprint: '945', body: { ...tag('45'), parameter: [] } }, 'touches a tag that is not a GA4 event'],
    ['a change without a fingerprint', put({}, { fingerprint: null }), 'does not carry the fingerprint'],
    ['a change with another fingerprint', put({}, { fingerprint: '950' }), 'does not carry the fingerprint'],
    ['a change without a body', put({}, { body: null }), 'has no body'],
    ['a tag turned into another type', put({ type: 'html' }), 'more of a tag than its triggers and event parameters'],
    ['a tag unpaused', put({ paused: false }), 'more of a tag than its triggers and event parameters'],
    ['a tag run before another', put({ setupTag: [{ tagName: 'A script' }] }), 'more of a tag than its triggers and event parameters'],
    ['a tag renamed', put({ name: 'Other' }), 'more of a tag than its triggers and event parameters'],
    ['a trigger taken off', put({ firingTriggerId: ['48'] }), 'takes a trigger off a tag'],
    ['the triggers swapped', put({ firingTriggerId: ['2147479553', '48'] }), 'takes a trigger off a tag'],
    ['a trigger of elsewhere added', put({ firingTriggerId: ['48', '2147479553', '999'] }), 'a trigger that is not in our draft'],
    ['a trigger added twice', put({ firingTriggerId: ['48', '2147479553', '70', '70'] }), 'in an unexpected form'],
    ['a present trigger added again', put({ firingTriggerId: ['48', '2147479553', '48'] }), 'fires a tag twice on one trigger'],
    ['the event changed', put({ parameter: [eventName('purchase'), ...(lead.parameter as unknown[]).slice(1)] }), 'beyond its event parameters'],
    ['a setting added', put({ parameter: [...(lead.parameter as unknown[]), { type: 'template', key: 'html', value: '<script>' }] }), 'beyond its event parameters'],
    ['the settings taken off', put({ parameter: undefined }), 'without its settings'],
    ['an event parameter changed', cartPut(tableOf(parameterRow('items', 'x'))), 'an event parameter a tag sends already'],
    ['an event parameter taken off', cartPut(tableOf()), 'an event parameter a tag sends already'],
    ['the event parameters taken off', cartPut(null), 'takes the event parameters off a tag'],
    ['an event parameter sent twice', cartPut(tableOf(itemsRow, parameterRow('items', 'x'))), 'sends an event parameter twice'],
    ['an event parameter that is a script', put({ parameter: withTable([parameterRow('a', '<script>')]) }), 'an event parameter in an unexpected form'],
    ['an event parameter with a part more', put({ parameter: withTable([{ ...parameterRow('a', 'b'), value: 'x' }]) }), 'an event parameter in an unexpected form'],
    ['a table with a part more', put({ parameter: withTable([parameterRow('a', 'b')], { value: 'x' }) }), 'takes the event parameters off a tag'],
    // What is deleted.
    ['a GA4 tag deleted', remove('73'), 'deletes a tag that is not Universal Analytics'],
    ['a Custom HTML tag deleted', remove('45'), 'deletes a tag that is not Universal Analytics'],
    ['a deletion with a body', remove('23', { body: {} }), 'more than the tag it deletes'],
  ])('refuses %s', (_name, write, message) => {
    const error = refusal(() => checkWrite(write, draft()));
    expect(error.code).toBe('CHANGE_REFUSED');
    expect(error.message).toContain(message);
  });

  it('believes Tag Manager\'s own word for where a tag is, and no other', () => {
    expect(refusal(() => checkWrite(remove('23'), draft((tags) => void Object.assign(tags[2]!, { path: `${CONTAINER_PATH}/workspaces/3/tags/23` })))).message).toContain('not read in our draft');
    const misfiled: Draft = { ...draft(), tags: new Map([['73', { ...tag('23'), path: `${DRAFT_PATH}/tags/73` }]]) };
    expect(refusal(() => checkWrite(remove('73'), misfiled)).message).toContain('not read in our draft');
  });

  it.each([
    ['of another container', { container: CONTAINER_PATH, path: 'accounts/6001/containers/7002/workspaces/9' }],
    ['that is the container', { container: CONTAINER_PATH, path: CONTAINER_PATH }],
    ['whose container is no container', { container: 'accounts', path: 'accounts/workspaces/9' }],
    ['with a path below it', { container: CONTAINER_PATH, path: `${DRAFT_PATH}/tags/1` }],
  ])('refuses a draft %s', (_name, where) => {
    expect(refusal(() => checkWrite({ ...post('triggers', triggerBody('x', 'y')), path: `${where.path}/triggers` }, { ...draft(), ...where })).message).toContain('a draft outside the container');
  });

  it('runs over the whole of a change before the first write', () => {
    const contents = state();
    const { operations } = planOf(spec(), contents);
    expect(() => rehearse(CONTAINER_PATH, contents, operations)).not.toThrow();
    for (const broken of [
      operations.map((operation) => (operation.kind === 'deleteTag' ? { ...operation, before: tag('45') } : operation)),
      operations.map((operation) => (operation.kind === 'createTag' ? { ...operation, body: { ...operation.body, type: 'img' } } : operation)),
      operations.filter((operation) => operation.kind !== 'createTrigger'),
    ]) {
      expect(() => rehearse(CONTAINER_PATH, contents, broken)).toThrow(GoogleAdsCliError);
    }
  });

  it('builds each write from the state it was planned on', () => {
    const contents = state();
    const { operations } = planOf(alone({ changes: [{ tag: 'GA4 generate_lead', addTriggers: ['view_cart'] }] }), contents);
    expect(writeOf(operations[0]!, { path: DRAFT_PATH }, new Map([['view_cart', '70']]))).toEqual(put({ firingTriggerId: ['48', '2147479553', '70'] }));
    expect(refusal(() => writeOf(operations[0]!, { path: DRAFT_PATH }, new Map())).code).toBe('TAG_MANAGER_UNEXPECTED');
  });
});

describe('the client', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const client = (access: 'tagManagerRead' | 'tagManagerEdit', calls: string[]): TagManagerClient => {
    const redactor = createRedactor();
    const draft = { name: CONFIG.workspace, path: DRAFT_PATH, description: 'Made by sistemium-tag-manager. Published by the owner, in Tag Manager.' };
    const answers: Record<string, unknown> = { 'containers:lookup': { path: CONTAINER_PATH, publicId: CONFIG.container }, workspaces: { workspace: [draft] }, tags: { tag: state().tags }, triggers: { trigger: state().triggers }, variables: {} };
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/token')) return new Response(JSON.stringify({ access_token: 'x'.repeat(40) }));
      return new Response(init?.method === 'GET' ? JSON.stringify(answers[/([a-z:]+)(?:\?|$)/.exec(url)?.[1] ?? ''] ?? {}) : '{}');
    };
    const tokens = new TokenSource({ key: { clientEmail: 'a@b.iam.gserviceaccount.com', privateKey }, access, redactor, now: () => new Date(), fetchImpl, tokenUrl: 'http://stand-in.test/token' });
    return new TagManagerClient({ tokens, target: CONFIG, redactor, fetchImpl, baseUrl: 'http://stand-in.test' });
  };
  const trigger: Write = { method: 'POST', path: `${DRAFT_PATH}/triggers`, fingerprint: null, body: triggerBody('CE x', 'x') };
  const codeOf = async (promise: Promise<unknown>): Promise<string> => promise.then(() => 'sent', (error: { message: string }) => error.message);

  it('sends no write and makes no draft with the token of a report or a dry run', async () => {
    const calls: string[] = [];
    const reader = client('tagManagerRead', calls);
    await reader.readDraft();
    expect(await codeOf(reader.write(trigger))).toBe('A change was sent without --apply.');
    expect(await codeOf(reader.createDraft())).toBe('A change was sent without --apply.');
    expect(calls.filter((call) => !call.startsWith('GET') && !call.endsWith('/token'))).toEqual([]);
  });

  it('sends no write before our draft is read, none that the last check refuses, and one to a tag once', async () => {
    const calls: string[] = [];
    const editor = client('tagManagerEdit', calls);
    const sent = () => calls.filter((call) => /^(?:POST|PUT|DELETE)/.test(call) && !call.endsWith('/token'));
    expect(await codeOf(editor.write(trigger))).toBe('A change was about to be sent before our draft was read.');
    expect(() => editor.draftPath()).toThrow('before our draft was read');
    await editor.readWorkspace('Default Workspace', ['tags']);
    expect(await codeOf(editor.write(trigger))).toBe('A change was about to be sent before our draft was read.');
    await editor.readDraft();
    expect(await codeOf(editor.write({ ...trigger, body: { ...trigger.body, type: 'pageview' } }))).toContain('not on one dataLayer event');
    expect(sent()).toEqual([]);
    expect(await codeOf(editor.write(trigger))).toBe('sent');
    const removal: Write = { method: 'DELETE', path: `${DRAFT_PATH}/tags/23`, fingerprint: null, body: null };
    expect(await codeOf(editor.write(removal))).toBe('sent');
    expect(await codeOf(editor.write(removal))).toContain('not read in our draft');
    expect(sent()).toHaveLength(2);
  });
});
