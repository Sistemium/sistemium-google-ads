import { GoogleAdsCliError } from './errors.js';
import { asRecord } from './http.js';
import { DATA_LAYER_EVENT, DATA_LAYER_KEY, EVENT_NAME, NEW_NAME, PARAMETER_NAME, PARAMETER_VALUE } from './tag-manager-check.js';

/**
 * The change file, `<changeDir>/<name>.json`: what the draft should hold. Names
 * are the container's own. Only what is listed here can be asked for, and
 * nothing in the list can put a script on a site: no Custom HTML tag, Custom
 * JavaScript variable or image tag can be written.
 */
export interface ChangeSpec {
  /** What the change is for. */
  readonly note: string;
  /** A trigger on a dataLayer event. */
  readonly triggers: ReadonlyArray<{ readonly name: string; readonly customEvent: string }>;
  /** A Data Layer Variable (version 2). */
  readonly variables: ReadonlyArray<{ readonly name: string; readonly dataLayer: string }>;
  /** A GA4 event tag made as a copy of another one. */
  readonly copies: ReadonlyArray<{ readonly name: string; readonly copyOf: string; readonly event: string; readonly triggers: readonly string[] }>;
  /** What a GA4 event tag that is there already gains. */
  readonly changes: ReadonlyArray<{ readonly tag: string; readonly addTriggers: readonly string[]; readonly addParameters: Readonly<Record<string, string>> }>;
  /** Universal Analytics tags, and nothing else. */
  readonly deleteUniversalAnalytics: readonly string[];
}

const FIELDS = ['note', 'triggers', 'variables', 'copies', 'changes', 'deleteUniversalAnalytics'];
const MAX_FILE_CHARS = 100_000;
const MAX_NOTE_CHARS = 1000;
/** A name the container has already: anything on one line. */
const ANY_NAME = /^[^\u0000-\u001f\u007f-\u009f]{1,250}$/;

function refuse(message: string): never {
  throw new GoogleAdsCliError('SPEC_INVALID', message, 'The change file is at fault, not the container: nothing was sent. The package\'s README gives the format.');
}

/** A refusal says where, never what: a value is not quoted. */
function matching(value: unknown, shape: RegExp, where: string, what: string): string {
  if (typeof value !== 'string' || !shape.test(value)) refuse(`${where} is not ${what}.`);
  return value;
}

function rows(value: unknown, fields: readonly string[], list: string): Array<{ readonly row: Record<string, unknown>; readonly where: string }> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) refuse(`${list} must be a list.`);
  return value.map((item, index) => {
    const where = `${list} ${index + 1}`;
    const row = asRecord(item);
    if (row === null) return refuse(`${where} must be an object.`);
    if (Object.keys(row).some((key) => !fields.includes(key))) refuse(`${where} has a field that is not one of ${fields.join(', ')}.`);
    return { row, where };
  });
}

/** A list of names the container has, or that the file creates; each once. */
function names(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) refuse(`${where} must be a list of names.`);
  const list = value.map((item, index) => matching(item, ANY_NAME, `${where} ${index + 1}`, 'a name'));
  once(list, where);
  return list;
}

function once(list: readonly string[], where: string): void {
  if (new Set(list).size !== list.length) refuse(`${where} names one thing twice.`);
}

const NEW_NAME_WORDS = 'a name of at most 120 characters, without braces or angle brackets';

export function parseChangeSpec(text: string): ChangeSpec {
  if (text.length > MAX_FILE_CHARS) refuse('The file is too long.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    refuse('The file is not valid JSON.');
  }
  const raw = asRecord(parsed);
  if (raw === null) return refuse('The file must be one JSON object.');
  if (Object.keys(raw).some((key) => !FIELDS.includes(key))) refuse(`The file has a field that is not one of ${FIELDS.join(', ')}.`);
  const note = raw.note;
  if (typeof note !== 'string' || note.trim() === '' || note.length > MAX_NOTE_CHARS) return refuse('note must say what the change is for.');

  const spec: ChangeSpec = {
    note,
    triggers: rows(raw.triggers, ['name', 'customEvent'], 'triggers').map(({ row, where }) => ({
      name: matching(row.name, NEW_NAME, `${where} name`, NEW_NAME_WORDS),
      customEvent: matching(row.customEvent, DATA_LAYER_EVENT, `${where} customEvent`, 'a dataLayer event\'s name'),
    })),
    variables: rows(raw.variables, ['name', 'dataLayer'], 'variables').map(({ row, where }) => ({
      name: matching(row.name, NEW_NAME, `${where} name`, NEW_NAME_WORDS),
      dataLayer: matching(row.dataLayer, DATA_LAYER_KEY, `${where} dataLayer`, 'a dataLayer key'),
    })),
    copies: rows(raw.copies, ['name', 'copyOf', 'event', 'triggers'], 'copies').map(({ row, where }) => {
      const triggers = names(row.triggers, `${where} triggers`);
      if (triggers.length === 0) refuse(`${where} has no trigger.`);
      return {
        name: matching(row.name, NEW_NAME, `${where} name`, NEW_NAME_WORDS),
        copyOf: matching(row.copyOf, ANY_NAME, `${where} copyOf`, 'a name'),
        event: matching(row.event, EVENT_NAME, `${where} event`, 'an event\'s name'),
        triggers,
      };
    }),
    changes: rows(raw.changes, ['tag', 'addTriggers', 'addParameters'], 'changes').map(({ row, where }) => {
      const parameters = row.addParameters === undefined ? {} : asRecord(row.addParameters);
      if (parameters === null) return refuse(`${where} addParameters must be an object.`);
      const addTriggers = names(row.addTriggers, `${where} addTriggers`);
      const addParameters = Object.fromEntries(
        Object.entries(parameters).map(([key, value], index) => [
          matching(key, PARAMETER_NAME, `${where} addParameters ${index + 1}`, 'an event parameter\'s name'),
          matching(value, PARAMETER_VALUE, `${where} addParameters ${index + 1}`, 'one of the container\'s variables ({{name}}) or a plain word'),
        ]),
      );
      if (addTriggers.length === 0 && Object.keys(addParameters).length === 0) refuse(`${where} adds nothing.`);
      return { tag: matching(row.tag, ANY_NAME, `${where} tag`, 'a name'), addTriggers, addParameters };
    }),
    deleteUniversalAnalytics: names(raw.deleteUniversalAnalytics, 'deleteUniversalAnalytics'),
  };

  if (Object.values(spec).every((value) => !Array.isArray(value) || value.length === 0)) refuse('The file asks for nothing.');
  once(spec.triggers.map((trigger) => trigger.name), 'triggers');
  once(spec.variables.map((variable) => variable.name), 'variables');
  // One tag is made, changed or deleted once in a file: a second entry would be worked out from what the first one changes.
  once([...spec.copies.map((copy) => copy.name), ...spec.changes.map((change) => change.tag), ...spec.deleteUniversalAnalytics], 'copies, changes and deleteUniversalAnalytics together');
  const changed = new Set(spec.changes.map((change) => change.tag));
  if (spec.copies.some((copy) => changed.has(copy.copyOf))) refuse('A tag is both copied and changed. Make two files of it, so that the copy does not depend on which came first.');
  return spec;
}
