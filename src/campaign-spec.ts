import { amountText, centsOf, centsText, microsOf, type Operation } from './changes.js';
import { CONFIG_FILE, type Config } from './config.js';
import { GoogleAdsCliError } from './errors.js';

/**
 * A Search campaign as a file in the config's `campaignDir`, which
 * `create-campaign` turns into one transaction: the budget, the campaign
 * (paused), its location and schedule, a shared negative list, the ad groups
 * with their keywords and one responsive search ad each, and the sitelinks,
 * callouts and structured snippet.
 *
 * Every text is checked against Google's limits here, counted in characters
 * (a Lithuanian letter is one), so that the dry run shows only what Google
 * will take. The file is the owner's to approve: what is in it is what is
 * sent, and nothing in it can switch the campaign on.
 *
 * Every address in it is on the config's `site`, and its amounts are within
 * the config's limits.
 *
 * A keyword may carry a question of its own (`{ "text": …, "question": … }`),
 * where the config names a `questionUrl`: a click on an ad it brought opens
 * that address with the question appended (`questionUrl`), where the ad's own
 * address would put the ad group's. Google never tells the site what was
 * searched, only which keyword matched, so the question is the keyword's,
 * written for it in the file.
 *
 * Or a keyword may open a page of the site instead (`{ "text": …, "url": … }`),
 * where the site has a page that answers it better than the ad's own. A
 * keyword gives a question or a page, never both (`keywordUrl`).
 */

const QUESTION_CHARS = 200;

/** What a campaign file is held to: the config's site, its limits and its question address. */
export type SpecRules = Pick<Config, 'site' | 'displayHost' | 'maxDailyBudgetCents' | 'maxCpcCents' | 'questionUrl'>;

/** The paths `--file` may name: a JSON file directly in the config's `campaignDir`. */
export function specPath(campaignDir: string): RegExp {
  return new RegExp(`^${campaignDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[a-z0-9][a-z0-9-]{0,80}\\.json$`);
}

export type MatchType = 'PHRASE' | 'EXACT' | 'BROAD';
const MATCH_KEYS: Readonly<Record<string, MatchType>> = { phrase: 'PHRASE', exact: 'EXACT', broad: 'BROAD' };
const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'] as const;
type Day = (typeof DAYS)[number];

export interface Keyword {
  readonly text: string;
  readonly match: MatchType;
  /** The question a click on this keyword's ad opens the config's `questionUrl` with; null for a page of its own or the ad's. */
  readonly question: string | null;
  /** The page of the site a click on this keyword's ad opens; null for its question or the ad's own page. */
  readonly url: string | null;
}

/** The config's question address with `question` appended. */
export function questionUrl(prefix: string, question: string): string {
  return `${prefix}${encodeURIComponent(question)}`;
}

/** The landing page the file gives a keyword: its page, or its question's, or null for the ad's own page. */
export function keywordUrl(spec: Pick<CampaignSpec, 'questionUrl'>, keyword: Keyword): string | null {
  if (keyword.url !== null) return keyword.url;
  if (keyword.question === null) return null;
  if (spec.questionUrl === null) specError('A keyword gives a question, and the config names no questionUrl.');
  return questionUrl(spec.questionUrl, keyword.question);
}

export interface Headline {
  readonly text: string;
  readonly pin: 1 | 2 | 3 | null;
}

export interface AdGroupSpec {
  readonly name: string;
  readonly finalUrl: string;
  readonly finalUrlSuffix: string;
  readonly path1: string;
  readonly path2: string;
  readonly keywords: readonly Keyword[];
  readonly headlines: readonly Headline[];
  readonly descriptions: readonly string[];
}

export interface CampaignSpec {
  /** The config's, which the file was read under: where a keyword's question goes, and the host of the display path. */
  readonly questionUrl: string | null;
  readonly displayHost: string;
  readonly name: string;
  readonly currency: string;
  readonly dailyBudgetCents: number;
  readonly maxCpcCents: number;
  readonly location: string;
  readonly days: readonly Day[];
  readonly fromHour: number;
  readonly toHour: number;
  readonly finalUrlSuffix: string;
  readonly negativeListName: string;
  readonly negatives: readonly Keyword[];
  readonly adGroups: readonly AdGroupSpec[];
  readonly sitelinks: ReadonlyArray<{ readonly text: string; readonly line1: string; readonly line2: string; readonly url: string }>;
  readonly callouts: readonly string[];
  readonly snippet: { readonly header: string; readonly values: readonly string[] } | null;
}

