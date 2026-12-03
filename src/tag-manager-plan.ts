import { createHash } from 'node:crypto';
import { GoogleAdsCliError } from './errors.js';
import { asArray, asRecord, asString, type Json } from './http.js';
import {
  COPIED_FIELDS,
  GA4_EVENT,
  OLD_PARAMETER_TABLE,
  PARAMETER_TABLE,
  UNIVERSAL_ANALYTICS,
  checkWrite,
  parameterRow,
  rowName,
  split,
  triggerBody,
  variableBody,
  type Draft,
  type Entity,
  type Write,
} from './tag-manager-check.js';
import type { Target } from './tag-manager-config.js';
import type { ChangeSpec } from './tag-manager-spec.js';

/**
 * A change, worked out here: Tag Manager has no validate-only call, so the dry
 * run is the plan itself, checked by the same rules the writes are held to.
 *
 * The plan is what is missing from the draft for it to hold what the file asks,
 * so it can be run again after a change that stopped half-way, and gives the
 * rest. Its code (`changeCode`) depends on the file, on what the tags it
 * touches hold, on the container and on the draft's name, and not on where Tag
 * Manager keeps an entity: a new draft's copies have other paths and
 * fingerprints than the published version's, and are the same tags.
 */

/** What a version or a draft holds. */
export interface State {
  readonly tags: readonly Entity[];
  readonly triggers: readonly Entity[];
  readonly variables: readonly Entity[];
}

/**
 * What an `--apply` sends, in this order. A trigger a tag needs may not exist
 * yet, so a tag names its triggers, and their ids are filled in when it is sent.
 */
export type Operation =
  | { readonly kind: 'createVariable' | 'createTrigger'; readonly name: string; readonly body: Json }
  | { readonly kind: 'createTag'; readonly name: string; readonly body: Json; readonly triggers: readonly string[] }
  | { readonly kind: 'updateTag'; readonly name: string; readonly before: Entity; readonly parameter: readonly unknown[]; readonly triggers: readonly string[] }
  | { readonly kind: 'deleteTag'; readonly name: string; readonly before: Entity };

export interface Plan {
  readonly operations: readonly Operation[];
  /** The operations in words, one line each: the owner approves these. */
  readonly lines: readonly string[];
}

/** Tag Manager allows 25 requests in 100 seconds, and a dry run and an `--apply` both read before this many writes. */
export const MAX_OPERATIONS = 10;

/** What a tag may not have for it to be copied: a copy would run other tags with it, or be on another calendar. */
const NOT_COPIED = ['setupTag', 'teardownTag', 'scheduleStartMs', 'scheduleEndMs'] as const;

const ID = /^\d{1,20}$/;

function refuse(message: string): never {
  throw new GoogleAdsCliError('CHANGE_REFUSED', message, 'The change file and the container do not fit together: nothing was sent.');
}

const isEmpty = (value: unknown): boolean => value === undefined || (Array.isArray(value) && value.length === 0);
const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(', ');

function only(list: readonly Entity[], name: string, what: string): Entity {
  const [found, another] = list.filter((item) => item.name === name);
  if (found === undefined) return refuse(`There is no ${what} named "${name}".`);
  if (another !== undefined) return refuse(`There is more than one ${what} named "${name}".`);
  return found;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The same for equal values, whatever the order of an object's fields or of a list of parameters. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(canonical);
    const keyed = items.length > 0 && items.every((item) => typeof asRecord(item)?.key === 'string');
    return keyed ? items.sort((a, b) => compare(String(asRecord(a)?.key), String(asRecord(b)?.key))) : items;
  }
  const record = asRecord(value);
  if (record === null) return value;
  return Object.fromEntries(
    Object.entries(record)
      .filter(([, inner]) => inner !== undefined)
      .sort(([a], [b]) => compare(a, b))
      .map(([key, inner]) => [key, canonical(inner)]),
  );
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const sameSet = (a: readonly unknown[], b: readonly unknown[]): boolean => same([...a].map(String).sort(compare), [...b].map(String).sort(compare));

/** The value of the parameter named `key`, or null. */
export function parameterValue(entity: Json, key: string): string | null {
  return asString(split(asArray(entity.parameter), key).own?.value);
}

/** The tag's parameters with event parameters added. One it sends already, with another value, is the owner's to change. */
function withParameters(tag: Entity, added: Readonly<Record<string, string>>): { readonly parameter: readonly unknown[]; readonly fresh: ReadonlyArray<readonly [string, string]> } {
  const parameters = asArray(tag.parameter);
  const { rest, own } = split(parameters, PARAMETER_TABLE);
  const table = asArray(own?.list);
  const fresh: Array<readonly [string, string]> = [];
  for (const [name, value] of Object.entries(added)) {
    const row = table.find((item) => rowName(item) === name);
    if (row === undefined) fresh.push([name, value]);
    else if (!same(row, parameterRow(name, value))) refuse(`The tag "${tag.name}" sends ${name} already, as something else. Changing it is the owner's, in Tag Manager.`);
  }
  if (fresh.length === 0) return { parameter: parameters, fresh };
  if (split(parameters, OLD_PARAMETER_TABLE).own !== null) refuse(`The tag "${tag.name}" keeps its event parameters in Tag Manager's old form. The owner saves it once in Tag Manager first.`);
  return { parameter: [...rest, { type: 'list', key: PARAMETER_TABLE, list: [...table, ...fresh.map(([name, value]) => parameterRow(name, value))] }], fresh };
}

