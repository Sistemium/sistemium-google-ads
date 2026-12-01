import type { Operation } from './changes.js';
import { GoogleAdsCliError } from './errors.js';

/**
 * Website conversion actions as a file, `marketing/ads/google/<name>.json`,
 * which `create-conversions` creates in one transaction. Each is a WEBPAGE
 * action on the account's own Google tag: Google gives it a label, which
 * `conversions` then prints as its `send_to`, and the site sends that label
 * when the thing it counts happens.
 *
 * Whether an action is primary or secondary is the decision that matters: a
 * primary one is counted in Conversions and may be bid on, a secondary one is
 * reported only. The file says which, so the dry run shows it.
 */

const CATEGORIES = ['SIGNUP', 'ENGAGEMENT', 'CONTACT', 'SUBMIT_LEAD_FORM', 'PAGE_VIEW', 'DOWNLOAD', 'SUBSCRIBE_PAID', 'BOOK_APPOINTMENT', 'REQUEST_QUOTE', 'DEFAULT'] as const;
const COUNTING = ['ONE_PER_CLICK', 'MANY_PER_CLICK'] as const;

export interface ConversionSpec {
  readonly name: string;
  readonly category: (typeof CATEGORIES)[number];
  readonly primary: boolean;
  readonly counting: (typeof COUNTING)[number];
}

function specError(message: string): never {
  throw new GoogleAdsCliError('SPEC_INVALID', message, 'Fix the conversions file and run the dry run again.');
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseConversionSpec(source: string): ConversionSpec[] {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    specError('The conversions file is not valid JSON.');
  }
  if (!isRecord(raw)) specError('The conversions file must be one JSON object.');
  for (const key of Object.keys(raw)) if (key !== 'note' && key !== 'conversions') specError(`The conversions file has an unknown field "${key.slice(0, 40)}".`);
  if (!Array.isArray(raw.conversions) || raw.conversions.length < 1 || raw.conversions.length > 10) specError('conversions must be a list of 1 to 10 conversion actions.');
  const names = new Set<string>();
  return raw.conversions.map((value: unknown, index: number): ConversionSpec => {
    const where = `conversions ${index + 1}`;
    if (!isRecord(value)) specError(`${where} must be { "name", "category", "goal", "counting" }.`);
    for (const key of Object.keys(value)) if (!['name', 'category', 'goal', 'counting'].includes(key)) specError(`${where} has an unknown field "${key.slice(0, 40)}".`);
    const name = value.name;
    // eslint-disable-next-line no-control-regex
    if (typeof name !== 'string' || name.trim() !== name || name === '' || [...name].length > 100 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
      specError(`${where} name must be a text of 1 to 100 characters, on one line, without a space at either end.`);
    }
    if (names.has(name.toLowerCase())) specError(`Two conversion actions are named "${name}".`);
    names.add(name.toLowerCase());
    if (!(CATEGORIES as readonly unknown[]).includes(value.category)) specError(`${where} category must be one of ${CATEGORIES.join(', ')}.`);
    if (value.goal !== 'primary' && value.goal !== 'secondary') specError(`${where} goal must be "primary" or "secondary".`);
    if (!(COUNTING as readonly unknown[]).includes(value.counting)) specError(`${where} counting must be ONE_PER_CLICK or MANY_PER_CLICK.`);
    return { name, category: value.category as ConversionSpec['category'], primary: value.goal === 'primary', counting: value.counting as ConversionSpec['counting'] };
  });
}

export function conversionOperations(specs: readonly ConversionSpec[]): Operation[] {
  return specs.map((spec) => ({
    conversionActionOperation: {
      create: { name: spec.name, type: 'WEBPAGE', category: spec.category, status: 'ENABLED', primaryForGoal: spec.primary, countingType: spec.counting },
    },
  }));
}

/** What the dry run prints: every action with every setting that is sent. */
export function conversionSummary(specs: readonly ConversionSpec[]): string[] {
  const line = (label: string, value: string): string => `${label.padEnd(16)} ${value}`;
  return [
    line('Change', `create ${specs.length} website conversion action${specs.length === 1 ? '' : 's'} on the account's Google tag, each with its own label`),
    ...specs.map((spec) =>
      line(
        'Conversion',
        `"${spec.name}": ${spec.category}, ${spec.primary ? 'primary (counted in Conversions, may be bid on)' : 'secondary (reported only, never bid on)'}, ${spec.counting === 'ONE_PER_CLICK' ? 'one per ad click' : 'every one after an ad click'}`,
      ),
    ),
    line('Value', 'none set: Google\'s default'),
    line('Labels', 'conversions prints each new action\'s send_to once it exists; the site sends nothing until a label is in its build'),
  ];
}
