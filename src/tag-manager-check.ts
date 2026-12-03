import { isDeepStrictEqual } from 'node:util';
import { GoogleAdsCliError } from './errors.js';
import { asArray, asRecord, asString, type Json } from './http.js';

/**
 * What a change to the Tag Manager container may be. `checkWrite` runs in the
 * client right before each write is sent, and `rehearse` (in the plan) runs it
 * over a whole change on its dry run, so that no later command can send what
 * these rules forbid, whatever it builds:
 *
 * - **Every write is inside our own draft of the config's container.** A tag is
 *   changed or deleted only where the client itself read it, in that draft.
 * - **Nothing is written that can put a script on a site.** What is created is
 *   a trigger on a dataLayer event, a Data Layer Variable (version 2) or a GA4
 *   event tag; the bodies are compared with those shapes field by field.
 * - **A new tag is a copy** of a GA4 event tag of the draft: the event and the
 *   triggers are its own, every other setting is the copied tag's.
 * - **A changed tag is a GA4 event tag that only gains**: triggers, after those
 *   it has, and event parameters it does not send yet. Every other field is as
 *   it was read, and the write carries the fingerprint it was read with, so Tag
 *   Manager refuses it if somebody edited the tag in between.
 * - **Only a Universal Analytics tag is deleted**: Google stopped processing
 *   them, so it sends nothing anybody counts.
 *
 * The shapes a value may have are here too, and the change file is held to the
 * same ones.
 */

/** A GA4 event tag. */
export const GA4_EVENT = 'gaawe';
/** A Universal Analytics tag. */
export const UNIVERSAL_ANALYTICS = 'ua';
/** Where a GA4 event tag keeps its event parameters, and where an old one kept them. */
export const PARAMETER_TABLE = 'eventSettingsTable';
export const OLD_PARAMETER_TABLE = 'eventParameters';

/** The event of a GA4 tag. */
export const EVENT_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
/** An event parameter's name. */
export const PARAMETER_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
/** An event parameter's value: one of the container's variables, or a plain word. Never a script or an address. */
export const PARAMETER_VALUE = /^(?:\{\{[^{}<>\u0000-\u001f\u007f-\u009f]{1,100}\}\}|[A-Za-z0-9_.-]{1,100})$/;
/** The dataLayer event a trigger waits for. */
export const DATA_LAYER_EVENT = /^[A-Za-z][A-Za-z0-9_.:-]{0,99}$/;
/** The dataLayer key a variable reads. */
export const DATA_LAYER_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,99}$/;
/** A name a new tag, trigger or variable may have: no brace, angle bracket or control character, and no space at either end. */
export const NEW_NAME = /^(?!\s)[^{}<>\u0000-\u001f\u007f-\u009f]{1,120}(?<!\s)$/;

/** What a copy of a tag takes from it besides its parameters: how often and under which conditions it fires. */
export const COPIED_FIELDS = ['tagFiringOption', 'consentSettings', 'monitoringMetadata', 'monitoringMetadataTagNameKey', 'blockingTriggerId', 'priority', 'liveOnly'] as const;

const ID = /^\d{1,20}$/;
const CONTAINER_PATH = /^accounts\/\d{1,20}\/containers\/\d{1,20}$/;
const DRAFT_PATH = /^accounts\/\d{1,20}\/containers\/\d{1,20}\/workspaces\/\d{1,20}$/;

/** A tag, a trigger or a variable, whole, as Tag Manager sent it. */
export interface Entity extends Json {
  readonly name: string;
  readonly type: string;
}

/** Our draft as the client read it, and what this run added to it. */
export interface Draft {
  /** The container's path, `accounts/<id>/containers/<id>`. */
  readonly container: string;
  /** The draft's path, under the container's. */
  readonly path: string;
  /** By id, as read; a tag this run has changed or deleted is taken out. */
  readonly tags: ReadonlyMap<string, Entity>;
  /** The draft's triggers, those this run created included. */
  readonly triggerIds: ReadonlySet<string>;
}

/** One write, as it is sent. */
export interface Write {
  readonly method: 'POST' | 'PUT' | 'DELETE';
  readonly path: string;
  readonly fingerprint: string | null;
  readonly body: Json | null;
}

function refuse(message: string): never {
  throw new GoogleAdsCliError('CHANGE_REFUSED', message, 'A fault in the CLI, not in the container: this was not sent.');
}