function specError(message: string): never {
  throw new GoogleAdsCliError('SPEC_INVALID', message, 'Fix the campaign file and run the dry run again.');
}

const length = (text: string): number => [...text].length;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function only(record: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(record)) if (!allowed.includes(key)) specError(`${where} has an unknown field "${key.slice(0, 40)}".`);
}

/** A text of 1 to `max` characters, on one line, without the characters Google refuses in an ad. */
function text(value: unknown, max: number, where: string): string {
  if (typeof value !== 'string') specError(`${where} must be a text.`);
  const trimmed = value.trim();
  if (trimmed !== value || trimmed === '') specError(`${where} is empty or starts or ends with a space.`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) specError(`${where} holds a control character.`);
  if (length(value) > max) specError(`${where} is ${length(value)} characters; Google takes at most ${max}: "${value}".`);
  return value;
}

function texts(value: unknown, max: number, where: string, min: number, maxCount: number): string[] {
  if (!Array.isArray(value)) specError(`${where} must be a list.`);
  if (value.length < min || value.length > maxCount) specError(`${where} must have ${min} to ${maxCount} entries; it has ${value.length}.`);
  const list = value.map((item, index) => text(item, max, `${where} ${index + 1}`));
  const seen = new Set<string>();
  for (const item of list) {
    if (seen.has(item.toLowerCase())) specError(`${where} names "${item}" twice.`);
    seen.add(item.toLowerCase());
  }
  return list;
}

function url(value: unknown, where: string, site: string): string {
  const address = text(value, 2048, where);
  if (!address.startsWith(site) || /\s/.test(address)) specError(`${where} must be an address on ${site}.`);
  return address;
}

function suffix(value: unknown, where: string): string {
  const query = text(value, 500, where);
  if (!/^[A-Za-z0-9_=&{}.%-]+$/.test(query)) specError(`${where} must be a query string (utm_source=…&utm_term={keyword}).`);
  return query;
}

function money(value: unknown, maxCents: number, where: string): number {
  const cents = typeof value === 'string' ? centsOf(value) : null;
  if (cents === null || cents <= 0 || cents > maxCents) specError(`${where} must be an amount such as "10.00", above 0 and at most ${amountText(maxCents)}.`);
  return cents;
}

/** A keyword's question: one line, at most `QUESTION_CHARS` characters, ending in a question mark. */
function question(value: unknown, where: string): string {
  const asked = text(value, QUESTION_CHARS, where);
  if (!asked.endsWith('?')) specError(`${where} must be a question, ending in "?": "${asked}".`);
  return asked;
}

/**
 * `{ "phrase": [...], "exact": [...], "broad": [...] }`, at least one keyword.
 * An entry is the keyword's text, or, where `rules` is given (an ad group's keywords), `{ "text": …, "question": … }`
 * or `{ "text": …, "url": … }`.
 */