/** What is missing from `state` for it to hold what the file asks. */
export function planOf(spec: ChangeSpec, state: State): Plan {
  const operations: Operation[] = [];
  const lines: string[] = [];
  const add = (operation: Operation, line: string): void => {
    operations.push(operation);
    lines.push(line);
  };
  const newTriggers = new Set<string>();
  /** A trigger that is there, or that this change creates. */
  const needTriggers = (names: readonly string[]): void => {
    for (const name of names) if (!newTriggers.has(name)) only(state.triggers, name, 'trigger');
  };
  /** The id of a trigger that is there; undefined for one this change creates. */
  const idOf = (name: string): string | undefined => (newTriggers.has(name) ? undefined : (asString(only(state.triggers, name, 'trigger').triggerId) ?? undefined));

  for (const { name, dataLayer } of spec.variables) {
    if (!state.variables.some((variable) => variable.name === name)) {
      add({ kind: 'createVariable', name, body: variableBody(name, dataLayer) }, `New variable "${name}": reads "${dataLayer}" from the dataLayer`);
      continue;
    }
    const existing = only(state.variables, name, 'variable');
    if (existing.type !== 'v' || parameterValue(existing, 'name') !== dataLayer) refuse(`The variable "${name}" exists and reads something else.`);
  }

  for (const { name, customEvent } of spec.triggers) {
    const body = triggerBody(name, customEvent);
    if (!state.triggers.some((trigger) => trigger.name === name)) {
      newTriggers.add(name);
      add({ kind: 'createTrigger', name, body }, `New trigger "${name}": fires on the event "${customEvent}"`);
      continue;
    }
    const existing = only(state.triggers, name, 'trigger');
    if (existing.type !== body.type || !same(existing.customEventFilter, body.customEventFilter) || !isEmpty(existing.filter)) refuse(`The trigger "${name}" exists and is set up differently.`);
  }

  for (const { name, copyOf, event, triggers } of spec.copies) {
    needTriggers(triggers);
    const source = only(state.tags, copyOf, 'tag');
    if (source.type !== GA4_EVENT) refuse(`The tag "${copyOf}" is not a GA4 event tag, so it is not copied.`);
    if (parameterValue(source, 'eventName') === null) refuse(`The tag "${copyOf}" names no event, so it is not copied.`);
    if (source.paused === true) refuse(`The tag "${copyOf}" is paused, so it is not copied.`);
    for (const field of NOT_COPIED) if (!isEmpty(source[field])) refuse(`The tag "${copyOf}" runs with other tags or on a calendar (${field}), so it is not copied.`);
    const parameter = asArray(source.parameter).map((item) => (asRecord(item)?.key === 'eventName' ? { type: 'template', key: 'eventName', value: event } : item));
    if (state.tags.some((tag) => tag.name === name)) {
      const existing = only(state.tags, name, 'tag');
      const sameFields = COPIED_FIELDS.every((field) => same(existing[field], source[field]));
      if (existing.type !== GA4_EVENT || !same(existing.parameter, parameter) || !sameFields || !sameSet(asArray(existing.firingTriggerId), triggers.map(idOf))) refuse(`The tag "${name}" exists and is set up differently.`);
      continue;
    }
    const body: Json = { name, type: GA4_EVENT, parameter };
    for (const field of COPIED_FIELDS) if (source[field] !== undefined) body[field] = source[field];
    add({ kind: 'createTag', name, body, triggers }, `New GA4 tag "${name}": sends the event "${event}", a copy of "${copyOf}", on ${quoted(triggers)}`);
  }

  for (const { tag: name, addTriggers, addParameters } of spec.changes) {
    needTriggers(addTriggers);
    const before = only(state.tags, name, 'tag');
    if (before.type !== GA4_EVENT) refuse(`The tag "${name}" is not a GA4 event tag, so it is not changed.`);
    const { parameter, fresh } = withParameters(before, addParameters);
    const present = new Set(asArray(before.firingTriggerId));
    const triggers = addTriggers.filter((trigger) => !present.has(idOf(trigger)));
    if (triggers.length === 0 && fresh.length === 0) continue;
    const words = [
      ...(triggers.length > 0 ? [`fires also on ${quoted(triggers)}`] : []),
      ...(fresh.length > 0 ? [`sends also ${fresh.map(([key, value]) => `${key} = ${value}`).join(', ')}`] : []),
    ];
    add({ kind: 'updateTag', name, before, parameter, triggers }, `Tag "${name}": ${words.join('; ')}`);
  }

  for (const name of spec.deleteUniversalAnalytics) {
    if (!state.tags.some((tag) => tag.name === name)) continue;
    const before = only(state.tags, name, 'tag');
    if (before.type !== UNIVERSAL_ANALYTICS) refuse(`The tag "${name}" is not a Universal Analytics tag, so it is not deleted.`);
    add({ kind: 'deleteTag', name, before }, `Delete the Universal Analytics tag "${name}"`);
  }

  if (operations.length > MAX_OPERATIONS) refuse(`The change is ${operations.length} operations, and one run makes at most ${MAX_OPERATIONS}. Split the file.`);
  return { operations, lines };
}