const keysOf = (value: Json): string => Object.keys(value).sort().join(',');
const template = (key: string, value: string): Json => ({ type: 'template', key, value });

/** A new trigger's body: it fires on one dataLayer event, with no other condition. */
export function triggerBody(name: string, event: string): Json {
  return { name, type: 'customEvent', customEventFilter: [{ type: 'equals', parameter: [template('arg0', '{{_event}}'), template('arg1', event)] }] };
}

/** A new Data Layer Variable's body (version 2, without a default value). */
export function variableBody(name: string, key: string): Json {
  return {
    name,
    type: 'v',
    parameter: [{ type: 'integer', key: 'dataLayerVersion', value: '2' }, { type: 'boolean', key: 'setDefaultValue', value: 'false' }, template('name', key)],
  };
}

/** A row of a GA4 tag's event parameters. */
export function parameterRow(name: string, value: string): Json {
  return { type: 'map', map: [template('parameter', name), template('parameterValue', value)] };
}

/** The name of the event parameter a row sets, or null. */
export function rowName(row: unknown): string | null {
  for (const part of asArray(asRecord(row)?.map)) {
    const record = asRecord(part);
    if (record?.key === 'parameter') return asString(record.value);
  }
  return null;
}

/** `[everything but the parameter named key, that parameter]`. */
export function split(parameters: readonly unknown[], key: string): { readonly rest: unknown[]; readonly own: Json | null } {
  const isOwn = (parameter: unknown): boolean => asRecord(parameter)?.key === key;
  return { rest: parameters.filter((parameter) => !isOwn(parameter)), own: asRecord(parameters.find(isOwn)) };
}

const stringsOf = (value: unknown): string[] => asArray(value).filter((item): item is string => typeof item === 'string');

function checkName(body: Json): string {
  if (typeof body.name !== 'string' || !NEW_NAME.test(body.name)) refuse('A change creates something without a proper name.');
  return body.name;
}

/** The body is, to the last field, what `shape` makes of its name and of a value that `text` finds in it. */
function checkVariable(body: Json): void {
  const name = checkName(body);
  const key = asString(asRecord(asArray(body.parameter)[2])?.value);
  if (key === null || !DATA_LAYER_KEY.test(key) || !isDeepStrictEqual(body, variableBody(name, key))) refuse('A change creates a variable that is not a Data Layer Variable.');
}

function checkTrigger(body: Json): void {
  const name = checkName(body);
  const event = asString(asRecord(asArray(asRecord(asArray(body.customEventFilter)[0])?.parameter)[1])?.value);
  if (event === null || !DATA_LAYER_EVENT.test(event) || !isDeepStrictEqual(body, triggerBody(name, event))) refuse('A change creates a trigger that is not on one dataLayer event.');
}

/** Ids of the draft's own triggers, each once. */
function checkTriggerIds(value: unknown, draft: Draft): string[] {
  const ids = stringsOf(value);
  if (!Array.isArray(value) || ids.length !== value.length || new Set(ids).size !== ids.length) refuse('A change names a tag\'s triggers in an unexpected form.');
  for (const id of ids) if (!ID.test(id) || !draft.triggerIds.has(id)) refuse('A change fires a tag on a trigger that is not in our draft.');
  return ids;
}

function checkNewTag(body: Json, draft: Draft): void {
  checkName(body);
  if (body.type !== GA4_EVENT) refuse('A change creates a tag that is not a GA4 event.');
  const allowed = new Set<string>(['name', 'type', 'parameter', 'firingTriggerId', ...COPIED_FIELDS]);
  for (const key of Object.keys(body)) if (!allowed.has(key)) refuse('A change creates a tag with more than a copy has.');
  if (checkTriggerIds(body.firingTriggerId, draft).length === 0) refuse('A change creates a tag that no trigger fires.');
  const { rest, own } = split(asArray(body.parameter), 'eventName');
  const event = asString(own?.value);
  if (event === null || !EVENT_NAME.test(event) || !isDeepStrictEqual(own, template('eventName', event))) refuse('A change creates a tag without a proper event.');
  const copied = [...draft.tags.values()].some(
    (tag) =>
      tag.type === GA4_EVENT &&
      isDeepStrictEqual(split(asArray(tag.parameter), 'eventName').rest, rest) &&
      COPIED_FIELDS.every((field) => isDeepStrictEqual(tag[field], body[field])),
  );
  if (!copied) refuse('A change creates a tag that is not a copy of a GA4 event tag of our draft.');
}