function keywords(value: unknown, where: string, maxCount: number, rules: SpecRules | null): Keyword[] {
  if (!isRecord(value)) specError(`${where} must be { "phrase": [...], "exact": [...] }.`);
  only(value, Object.keys(MATCH_KEYS), where);
  const list: Keyword[] = [];
  for (const [key, match] of Object.entries(MATCH_KEYS)) {
    const entries = value[key];
    if (entries === undefined) continue;
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > maxCount) specError(`${where} ${key} must be a list of 1 to ${maxCount} keywords.`);
    const seen = new Set<string>();
    entries.forEach((entry: unknown, index: number) => {
      const at = `${where} ${key} ${index + 1}`;
      let asked: string | null = null;
      let page: string | null = null;
      let given: unknown = entry;
      if (isRecord(entry)) {
        if (rules === null) specError(`${at} must be a text: a negative keyword has no question.`);
        only(entry, ['text', 'question', 'url'], at);
        given = entry.text;
        if (entry.url === undefined) {
          if (rules.questionUrl === null) specError(`${at} gives a question, and this repository's ${CONFIG_FILE} names no questionUrl to send it to.`);
          asked = question(entry.question, `${at} question`);
        } else if (entry.question === undefined) page = url(entry.url, `${at} url`, rules.site);
        else specError(`${at} gives both a question and a url: a keyword opens one of them.`);
      }
      const item = text(given, 80, at);
      if (item.split(/\s+/).length > 10) specError(`${where}: "${item}" has more than 10 words.`);
      if (/["[\]]/.test(item)) specError(`${where}: "${item}" carries match punctuation; the list it is in gives its match type.`);
      if (seen.has(item.toLowerCase())) specError(`${where} ${key} names "${item}" twice.`);
      seen.add(item.toLowerCase());
      list.push({ text: item, match, question: asked, url: page });
    });
  }
  if (list.length === 0 || list.length > maxCount) specError(`${where} must have 1 to ${maxCount} keywords.`);
  return list;
}

function headlines(value: unknown, where: string): Headline[] {
  if (!Array.isArray(value)) specError(`${where} must be a list.`);
  return value.map((item, index) => {
    const at = `${where} ${index + 1}`;
    if (typeof item === 'string') return { text: text(item, 30, at), pin: null };
    if (!isRecord(item)) specError(`${at} must be a text or { "text": …, "pin": 1 }.`);
    only(item, ['text', 'pin'], at);
    if (item.pin !== 1 && item.pin !== 2 && item.pin !== 3) specError(`${at}: pin must be 1, 2 or 3.`);
    return { text: text(item.text, 30, at), pin: item.pin };
  });
}

function hour(value: unknown, min: number, max: number, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) specError(`${where} must be a whole hour from ${min} to ${max}.`);
  return value;
}