/** Where an entity is kept and when it was touched: not what it is. */
const PLACE: ReadonlySet<string> = new Set(['path', 'fingerprint', 'accountId', 'containerId', 'workspaceId', 'tagManagerUrl']);

function withoutPlace(entity: Entity): Json {
  return Object.fromEntries(Object.entries(entity).filter(([key]) => !PLACE.has(key)));
}

/** The code the owner approves: the same for the same change of the same container and draft, and for no other. */
export function changeCode(target: Target, operations: readonly Operation[]): string {
  const content = operations.map((operation) => ('before' in operation ? { ...operation, before: withoutPlace(operation.before) } : operation));
  return createHash('sha256')
    .update(JSON.stringify([target.container, target.workspace, canonical(content)]))
    .digest('hex')
    .slice(0, 12);
}

/** The draft a state is, for the last check. */
export function draftOf(container: string, path: string, state: State): { container: string; path: string; tags: Map<string, Entity>; triggerIds: Set<string> } {
  return {
    container,
    path,
    tags: new Map(state.tags.map((tag) => [asString(tag.tagId) ?? '', tag])),
    triggerIds: new Set(state.triggers.map((trigger) => asString(trigger.triggerId) ?? '')),
  };
}

/** The ids of the state's triggers by their names; the ones a change creates are added as they are made. */
export function triggerIdsOf(state: State): Map<string, string> {
  return new Map(state.triggers.map((trigger) => [trigger.name, asString(trigger.triggerId) ?? '']));
}

/** One operation as the write that makes it in `draft`. */
export function writeOf(operation: Operation, draft: Pick<Draft, 'path'>, triggers: ReadonlyMap<string, string>): Write {
  const idsOf = (names: readonly string[]): string[] =>
    names.map((name) => {
      const id = triggers.get(name) ?? '';
      if (!ID.test(id)) throw new GoogleAdsCliError('TAG_MANAGER_UNEXPECTED', `Tag Manager gave no id for the trigger "${name}".`);
      return id;
    });
  const tagPath = (tag: Entity): string => `${draft.path}/tags/${asString(tag.tagId) ?? ''}`;
  switch (operation.kind) {
    case 'createVariable':
      return { method: 'POST', path: `${draft.path}/variables`, fingerprint: null, body: operation.body };
    case 'createTrigger':
      return { method: 'POST', path: `${draft.path}/triggers`, fingerprint: null, body: operation.body };
    case 'createTag':
      return { method: 'POST', path: `${draft.path}/tags`, fingerprint: null, body: { ...operation.body, firingTriggerId: idsOf(operation.triggers) } };
    case 'updateTag': {
      const { before, parameter, triggers: added } = operation;
      const body = { ...before, parameter, firingTriggerId: [...asArray(before.firingTriggerId), ...idsOf(added)] };
      return { method: 'PUT', path: tagPath(before), fingerprint: asString(before.fingerprint), body };
    }
    case 'deleteTag':
      return { method: 'DELETE', path: tagPath(operation.before), fingerprint: null, body: null };
  }
}

/**
 * Every write of a change, held to the last check before the first is sent:
 * there is no transaction, so a change that cannot be sent whole is refused
 * whole, and on its dry run. The draft is a stand-in (a new one has no path yet,
 * a new trigger no id), and the state's tags are taken to be in it.
 */
export function rehearse(container: string, state: State, operations: readonly Operation[]): void {
  const path = `${container}/workspaces/0`;
  const moved = (tag: Entity): Entity => ({ ...tag, path: `${path}/tags/${asString(tag.tagId) ?? ''}` });
  const draft = draftOf(container, path, { ...state, tags: state.tags.map(moved) });
  const triggers = triggerIdsOf(state);
  operations.forEach((operation, index) => {
    const there = 'before' in operation ? { ...operation, before: moved(operation.before) } : operation;
    checkWrite(writeOf(there, draft, triggers), draft);
    if (operation.kind !== 'createTrigger') return;
    // Longer than any id of Tag Manager's, so that it is none of them.
    const id = `${9_000_000_000_000_000_000n + BigInt(index)}`;
    triggers.set(operation.name, id);
    draft.triggerIds.add(id);
  });
}