/** Every field as it was read, but for triggers added after the present ones and event parameters added after the present rows. */
function checkChangedTag(body: Json, tag: Entity, draft: Draft): void {
  const { parameter, firingTriggerId, ...others } = body;
  const { parameter: parameterBefore, firingTriggerId: firingBefore, ...othersBefore } = tag;
  if (!isDeepStrictEqual(others, othersBefore)) refuse('A change touches more of a tag than its triggers and event parameters.');

  const present = stringsOf(firingBefore);
  // A present one may be a built-in trigger (All Pages), which no list holds: only the added ones must be the draft's.
  const ids = stringsOf(firingTriggerId);
  if (!Array.isArray(firingTriggerId) || ids.length !== firingTriggerId.length || !isDeepStrictEqual(ids.slice(0, present.length), present)) refuse('A change takes a trigger off a tag.');
  const added = checkTriggerIds(ids.slice(present.length), draft);
  if (added.some((id) => present.includes(id))) refuse('A change fires a tag twice on one trigger.');

  if (!Array.isArray(parameter)) refuse('A change leaves a tag without its settings.');
  const before = split(asArray(parameterBefore), PARAMETER_TABLE);
  const after = split(parameter, PARAMETER_TABLE);
  if (!isDeepStrictEqual(after.rest, before.rest)) refuse('A change touches a tag\'s settings beyond its event parameters.');
  if (isDeepStrictEqual(after.own, before.own)) return;
  const rowsBefore = asArray(before.own?.list);
  const rows = asArray(after.own?.list);
  if (after.own === null || after.own.type !== 'list' || keysOf(after.own) !== 'key,list,type') refuse('A change takes the event parameters off a tag.');
  if (!isDeepStrictEqual(rows.slice(0, rowsBefore.length), rowsBefore)) refuse('A change touches an event parameter a tag sends already.');
  const names = new Set(rowsBefore.map(rowName));
  for (const row of rows.slice(rowsBefore.length)) {
    const name = rowName(row);
    const value = asString(asRecord(asArray(asRecord(row)?.map)[1])?.value);
    if (name === null || value === null || !PARAMETER_NAME.test(name) || !PARAMETER_VALUE.test(value) || !isDeepStrictEqual(row, parameterRow(name, value))) refuse('A change adds an event parameter in an unexpected form.');
    if (names.has(name)) refuse('A change sends an event parameter twice.');
    names.add(name);
  }
}

export function checkWrite(write: Write, draft: Draft): void {
  if (!CONTAINER_PATH.test(draft.container) || !DRAFT_PATH.test(draft.path) || !draft.path.startsWith(`${draft.container}/workspaces/`)) refuse('A change goes to a draft outside the container.');
  if (write.method === 'POST') {
    if (write.fingerprint !== null || write.body === null) refuse('A change creates something without a body.');
    if (write.path === `${draft.path}/variables`) return checkVariable(write.body);
    if (write.path === `${draft.path}/triggers`) return checkTrigger(write.body);
    if (write.path === `${draft.path}/tags`) return checkNewTag(write.body, draft);
    return refuse('A change creates something other than a variable, a trigger or a tag of our draft.');
  }
  const id = write.path.startsWith(`${draft.path}/tags/`) ? write.path.slice(`${draft.path}/tags/`.length) : '';
  const tag = ID.test(id) ? draft.tags.get(id) : undefined;
  // Tag Manager's own word for where the tag is, and the id it is kept under, must both be the ones written to.
  if (tag === undefined || tag.tagId !== id || tag.path !== write.path) return refuse('A change touches a tag that was not read in our draft.');
  if (write.method === 'DELETE') {
    if (write.body !== null || write.fingerprint !== null) refuse('A deletion carries more than the tag it deletes.');
    if (tag.type !== UNIVERSAL_ANALYTICS) refuse('A change deletes a tag that is not Universal Analytics.');
    return;
  }
  if (write.method !== 'PUT') return refuse('A change is sent in a way this CLI does not know.');
  if (tag.type !== GA4_EVENT) refuse('A change touches a tag that is not a GA4 event.');
  if (write.fingerprint === null || !ID.test(write.fingerprint) || write.fingerprint !== tag.fingerprint) refuse('A change of a tag does not carry the fingerprint the tag was read with.');
  if (write.body === null) return refuse('A change of a tag has no body.');
  checkChangedTag(write.body, tag, draft);
}