export function parseCampaignSpec(source: string, rules: SpecRules): CampaignSpec {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch {
    specError('The campaign file is not valid JSON.');
  }
  if (!isRecord(raw)) specError('The campaign file must be one JSON object.');
  only(
    raw,
    ['note', 'name', 'currency', 'dailyBudget', 'maxCpc', 'location', 'schedule', 'finalUrlSuffix', 'negativeList', 'sharedHeadlines', 'sharedDescriptions', 'adGroups', 'sitelinks', 'callouts', 'snippet'],
    'The campaign file',
  );

  const name = text(raw.name, 120, 'name');
  const currency = text(raw.currency, 3, 'currency');
  if (!/^[A-Z]{3}$/.test(currency)) specError('currency must be a code such as EUR.');
  const location = text(raw.location, 60, 'location');
  if (!/^geoTargetConstants\/\d{1,12}$/.test(location)) specError('location must be a geo target constant, such as geoTargetConstants/2440 (Lithuania).');

  if (!isRecord(raw.schedule)) specError('schedule must be { "days": [...], "fromHour": 7, "toHour": 20 }.');
  only(raw.schedule, ['days', 'fromHour', 'toHour'], 'schedule');
  const days = texts(raw.schedule.days, 9, 'schedule days', 1, 7).map((day) => {
    if (!(DAYS as readonly string[]).includes(day)) specError(`schedule days: "${day}" is not one of ${DAYS.join(', ')}.`);
    return day as Day;
  });
  const fromHour = hour(raw.schedule.fromHour, 0, 23, 'schedule fromHour');
  const toHour = hour(raw.schedule.toHour, 1, 24, 'schedule toHour');
  if (toHour <= fromHour) specError('schedule toHour must come after fromHour.');

  if (!isRecord(raw.negativeList)) specError('negativeList must be { "name": …, "keywords": {…} }.');
  only(raw.negativeList, ['name', 'keywords'], 'negativeList');

  const sharedHeadlines = headlines(raw.sharedHeadlines, 'sharedHeadlines');
  const sharedDescriptions = texts(raw.sharedDescriptions, 90, 'sharedDescriptions', 0, 3);

  if (!Array.isArray(raw.adGroups) || raw.adGroups.length < 1 || raw.adGroups.length > 20) specError('adGroups must be a list of 1 to 20 ad groups.');
  const groupNames = new Set<string>();
  const adGroups = raw.adGroups.map((value: unknown, index: number): AdGroupSpec => {
    const where = `adGroups ${index + 1}`;
    if (!isRecord(value)) specError(`${where} must be an object.`);
    only(value, ['name', 'finalUrl', 'finalUrlSuffix', 'path1', 'path2', 'keywords', 'headlines', 'description'], where);
    const groupName = text(value.name, 100, `${where} name`);
    if (groupNames.has(groupName)) specError(`Two ad groups are named "${groupName}".`);
    groupNames.add(groupName);
    const path1 = text(value.path1, 15, `${where} path1`);
    const path2 = text(value.path2, 15, `${where} path2`);
    if (/[\s/]/.test(path1 + path2)) specError(`${where}: a path holds no space or slash.`);
    const all = [...sharedHeadlines, ...headlines(value.headlines, `${where} headlines`)];
    if (all.length < 3 || all.length > 15) specError(`${where}: an ad takes 3 to 15 headlines, the shared ones included; it has ${all.length}.`);
    const seen = new Set<string>();
    for (const headline of all) {
      if (seen.has(headline.text.toLowerCase())) specError(`${where}: the headline "${headline.text}" is there twice.`);
      seen.add(headline.text.toLowerCase());
    }
    const descriptions = [text(value.description, 90, `${where} description`), ...sharedDescriptions];
    if (descriptions.length < 2 || descriptions.length > 4) specError(`${where}: an ad takes 2 to 4 descriptions, the shared ones included.`);
    return {
      name: groupName,
      finalUrl: url(value.finalUrl, `${where} finalUrl`, rules.site),
      finalUrlSuffix: suffix(value.finalUrlSuffix, `${where} finalUrlSuffix`),
      path1,
      path2,
      keywords: keywords(value.keywords, `${where} keywords`, 100, rules),
      headlines: all,
      descriptions,
    };
  });

  if (!Array.isArray(raw.sitelinks) || raw.sitelinks.length > 20) specError('sitelinks must be a list of at most 20.');
  const sitelinks = raw.sitelinks.map((value: unknown, index: number) => {
    const where = `sitelinks ${index + 1}`;
    if (!isRecord(value)) specError(`${where} must be { "text", "line1", "line2", "url" }.`);
    only(value, ['text', 'line1', 'line2', 'url'], where);
    return { text: text(value.text, 25, `${where} text`), line1: text(value.line1, 35, `${where} line1`), line2: text(value.line2, 35, `${where} line2`), url: url(value.url, `${where} url`, rules.site) };
  });

  let snippet: CampaignSpec['snippet'] = null;
  if (raw.snippet !== undefined) {
    if (!isRecord(raw.snippet)) specError('snippet must be { "header": …, "values": [...] }.');
    only(raw.snippet, ['header', 'values'], 'snippet');
    snippet = { header: text(raw.snippet.header, 40, 'snippet header'), values: texts(raw.snippet.values, 25, 'snippet values', 3, 10) };
  }

  return {
    questionUrl: rules.questionUrl,
    displayHost: rules.displayHost,
    name,
    currency,
    dailyBudgetCents: money(raw.dailyBudget, rules.maxDailyBudgetCents, 'dailyBudget'),
    maxCpcCents: money(raw.maxCpc, rules.maxCpcCents, 'maxCpc'),
    location,
    days,
    fromHour,
    toHour,
    finalUrlSuffix: suffix(raw.finalUrlSuffix, 'finalUrlSuffix'),
    negativeListName: text(raw.negativeList.name, 120, 'negativeList name'),
    negatives: keywords(raw.negativeList.keywords, 'negativeList keywords', 1000, null),
    adGroups,
    sitelinks,
    callouts: raw.callouts === undefined ? [] : texts(raw.callouts, 25, 'callouts', 0, 20),
    snippet,
  };
}

const PIN = { 1: 'HEADLINE_1', 2: 'HEADLINE_2', 3: 'HEADLINE_3' } as const;

/** One text of a responsive search ad as the API takes it. */
export interface AdText {
  readonly text: string;
  readonly pinnedField?: string;
}

/** An ad group's responsive search ad texts, as `create-campaign` creates them and `ad-texts` puts them on the ad. */
export function adTextsOf(group: AdGroupSpec): { headlines: AdText[]; descriptions: AdText[] } {
  return {
    headlines: group.headlines.map((headline) => (headline.pin === null ? { text: headline.text } : { text: headline.text, pinnedField: PIN[headline.pin] })),
    descriptions: group.descriptions.map((description) => ({ text: description })),
  };
}

