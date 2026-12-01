import { createHash } from 'node:crypto';
import type { Limits } from './config.js';
import { GoogleAdsCliError } from './errors.js';

/**
 * What a change to the Google Ads account may be. `checkOperations` runs in
 * the client right before a mutate is sent, dry run or not, so that no later
 * command can send what these rules forbid, whatever it builds:
 *
 * - **No campaign is switched on.** A campaign is created paused and may be
 *   paused; switching one on spends money and stays the owner's, in Google Ads.
 * - **A daily budget is at most the config's `maxDailyBudget`** in the
 *   account's currency, and a click's bid ceiling at most its `maxCpc`.
 * - **Only negative keywords are removed.** Nothing else this CLI touches can
 *   be removed through it: a campaign, an ad group or an ad is paused instead.
 * - **A conversion action is only created**, never changed or removed.
 * - **Every resource named is this account's.**
 * - Updates change one field each: a status, a budget's amount, a campaign's
 *   bid ceiling, or a keyword's final URL, which is an address on the
 *   config's `site` or none. An update of a bid ceiling carries no status, so it
 *   switches nothing on. An ad's update changes its texts alone: the
 *   headlines and descriptions of a responsive search ad, each within
 *   Google's lengths, and never its address.
 *
 * A change is approved by its code (`changeCode`): the dry run prints it, the
 * owner says yes in chat to that change, and `--apply <code>` sends it only if
 * the change built again is the same, byte for byte.
 */

export type Operation = Readonly<Record<string, unknown>>;

export const MAX_OPERATIONS = 1000;
/** One cent: a budget is a whole number of the currency's smallest unit. */
const CENT_MICROS = 10_000;

const KINDS: ReadonlySet<string> = new Set([
  'campaignBudgetOperation',
  'campaignOperation',
  'campaignCriterionOperation',
  'sharedSetOperation',
  'sharedCriterionOperation',
  'campaignSharedSetOperation',
  'adGroupOperation',
  'adGroupCriterionOperation',
  'adGroupAdOperation',
  'assetOperation',
  'campaignAssetOperation',
  'conversionActionOperation',
  'adOperation',
]);
const REMOVABLE: ReadonlySet<string> = new Set(['campaignCriterionOperation', 'sharedCriterionOperation']);
/** The one field of a campaign an update may change besides its status: Maximize clicks' bid ceiling. */
export const CEILING_MASK = 'targetSpend.cpcBidCeilingMicros';
/** What an ad's update may change: its responsive search ad's texts, both lists whole. */
export const AD_TEXTS_MASK = 'responsiveSearchAd.headlines,responsiveSearchAd.descriptions';
const HEADLINE_PINS: ReadonlySet<string> = new Set(['HEADLINE_1', 'HEADLINE_2', 'HEADLINE_3']);
const DESCRIPTION_PINS: ReadonlySet<string> = new Set(['DESCRIPTION_1', 'DESCRIPTION_2']);
/** Kinds whose update may change the status alone. */
const STATUS_UPDATES: ReadonlySet<string> = new Set(['adGroupOperation', 'adGroupCriterionOperation']);

function refuse(message: string): never {
  throw new GoogleAdsCliError('CHANGE_REFUSED', message, 'A fault in the CLI, not in the account: nothing was sent.');
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** A responsive search ad's headlines or descriptions: `min` to `max` texts of at most `chars` characters, pinned only to `pins`. */
function adTextsWithin(value: unknown, min: number, max: number, chars: number, pins: ReadonlySet<string>, what: string, n: number): void {
  if (!Array.isArray(value) || value.length < min || value.length > max) refuse(`Operation ${n} gives an ad other than ${min} to ${max} ${what}.`);
  for (const item of value) {
    if (!isRecord(item) || Object.keys(item).some((key) => key !== 'text' && key !== 'pinnedField')) refuse(`Operation ${n} gives an ad ${what} that are more than a text and a pin.`);
    const text = item.text;
    // eslint-disable-next-line no-control-regex
    if (typeof text !== 'string' || text.trim() === '' || [...text].length > chars || /[\u0000-\u001f\u007f-\u009f]/.test(text)) refuse(`Operation ${n} gives an ad ${what} that are not texts of 1 to ${chars} characters.`);
    if (item.pinnedField !== undefined && (typeof item.pinnedField !== 'string' || !pins.has(item.pinnedField))) refuse(`Operation ${n} pins one of an ad's ${what} where it cannot go.`);
  }
}

function microsWithin(value: unknown, maxCents: number, what: string, n: number): void {
  if (typeof value !== 'string' || !/^\d{1,12}$/.test(value)) refuse(`Operation ${n} gives ${what} that is not a whole number of micros.`);
  const micros = Number(value);
  if (micros <= 0 || micros > maxCents * CENT_MICROS) refuse(`Operation ${n} sets ${what} outside 0 to ${amountText(maxCents)} in the account's currency.`);
  if (micros % CENT_MICROS !== 0) refuse(`Operation ${n} sets ${what} that is not a whole number of cents.`);
}

/** Every string in `value` that names an account's resource. */
function resourceNames(value: unknown, into: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value.startsWith('customers/')) into.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) resourceNames(item, into);
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) resourceNames(item, into);
  }
  return into;
}