/** The whole campaign as one transaction, parents before what names them, each kind together. */
export function campaignOperations(spec: CampaignSpec, customerId: string): Operation[] {
  let next = 0;
  const temporary = (collection: string): string => `customers/${customerId}/${collection}/${(next -= 1)}`;
  const budget = temporary('campaignBudgets');
  const campaign = temporary('campaigns');
  const negativeList = temporary('sharedSets');
  const groups = spec.adGroups.map(() => temporary('adGroups'));
  const sitelinkAssets = spec.sitelinks.map(() => temporary('assets'));
  const calloutAssets = spec.callouts.map(() => temporary('assets'));
  const snippetAsset = spec.snippet === null ? null : temporary('assets');

  const operations: Operation[] = [
    {
      campaignBudgetOperation: {
        create: { resourceName: budget, name: `${spec.name} (biudžetas)`, amountMicros: microsOf(spec.dailyBudgetCents), deliveryMethod: 'STANDARD', explicitlyShared: false },
      },
    },
    {
      campaignOperation: {
        create: {
          resourceName: campaign,
          name: spec.name,
          status: 'PAUSED',
          advertisingChannelType: 'SEARCH',
          campaignBudget: budget,
          targetSpend: { cpcBidCeilingMicros: microsOf(spec.maxCpcCents) },
          networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false, targetPartnerSearchNetwork: false },
          geoTargetTypeSetting: { positiveGeoTargetType: 'PRESENCE' },
          containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
          finalUrlSuffix: spec.finalUrlSuffix,
          aiMaxSetting: { enableAiMax: false },
          assetAutomationSettings: [
            { assetAutomationType: 'TEXT_ASSET_AUTOMATION', assetAutomationStatus: 'OPTED_OUT' },
            { assetAutomationType: 'FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION', assetAutomationStatus: 'OPTED_OUT' },
          ],
        },
      },
    },
    { campaignCriterionOperation: { create: { campaign, location: { geoTargetConstant: spec.location } } } },
    ...spec.days.map((dayOfWeek) => ({
      campaignCriterionOperation: { create: { campaign, adSchedule: { dayOfWeek, startHour: spec.fromHour, startMinute: 'ZERO', endHour: spec.toHour, endMinute: 'ZERO' } } },
    })),
    { sharedSetOperation: { create: { resourceName: negativeList, name: spec.negativeListName, type: 'NEGATIVE_KEYWORDS' } } },
    ...spec.negatives.map((keyword) => ({ sharedCriterionOperation: { create: { sharedSet: negativeList, keyword: { text: keyword.text, matchType: keyword.match } } } })),
    { campaignSharedSetOperation: { create: { campaign, sharedSet: negativeList } } },
    ...spec.adGroups.map((group, index) => ({
      adGroupOperation: { create: { resourceName: groups[index], name: group.name, campaign, status: 'ENABLED', type: 'SEARCH_STANDARD', finalUrlSuffix: group.finalUrlSuffix } },
    })),
    ...spec.adGroups.flatMap((group, index) =>
      group.keywords.map((keyword) => {
        const landing = keywordUrl(spec, keyword);
        return {
          adGroupCriterionOperation: {
            create: {
              adGroup: groups[index],
              status: 'ENABLED',
              keyword: { text: keyword.text, matchType: keyword.match },
              ...(landing === null ? {} : { finalUrls: [landing] }),
            },
          },
        };
      }),
    ),
    ...spec.adGroups.map((group, index) => ({
      adGroupAdOperation: {
        create: {
          adGroup: groups[index],
          status: 'ENABLED',
          ad: {
            finalUrls: [group.finalUrl],
            responsiveSearchAd: {
              ...adTextsOf(group),
              path1: group.path1,
              path2: group.path2,
            },
          },
        },
      },
    })),
    ...spec.sitelinks.map((link, index) => ({
      assetOperation: { create: { resourceName: sitelinkAssets[index], finalUrls: [link.url], sitelinkAsset: { linkText: link.text, description1: link.line1, description2: link.line2 } } },
    })),
    ...spec.callouts.map((callout, index) => ({ assetOperation: { create: { resourceName: calloutAssets[index], calloutAsset: { calloutText: callout } } } })),
    ...(spec.snippet === null || snippetAsset === null ? [] : [{ assetOperation: { create: { resourceName: snippetAsset, structuredSnippetAsset: { header: spec.snippet.header, values: spec.snippet.values } } } }]),
    ...sitelinkAssets.map((asset) => ({ campaignAssetOperation: { create: { campaign, asset, fieldType: 'SITELINK' } } })),
    ...calloutAssets.map((asset) => ({ campaignAssetOperation: { create: { campaign, asset, fieldType: 'CALLOUT' } } })),
    ...(snippetAsset === null ? [] : [{ campaignAssetOperation: { create: { campaign, asset: snippetAsset, fieldType: 'STRUCTURED_SNIPPET' } } }]),
  ];
  return operations;
}

export const quoted = (keyword: Pick<Keyword, 'text' | 'match'>): string => (keyword.match === 'PHRASE' ? `"${keyword.text}"` : keyword.match === 'EXACT' ? `[${keyword.text}]` : keyword.text);
const hh = (hour: number): string => `${String(hour).padStart(2, '0')}:00`;

/** What the dry run prints: every setting and every text that would be sent. */
export function campaignSummary(spec: CampaignSpec, timeZone: string): string[] {
  const line = (label: string, value: string): string => `${label.padEnd(16)} ${value}`;
  const lines = [
    line('Change', `create the campaign "${spec.name}", PAUSED: nothing shows until the owner switches it on in Google Ads`),
    line('Budget', `${centsText(spec.dailyBudgetCents)} ${spec.currency} a day (Google may spend up to twice that on a day, and 30.4 times it in a month)`),
    line('Bidding', `Maximize clicks, at most ${centsText(spec.maxCpcCents)} ${spec.currency} a click`),
    line('Networks', 'Google Search only: no search partners, no Display'),
    line('Location', `${spec.location}, presence: people in or regularly in it`),
    line('Language', 'not set: Google does not let a Search campaign target a language'),
    line('Schedule', `${spec.days.join(', ')}, ${hh(spec.fromHour)} to ${hh(spec.toHour)} (${timeZone}, the account's time zone)`),
    line('Automation', 'AI Max off; automatically created text and final URL expansion off'),
    line('URL suffix', spec.finalUrlSuffix),
    line('Negative list', `"${spec.negativeListName}", ${spec.negatives.length} keywords: ${spec.negatives.map(quoted).join(' ')}`),
  ];
  for (const group of spec.adGroups) {
    lines.push('');
    lines.push(line('Ad group', `${group.name}, ${group.keywords.length} keywords, one responsive search ad`));
    lines.push(line('  Keywords', group.keywords.map(quoted).join(' ')));
    lines.push(line('  Final URL', group.finalUrl));
    group.keywords
      .filter((keyword) => keyword.question !== null)
      .forEach((keyword, index) => lines.push(line(index === 0 ? '  Questions' : '', `${quoted(keyword)} -> ${keyword.question}`)));
    group.keywords
      .filter((keyword) => keyword.url !== null)
      .forEach((keyword, index) => lines.push(line(index === 0 ? '  Pages' : '', `${quoted(keyword)} -> ${keyword.url}`)));
    lines.push(line('  URL suffix', group.finalUrlSuffix));
    lines.push(line('  Display path', `${spec.displayHost}/${group.path1}/${group.path2}`));
    group.headlines.forEach((headline, index) => lines.push(line(index === 0 ? '  Headlines' : '', `${headline.pin === null ? '   ' : `[${headline.pin}]`} ${headline.text} (${length(headline.text)})`)));
    group.descriptions.forEach((description, index) => lines.push(line(index === 0 ? '  Descriptions' : '', `${description} (${length(description)})`)));
  }
  lines.push('');
  for (const link of spec.sitelinks) lines.push(line('Sitelink', `${link.text} | ${link.line1} | ${link.line2} -> ${link.url}`));
  if (spec.callouts.length > 0) lines.push(line('Callouts', spec.callouts.join(' · ')));
  if (spec.snippet !== null) lines.push(line('Snippet', `${spec.snippet.header}: ${spec.snippet.values.join(' · ')}`));
  return lines;
}