export function checkOperations(operations: readonly Operation[], customerId: string, limits: Limits): void {
  if (operations.length === 0 || operations.length > MAX_OPERATIONS) refuse(`A change is 1 to ${MAX_OPERATIONS} operations; this one is ${operations.length}.`);
  operations.forEach((operation, index) => {
    const n = index + 1;
    const keys = Object.keys(operation);
    const kind = keys[0];
    if (keys.length !== 1 || kind === undefined || !KINDS.has(kind)) refuse(`Operation ${n} is of no kind this CLI may send.`);
    const body = operation[kind];
    if (!isRecord(body)) refuse(`Operation ${n} has no body.`);
    const verbs = Object.keys(body).filter((key) => key !== 'updateMask');
    const verb = verbs[0];
    if (verbs.length !== 1 || (verb !== 'create' && verb !== 'update' && verb !== 'remove')) refuse(`Operation ${n} must create, update or remove one thing.`);

    if (verb === 'remove') {
      if (!REMOVABLE.has(kind)) refuse(`Operation ${n} removes something other than a negative keyword.`);
      if (typeof body.remove !== 'string') refuse(`Operation ${n} names nothing to remove.`);
      return;
    }
    const resource = body[verb];
    if (!isRecord(resource)) refuse(`Operation ${n} has nothing to ${verb}.`);
    const mask = body.updateMask;
    if (verb === 'create' && mask !== undefined) refuse(`Operation ${n} creates with an update mask.`);
    if (verb === 'update' && typeof resource.resourceName !== 'string') refuse(`Operation ${n} updates nothing it names.`);

    if (kind === 'campaignOperation') {
      if (verb === 'update' && mask === CEILING_MASK) {
        const spend = resource.targetSpend;
        if (Object.keys(resource).sort().join(',') !== 'resourceName,targetSpend' || !isRecord(spend) || Object.keys(spend).join(',') !== 'cpcBidCeilingMicros') {
          refuse(`Operation ${n} changes a campaign beyond its bid ceiling.`);
        }
        microsWithin(spend.cpcBidCeilingMicros, limits.maxCpcCents, 'a bid ceiling', n);
        return;
      }
      if (resource.status !== 'PAUSED') {
        refuse(`Operation ${n} would leave a campaign switched on. A campaign is created paused, and switching one on is the owner's, in Google Ads.`);
      }
      if (verb === 'update' && mask !== 'status') refuse(`Operation ${n} changes a campaign beyond its status.`);
      if (verb === 'create') {
        const ceiling = isRecord(resource.targetSpend) ? resource.targetSpend.cpcBidCeilingMicros : undefined;
        microsWithin(ceiling, limits.maxCpcCents, 'a bid ceiling', n);
      }
      return;
    }
    if (kind === 'adOperation') {
      if (verb !== 'update' || mask !== AD_TEXTS_MASK) refuse(`Operation ${n} does to an ad more than change its texts.`);
      if (typeof resource.resourceName !== 'string' || !/^customers\/\d{1,20}\/ads\/\d{1,20}$/.test(resource.resourceName)) refuse(`Operation ${n} names no ad.`);
      const rsa = resource.responsiveSearchAd;
      if (Object.keys(resource).sort().join(',') !== 'resourceName,responsiveSearchAd' || !isRecord(rsa) || Object.keys(rsa).sort().join(',') !== 'descriptions,headlines') {
        refuse(`Operation ${n} changes an ad beyond its headlines and descriptions.`);
      }
      adTextsWithin(rsa.headlines, 3, 15, 30, HEADLINE_PINS, 'headlines', n);
      adTextsWithin(rsa.descriptions, 2, 4, 90, DESCRIPTION_PINS, 'descriptions', n);
      return;
    }
    if (kind === 'campaignBudgetOperation') {
      if (verb === 'update' && mask !== 'amountMicros') refuse(`Operation ${n} changes a budget beyond its amount.`);
      if ('totalAmountMicros' in resource) refuse(`Operation ${n} sets a total budget, which this CLI does not.`);
      microsWithin(resource.amountMicros, limits.maxDailyBudgetCents, 'a daily budget', n);
      return;
    }
    if (verb === 'update' && kind === 'adGroupCriterionOperation' && mask === 'finalUrls') {
      // A keyword's own landing page: one address on the site, or none (the ad's own then).
      if (Object.keys(resource).sort().join(',') !== 'finalUrls,resourceName') refuse(`Operation ${n} changes a keyword beyond its final URL.`);
      const urls = resource.finalUrls;
      if (!Array.isArray(urls) || urls.length > 1) refuse(`Operation ${n} gives a keyword other than one final URL or none.`);
      for (const address of urls) {
        if (typeof address !== 'string' || !address.startsWith(limits.site) || address.length > 2048 || /\s/.test(address)) refuse(`Operation ${n} sends a keyword to an address off ${limits.site}.`);
      }
      return;
    }
    if (verb === 'update') {
      if (!STATUS_UPDATES.has(kind)) refuse(`Operation ${n} updates a kind of thing this CLI only creates.`);
      if (mask !== 'status' || (resource.status !== 'ENABLED' && resource.status !== 'PAUSED')) refuse(`Operation ${n} changes more than a status.`);
    }
  });
  for (const name of resourceNames(operations)) {
    if (!name.startsWith(`customers/${customerId}/`)) refuse('A change names a resource of another account.');
  }
}

/** The code the owner approves: the same for the same change, byte for byte, and for no other. */
export function changeCode(operations: readonly Operation[]): string {
  return createHash('sha256').update(JSON.stringify(operations)).digest('hex').slice(0, 12);
}

/** An amount as a person types it ("10", "12.5", "0.80") in whole cents, or null. */
export function centsOf(text: string): number | null {
  const match = /^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (match === null) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

export const microsOf = (cents: number): string => String(cents * CENT_MICROS);
export const centsText = (cents: number): string => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
/** A limit as the config writes it: `100` for whole units, `2.50` otherwise. */
export const amountText = (cents: number): string => (cents % 100 === 0 ? String(cents / 100) : centsText(cents));
