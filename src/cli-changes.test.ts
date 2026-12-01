import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ADS_VERSION } from './ads.js';
import { changeCode } from './changes.js';
import {
  ACCESS_TOKEN,
  BUDGET_111,
  CONVERSIONS_FILE,
  CUSTOMER_ID,
  FOREIGN_TOKEN,
  KEYWORD_7012_URL,
  MUTATE_PATH,
  SPEC_FILE,
  adsFailure,
  conversionsText,
  execute,
  isAds,
  questionsSpecText,
  sendJson,
  specText,
  standardGoogle,
  startStandIn,
  type StandIn,
} from './test-support.js';

/**
 * The commands that change the account: each is a dry run that Google checks
 * without making it (`validateOnly`), until `--apply` is given the code its
 * dry run printed. Run against the stand-in, which records every mutate.
 */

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

const run = (args: string[], overrides: Parameters<typeof execute>[2] = {}) => execute(standIn, args, overrides);
const codeIn = (stdout: string): string => /--apply ([0-9a-f]{12})$/m.exec(stdout)?.[1] ?? 'no code printed';
const mutations = () => standIn.mutations();

const CHANGES: string[][] = [
  ['add-negatives', '--campaign', '111', 'darbas', 'buhalterio atlyginimas'],
  ['add-negatives', '--list', '8001', '--match', 'exact', 'pdf'],
  ['remove-negatives', '--campaign', '111', '6001'],
  ['remove-negatives', '--list', '8001', '9101', '9102'],
  ['pause', '--campaign', '111'],
  ['pause', '--ad-group', '5001'],
  ['enable', '--keyword', '5001~7001'],
  ['budget', '--campaign', '111', '12.50'],
  ['bid-ceiling', '--campaign', '111', '1.20'],
  ['create-campaign', '--file', SPEC_FILE],
  ['create-conversions', '--file', CONVERSIONS_FILE],
  ['keyword-urls', '--file', SPEC_FILE],
  ['ad-texts', '--file', SPEC_FILE],
];

describe('every change', () => {
  it.each(CHANGES)('%s is a dry run that Google checks and nothing more, until --apply', async (...args) => {
    const dry = await run(args);
    expect(dry).toMatchObject({ code: 0, stderr: '', thrown: null });
    expect(dry.stdout).toContain('DRY RUN: nothing was changed in Google Ads.');
    expect(mutations()).toHaveLength(1);
    expect(mutations()[0]).toMatchObject({ validateOnly: true, partialFailure: false });
    for (const request of standIn.requests.filter(isAds)) {
      expect(request.headers.authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
      expect(request.body).not.toContain(ACCESS_TOKEN);
      expect(request.path).toMatch(new RegExp(`^/${ADS_VERSION}/customers/${CUSTOMER_ID}/googleAds:(?:search|mutate)$`));
    }
    const code = codeIn(dry.stdout);
    expect(code).toBe(changeCode(mutations()[0]!.operations));

    standIn.requests.length = 0;
    const applied = await run([...args, '--apply', code]);
    expect(applied).toMatchObject({ code: 0, stderr: '', thrown: null });
    // The change itself, once, and no second check: one transaction, all of it or nothing.
    expect(mutations()).toHaveLength(1);
    expect(mutations()[0]).toMatchObject({ validateOnly: false, partialFailure: false });
    expect(changeCode(mutations()[0]!.operations)).toBe(code);
    const count = mutations()[0]!.operations.length;
    expect(applied.stdout).toContain(`APPLYING change ${code}`);
    expect(applied.stdout).toContain(`Google confirmed ${count} of ${count} operations.`);
  });

  it('sends nothing when --apply is given a code that is not the change\'s', async () => {
    const result = await run(['pause', '--campaign', '111', '--apply', '0123456789ab']);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^error: CHANGE_DIFFERS: --apply 0123456789ab is not this change's code \([0-9a-f]{12}\): nothing was sent\.$/m);
    expect(mutations()).toEqual([]);
  });

  it('gives the same change the same code, and another change another code', async () => {
    const first = codeIn((await run(['budget', '--campaign', '111', '12.50'])).stdout);
    const again = codeIn((await run(['budget', '--campaign', '111', '12.50'])).stdout);
    const other = codeIn((await run(['budget', '--campaign', '111', '12.60'])).stdout);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
    // So a code approved for one amount cannot send another.
    standIn.requests.length = 0;
    expect((await run(['budget', '--campaign', '111', '12.60', '--apply', first])).code).toBe(1);
    expect(mutations()).toEqual([]);
  });

  it('reports what Google refuses in the dry run, where it points and the value, and prints no code', async () => {
    standIn.setHandler((request, response) => {
      if (request.path !== MUTATE_PATH) return standardGoogle(request, response);
      const body = adsFailure(400, 'INVALID_ARGUMENT', 'stringLengthError', 'TOO_LONG', 'Too long.') as { error: { details: Array<{ errors: Array<Record<string, unknown>> }> } };
      body.error.details[0]!.errors[0]!.location = { fieldPathElements: [{ fieldName: 'mutate_operations', index: 3 }, { fieldName: 'campaign_operation' }, { fieldName: 'create' }, { fieldName: 'name' }] };
      body.error.details[0]!.errors[0]!.trigger = { stringValue: 'Testo paieška' };
      return sendJson(response, 400, body);
    });
    const result = await run(['create-campaign', '--file', SPEC_FILE]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('stringLengthError TOO_LONG, at mutate_operations[3].campaign_operation.create.name, request Req-abc123): Too long. (value "Testo paieška")');
    expect(result.stdout).not.toContain('--apply');
  });

  it('names the advertising policy a text breaks, and whether it may be submitted for review', async () => {
    standIn.setHandler((request, response) => {
      if (request.path !== MUTATE_PATH) return standardGoogle(request, response);
      const body = adsFailure(400, 'INVALID_ARGUMENT', 'policyViolationError', 'POLICY_ERROR', 'A policy was violated.') as { error: { details: Array<{ errors: Array<Record<string, unknown>> }> } };
      body.error.details[0]!.errors[0]!.details = { policyViolationDetails: { externalPolicyName: 'Personal loans', key: { policyName: 'PERSONAL_LOANS', violatingText: 'avansinis' }, isExemptible: true } };
      return sendJson(response, 400, body);
    });
    const result = await run(['add-negatives', '--campaign', '111', 'darbas']);
    expect(result.stderr).toContain('A policy was violated. Policy: Personal loans (PERSONAL_LOANS) exemptible');
    expect(result.stderr).toContain('hint: Google\'s advertising policies refuse a text of the change.');
  });
});

describe('negative keywords', () => {
  it('adds phrase negatives to a campaign by default, and says which are there already', async () => {
    const result = await run(['add-negatives', '--campaign', '111', 'darbas', 'ufc', ' darbas ']);
    expect(result.stdout).toContain('Change           add 2 negative keywords (PHRASE) to the campaign 111 "Klausk paieška"');
    expect(result.stdout).toContain('Keywords         "darbas" "ufc"');
    expect(mutations()[0]!.operations).toEqual([
      { campaignCriterionOperation: { create: { campaign: `customers/${CUSTOMER_ID}/campaigns/111`, negative: true, keyword: { text: 'darbas', matchType: 'PHRASE' } } } },
      { campaignCriterionOperation: { create: { campaign: `customers/${CUSTOMER_ID}/campaigns/111`, negative: true, keyword: { text: 'ufc', matchType: 'PHRASE' } } } },
    ]);
  });

  it('skips a negative already on the target with the same match type, and sends nothing if none is left', async () => {
    const result = await run(['add-negatives', '--campaign', '111', '--match', 'broad', 'UFC']);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('Nothing to change: UFC is already negative on the campaign 111 "Klausk paieška".');
    expect(mutations()).toEqual([]);
  });

  it('adds to a shared list with the match type asked for', async () => {
    await run(['add-negatives', '--list', '8001', '--match', 'exact', 'pdf', 'kursai']);
    expect(mutations()[0]!.operations).toEqual([
      { sharedCriterionOperation: { create: { sharedSet: `customers/${CUSTOMER_ID}/sharedSets/8001`, keyword: { text: 'pdf', matchType: 'EXACT' } } } },
      { sharedCriterionOperation: { create: { sharedSet: `customers/${CUSTOMER_ID}/sharedSets/8001`, keyword: { text: 'kursai', matchType: 'EXACT' } } } },
    ]);
  });

  it('removes negatives by the ids negatives prints, and refuses an id the target has not', async () => {
    await run(['remove-negatives', '--list', '8001', '9102']);
    expect(mutations()[0]!.operations).toEqual([{ sharedCriterionOperation: { remove: `customers/${CUSTOMER_ID}/sharedCriteria/8001~9102` } }]);
    standIn.requests.length = 0;
    await run(['remove-negatives', '--campaign', '111', '6001']);
    expect(mutations()[0]!.operations).toEqual([{ campaignCriterionOperation: { remove: `customers/${CUSTOMER_ID}/campaignCriteria/111~6001` } }]);
    standIn.requests.length = 0;
    const missing = await run(['remove-negatives', '--campaign', '111', '6999']);
    expect(missing.stderr).toContain('error: NOT_FOUND: Negative keyword 6999 of the campaign 111 "Klausk paieška" is not in the account.');
    expect(mutations()).toEqual([]);
  });

  it.each([
    [['add-negatives', 'darbas'], 'Name exactly one of --campaign <id> and --list <id>'],
    [['add-negatives', '--campaign', '111', '--list', '8001', 'darbas'], 'Name exactly one of --campaign <id> and --list <id>'],
    [['add-negatives', '--campaign', '111'], 'add-negatives takes 1 to 200 keywords'],
    [['add-negatives', '--campaign', '111', '"darbas"'], 'without quotes or brackets'],
    [['add-negatives', '--campaign', '111', 'a b c d e f g h i j k'], 'at most 10 words'],
    [['add-negatives', '--campaign', '111', '--match', 'fuzzy', 'darbas'], '--match is phrase, exact or broad.'],
    [['remove-negatives', '--campaign', '111', 'x1'], 'A criterion id takes an id (digits).'],
  ])('%j is refused: %s', async (args, message) => {
    const result = await run(args);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(mutations()).toEqual([]);
  });

  it('refuses a campaign or a list the account has not', async () => {
    expect((await run(['add-negatives', '--campaign', '999', 'darbas'])).stderr).toContain('error: NOT_FOUND: Campaign 999 is not in the account.');
    expect((await run(['add-negatives', '--list', '8999', 'darbas'])).stderr).toContain('error: NOT_FOUND: Negative keyword list 8999 is not in the account.');
    expect(mutations()).toEqual([]);
  });
});

describe('pause and enable', () => {
  it('pauses a campaign by its status alone', async () => {
    const result = await run(['pause', '--campaign', '111']);
    expect(result.stdout).toContain('Change           pause the campaign 111 "Klausk paieška"');
    expect(result.stdout).toContain('Status           ENABLED -> PAUSED');
    expect(mutations()[0]!.operations).toEqual([{ campaignOperation: { update: { resourceName: `customers/${CUSTOMER_ID}/campaigns/111`, status: 'PAUSED' }, updateMask: 'status' } }]);
  });

  it('never switches a campaign on, and asks Google nothing on the way', async () => {
    const result = await run(['enable', '--campaign', '222']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('error: CAMPAIGN_ENABLE_REFUSED: This CLI never switches a campaign on');
    expect(standIn.requests).toEqual([]);
  });

  it('enables a keyword and pauses an ad group, each by its status alone', async () => {
    await run(['enable', '--keyword', '5001~7001']);
    expect(mutations()[0]!.operations).toEqual([{ adGroupCriterionOperation: { update: { resourceName: `customers/${CUSTOMER_ID}/adGroupCriteria/5001~7001`, status: 'ENABLED' }, updateMask: 'status' } }]);
    standIn.requests.length = 0;
    await run(['pause', '--ad-group', '5001']);
    expect(mutations()[0]!.operations).toEqual([{ adGroupOperation: { update: { resourceName: `customers/${CUSTOMER_ID}/adGroups/5001`, status: 'PAUSED' }, updateMask: 'status' } }]);
  });

  it('sends nothing for a status that is already so', async () => {
    expect((await run(['pause', '--keyword', '5001~7001'])).stdout).toContain('Nothing to change: the keyword "pvm mokėtojas" (5001~7001) of ad group "pvm" is PAUSED already.');
    expect((await run(['enable', '--ad-group', '5001'])).stdout).toContain('Nothing to change: the ad group 5001 "pvm" of "Klausk paieška" is ENABLED already.');
    expect(mutations()).toEqual([]);
  });

  it.each([
    [['pause'], 'Name exactly one of --campaign <id>, --ad-group <id> and --keyword'],
    [['pause', '--campaign', '111', '--ad-group', '5001'], 'Name exactly one of'],
    [['pause', '--keyword', '5001'], '--keyword takes <ad group id>~<criterion id>'],
    [['pause', '--ad-group', '50x'], '--ad-group takes an id (digits).'],
  ])('%j is refused: %s', async (args, message) => {
    const result = await run(args);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(mutations()).toEqual([]);
  });

  it('refuses an ad group or a keyword the account has not', async () => {
    expect((await run(['pause', '--ad-group', '5999'])).stderr).toContain('error: NOT_FOUND: Ad group 5999 is not in the account.');
    expect((await run(['pause', '--keyword', '5001~7999'])).stderr).toContain('error: NOT_FOUND: Keyword 5001~7999 is not in the account.');
    expect(mutations()).toEqual([]);
  });
});

describe('budget', () => {
  it('sets a campaign\'s own daily budget, in whole cents', async () => {
    const result = await run(['budget', '--campaign', '111', '12.5']);
    expect(result.stdout).toContain('Budget           10.00 -> 12.50 EUR a day');
    expect(mutations()[0]!.operations).toEqual([{ campaignBudgetOperation: { update: { resourceName: BUDGET_111, amountMicros: '12500000' }, updateMask: 'amountMicros' } }]);
  });

  it('sends nothing for the amount it is already', async () => {
    expect((await run(['budget', '--campaign', '111', '10'])).stdout).toContain("Nothing to change: campaign 111's daily budget is 10.00 already.");
    expect(mutations()).toEqual([]);
  });

  it('refuses a budget shared with other campaigns', async () => {
    const result = await run(['budget', '--campaign', '222', '6']);
    expect(result.stderr).toContain("error: BUDGET_SHARED: Campaign 222's budget is shared by 2 campaigns");
    expect(mutations()).toEqual([]);
  });

  it.each([
    [['budget', '12'], 'budget takes --campaign <id> and the daily amount'],
    [['budget', '--campaign', '111', '100.01'], 'at most 100'],
    [['budget', '--campaign', '111', '0'], 'above 0'],
    [['budget', '--campaign', '111', '12,50'], 'a number such as 10 or 12.50'],
    [['budget', '--campaign', '111', '1.005'], 'a number such as 10 or 12.50'],
    [['budget', '--campaign', '111'], 'budget takes one amount'],
  ])('%j is refused: %s', async (args, message) => {
    const result = await run(args);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(mutations()).toEqual([]);
  });
});

describe('bid-ceiling', () => {
  it('sets Maximize clicks\' bid ceiling of a campaign, in whole cents, and nothing else of it', async () => {
    const result = await run(['bid-ceiling', '--campaign', '111', '1.2']);
    expect(result.stdout).toContain('Change           the bid ceiling of campaign 111 "Klausk paieška" (ENABLED), Maximize clicks');
    expect(result.stdout).toContain('Ceiling          0.80 -> 1.20 EUR a click (the most it bids; a click often costs less, and the daily budget, 10.00, still caps the day)');
    expect(mutations()[0]!.operations).toEqual([
      { campaignOperation: { update: { resourceName: `customers/${CUSTOMER_ID}/campaigns/111`, targetSpend: { cpcBidCeilingMicros: '1200000' } }, updateMask: 'targetSpend.cpcBidCeilingMicros' } },
    ]);
  });

  it('sends nothing for the ceiling it is already', async () => {
    expect((await run(['bid-ceiling', '--campaign', '111', '0.80'])).stdout).toContain("Nothing to change: campaign 111's bid ceiling is 0.80 already.");
    expect(mutations()).toEqual([]);
  });

  it('refuses a campaign that bids by a portfolio strategy', async () => {
    const result = await run(['bid-ceiling', '--campaign', '222', '1']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('error: BID_STRATEGY_SHARED: Campaign 222 bids by a portfolio strategy');
    expect(mutations()).toEqual([]);
  });

  it('refuses a campaign that does not bid by Maximize clicks', async () => {
    const result = await run(['bid-ceiling', '--campaign', '334', '1']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('error: NOT_MAXIMIZE_CLICKS: Campaign 334 bids by MANUAL_CPC');
    expect(mutations()).toEqual([]);
  });

  it.each([
    [['bid-ceiling', '1.20'], 'bid-ceiling takes --campaign <id> and the most to bid for a click'],
    [['bid-ceiling', '--campaign', '111', '10.01'], 'at most 10'],
    [['bid-ceiling', '--campaign', '111', '0'], 'above 0'],
    [['bid-ceiling', '--campaign', '111', '1,20'], 'a number such as 1 or 1.20'],
    [['bid-ceiling', '--campaign', '111', '1.205'], 'a number such as 1 or 1.20'],
    [['bid-ceiling', '--campaign', '111'], 'bid-ceiling takes one amount'],
    [['bid-ceiling', '--campaign', '111', '1', '2'], 'bid-ceiling takes one amount'],
  ])('%j is refused: %s', async (args, message) => {
    const result = await run(args);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(mutations()).toEqual([]);
  });
});

describe('create-campaign', () => {
  it('prints every setting and text, and sends the whole campaign as one transaction, paused', async () => {
    const result = await run(['create-campaign', '--file', SPEC_FILE]);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    for (const line of [
      'Change           create the campaign "Testo paieška", PAUSED',
      'Budget           10.00 EUR a day',
      'Bidding          Maximize clicks, at most 0.80 EUR a click',
      'Schedule         MONDAY, FRIDAY, 07:00 to 20:00 (Europe/Vilnius',
      'Negative list    "Testo minus žodžiai", 3 keywords: "darbas" "kursai" [ufc]',
      'Ad group         pvm, 3 keywords, one responsive search ad',
      '  Keywords       "pvm tarifai" "pvm mokėtojo registracija" [pvm klasifikatorius]',
      '  Headlines      [1] DI konsultantas apskaitai (25)',
      '                     Kada registruotis PVM? (22)',
      '  Display path   app.jars.lt/klausk/pvm',
      'Sitelink         Mokesčių kalendorius | PVM, GPM ir SAM terminai | Pakeitimai su šaltiniais -> https://app.jars.lt/mokesciu-kalendorius',
      'Snippet          Service catalog: PVM · GPM · Atostogos',
    ]) {
      expect(result.stdout).toContain(line);
    }
    const operations = mutations()[0]!.operations;
    const kinds = operations.map((operation) => Object.keys(operation)[0]);
    expect(kinds).toEqual([
      'campaignBudgetOperation',
      'campaignOperation',
      ...Array<string>(3).fill('campaignCriterionOperation'),
      'sharedSetOperation',
      ...Array<string>(3).fill('sharedCriterionOperation'),
      'campaignSharedSetOperation',
      'adGroupOperation',
      'adGroupOperation',
      ...Array<string>(4).fill('adGroupCriterionOperation'),
      'adGroupAdOperation',
      'adGroupAdOperation',
      ...Array<string>(4).fill('assetOperation'),
      ...Array<string>(4).fill('campaignAssetOperation'),
    ]);
    const campaign = operations[1]!.campaignOperation!.create as Record<string, unknown>;
    expect(campaign).toMatchObject({
      resourceName: `customers/${CUSTOMER_ID}/campaigns/-2`,
      status: 'PAUSED',
      advertisingChannelType: 'SEARCH',
      campaignBudget: `customers/${CUSTOMER_ID}/campaignBudgets/-1`,
      targetSpend: { cpcBidCeilingMicros: '800000' },
      networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false, targetPartnerSearchNetwork: false },
      geoTargetTypeSetting: { positiveGeoTargetType: 'PRESENCE' },
      aiMaxSetting: { enableAiMax: false },
    });
    expect(operations[0]!.campaignBudgetOperation!.create).toMatchObject({ amountMicros: '10000000', explicitlyShared: false });
    expect(operations[3]!.campaignCriterionOperation!.create).toEqual({
      campaign: `customers/${CUSTOMER_ID}/campaigns/-2`,
      adSchedule: { dayOfWeek: 'MONDAY', startHour: 7, startMinute: 'ZERO', endHour: 20, endMinute: 'ZERO' },
    });
    const ad = operations[16]!.adGroupAdOperation!.create as { ad: { responsiveSearchAd: { headlines: unknown[]; descriptions: unknown[]; path1: string; path2: string }; finalUrls: string[] } };
    expect(ad.ad.finalUrls).toEqual(['https://app.jars.lt/klausk?klausimas=Kada%20registruotis%20PVM%3F']);
    expect(ad.ad.responsiveSearchAd.headlines).toEqual([{ text: 'DI konsultantas apskaitai', pinnedField: 'HEADLINE_1' }, { text: 'Atsakymai su šaltiniais' }, { text: 'Kada registruotis PVM?' }]);
    expect(ad.ad.responsiveSearchAd.descriptions).toHaveLength(2);
    // Every temporary id is negative and used once for what it names.
    const temporary = JSON.stringify(operations).match(/"resourceName":"customers\/\d+\/[A-Za-z]+\/-\d+"/g) ?? [];
    expect(new Set(temporary).size).toBe(temporary.length);
  });

  it('says once it is done that the campaign is paused and switching it on is the owner\'s', async () => {
    const code = codeIn((await run(['create-campaign', '--file', SPEC_FILE])).stdout);
    const result = await run(['create-campaign', '--file', SPEC_FILE, '--apply', code]);
    expect(result.stdout).toContain('DONE: the campaign "Testo paieška" was created PAUSED; switching it on is the owner\'s, in Google Ads.');
  });

  it.each([
    ['a campaign of the same name', { name: 'Klausk paieška' }, 'error: CAMPAIGN_EXISTS: A campaign named "Klausk paieška" is in the account already'],
    ['a negative list of the same name', { negativeList: { name: 'Bendri minus žodžiai', keywords: { phrase: ['darbas'] } } }, 'error: LIST_EXISTS'],
    ['amounts in another currency', { currency: 'USD' }, "error: SPEC_INVALID: The file's amounts are in USD, the account's in EUR."],
  ])('refuses %s, sending nothing', async (_name, overrides, message) => {
    const result = await run(['create-campaign', '--file', SPEC_FILE], { files: { [SPEC_FILE]: specText(overrides) } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(message);
    expect(mutations()).toEqual([]);
  });

  it('refuses a path outside marketing/ads/google, and a file that is not there', async () => {
    for (const path of ['../.env.json', 'marketing/ads/google/../../x.json', '/etc/x.json', 'marketing/ads/google/x.md']) {
      const result = await run(['create-campaign', '--file', path]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('create-campaign takes --file marketing/ads/google/<name>.json');
    }
    expect((await run(['create-campaign', '--file', 'marketing/ads/google/missing.json'])).stderr).toContain('error: SPEC_NOT_FOUND: There is no marketing/ads/google/missing.json.');
    expect(standIn.requests).toEqual([]);
  });
});

describe('create-conversions', () => {
  it('prints each action with its goal, and creates them as website actions on the account\'s tag', async () => {
    const result = await run(['create-conversions', '--file', CONVERSIONS_FILE]);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('Conversion       "Bandomoji įmonė": SIGNUP, primary (counted in Conversions, may be bid on), one per ad click');
    expect(result.stdout).toContain('Conversion       "Klausimas konsultantui": ENGAGEMENT, secondary (reported only, never bid on), one per ad click');
    expect(mutations()[0]!.operations).toEqual([
      { conversionActionOperation: { create: { name: 'Bandomoji įmonė', type: 'WEBPAGE', category: 'SIGNUP', status: 'ENABLED', primaryForGoal: true, countingType: 'ONE_PER_CLICK' } } },
      { conversionActionOperation: { create: { name: 'Klausimas konsultantui', type: 'WEBPAGE', category: 'ENGAGEMENT', status: 'ENABLED', primaryForGoal: false, countingType: 'ONE_PER_CLICK' } } },
    ]);
  });

  it('refuses a name the account has already, whatever its case, sending nothing', async () => {
    const files = { [CONVERSIONS_FILE]: conversionsText([{ name: 'klausimas', category: 'ENGAGEMENT', goal: 'secondary', counting: 'ONE_PER_CLICK' }]) };
    const result = await run(['create-conversions', '--file', CONVERSIONS_FILE], { files });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('error: CONVERSION_EXISTS: A conversion action named "klausimas" is in the account already: nothing was sent.');
    expect(mutations()).toEqual([]);
  });

  it('refuses a path outside marketing/ads/google', async () => {
    const result = await run(['create-conversions', '--file', 'marketing/social/x.json']);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('create-conversions takes --file marketing/ads/google/<name>.json');
    expect(standIn.requests).toEqual([]);
  });
});

describe('keyword-urls', () => {
  const C = `customers/${CUSTOMER_ID}`;
  const withQuestions = (questions?: Record<string, string>) => ({ files: { [SPEC_FILE]: questionsSpecText(questions) } });

  it('sends only the keywords whose address differs from the file, each by its final URL alone', async () => {
    const result = await run(['keyword-urls', '--file', SPEC_FILE], withQuestions());
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('Change           the landing page of 2 keywords of campaign 333 "Testo paieška"');
    expect(result.stdout).toContain("Address          https://app.jars.lt/klausk?klausimas=<the question>, or the page the file names; the ad group's URL suffix still follows");
    expect(result.stdout).toContain('Keywords         pvm          "pvm tarifai" -> Kokie PVM tarifai?');
    // A keyword the file gives no question goes back to the ad's own page, and the dry run shows what it opened.
    expect(result.stdout).toContain("                 pvm          [pvm klasifikatorius] -> no question: the ad's own page (was https://app.jars.lt/klausk?klausimas=Senas%3F)");
    // Matched whatever the case Google keeps a keyword's text in; and the account's keyword the file does not name is left alone.
    expect(result.stdout).toContain('Already so       2 keywords');
    expect(mutations()[0]!.operations).toEqual([
      { adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5001~7011`, finalUrls: ['https://app.jars.lt/klausk?klausimas=Kokie%20PVM%20tarifai%3F'] }, updateMask: 'finalUrls' } },
      { adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5001~7013`, finalUrls: [] }, updateMask: 'finalUrls' } },
    ]);
    expect(standIn.queries().some((query) => query.includes('campaign.id = 333'))).toBe(true);
  });

  it('sends a keyword the page of the site the file names for it, in place of the question it opened', async () => {
    const CALCULATOR = 'https://app.jars.lt/darbo-uzmokescio-skaiciuokle';
    const spec = JSON.parse(questionsSpecText()) as { adGroups: Array<{ keywords: Record<string, unknown[]> }> };
    spec.adGroups[0]!.keywords.phrase = spec.adGroups[0]!.keywords.phrase!.map((entry) =>
      (entry as { text: string }).text === 'pvm mokėtojo registracija' ? { text: 'pvm mokėtojo registracija', url: CALCULATOR } : entry,
    );
    const result = await run(['keyword-urls', '--file', SPEC_FILE], { files: { [SPEC_FILE]: JSON.stringify(spec) } });
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('or the page the file names');
    expect(result.stdout).toContain(`"pvm mokėtojo registracija" -> the page ${CALCULATOR} (was ${KEYWORD_7012_URL})`);
    expect(mutations()[0]!.operations).toContainEqual({
      adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5001~7012`, finalUrls: [CALCULATOR] }, updateMask: 'finalUrls' },
    });
  });

  it('sends nothing when every keyword opens what the file says already', async () => {
    standIn.setHandler((request, response) => {
      if (request.path !== MUTATE_PATH && isAds(request) && request.body.includes('ad_group_criterion.final_urls')) {
        return sendJson(response, 200, {
          results: [
            { adGroup: { id: '5001', name: 'pvm' }, adGroupCriterion: { criterionId: '7011', keyword: { text: 'pvm tarifai', matchType: 'PHRASE' }, finalUrls: ['https://app.jars.lt/klausk?klausimas=Kokie%20PVM%20tarifai%3F'] } },
            { adGroup: { id: '5001', name: 'pvm' }, adGroupCriterion: { criterionId: '7012', keyword: { text: 'pvm mokėtojo registracija', matchType: 'PHRASE' }, finalUrls: [KEYWORD_7012_URL] } },
            { adGroup: { id: '5001', name: 'pvm' }, adGroupCriterion: { criterionId: '7013', keyword: { text: 'pvm klasifikatorius', matchType: 'EXACT' } } },
            { adGroup: { id: '5002', name: 'klausimas' }, adGroupCriterion: { criterionId: '7014', keyword: { text: 'klausimas buhalteriui', matchType: 'PHRASE' }, finalUrls: [] } },
          ],
        });
      }
      return standardGoogle(request, response);
    });
    const result = await run(['keyword-urls', '--file', SPEC_FILE], withQuestions());
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('Nothing to change: the 4 keywords of campaign 333 "Testo paieška" open what the file says already.');
    expect(mutations()).toEqual([]);
  });

  it('refuses a file whose keyword the campaign has not, or whose campaign is not there, sending nothing', async () => {
    const spec = JSON.parse(specText()) as { adGroups: Array<Record<string, unknown>> };
    spec.adGroups[1] = { ...spec.adGroups[1], keywords: { phrase: ['klausimas buhalteriui', 'apskaitos klausimai'] } };
    const missing = await run(['keyword-urls', '--file', SPEC_FILE], { files: { [SPEC_FILE]: JSON.stringify(spec) } });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('error: KEYWORD_MISSING: The campaign has no keyword klausimas "apskaitos klausimai": nothing was sent.');

    const elsewhere = await run(['keyword-urls', '--file', SPEC_FILE], { files: { [SPEC_FILE]: specText({ name: 'Kita paieška' }) } });
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.stderr).toContain('error: NOT_FOUND: The campaign "Kita paieška" is not in the account.');
    expect(mutations()).toEqual([]);
  });

  it('prints the address a keyword opened as foreign text, redacted', async () => {
    standIn.setHandler((request, response) => {
      if (request.path !== MUTATE_PATH && isAds(request) && request.body.includes('ad_group_criterion.final_urls')) {
        return sendJson(response, 200, {
          results: [
            { adGroup: { id: '5001', name: 'pvm' }, adGroupCriterion: { criterionId: '7011', keyword: { text: 'pvm tarifai', matchType: 'PHRASE' }, finalUrls: [`https://app.jars.lt/klausk?t=${FOREIGN_TOKEN}`] } },
            { adGroup: { id: '5001', name: 'pvm' }, adGroupCriterion: { criterionId: '7012', keyword: { text: 'pvm mokėtojo registracija', matchType: 'PHRASE' }, finalUrls: [] } },
            { adGroup: { id: '5001', name: 'pvm' }, adGroupCriterion: { criterionId: '7013', keyword: { text: 'pvm klasifikatorius', matchType: 'EXACT' }, finalUrls: [] } },
            { adGroup: { id: '5002', name: 'klausimas' }, adGroupCriterion: { criterionId: '7014', keyword: { text: 'klausimas buhalteriui', matchType: 'PHRASE' }, finalUrls: [] } },
          ],
        });
      }
      return standardGoogle(request, response);
    });
    const result = await run(['keyword-urls', '--file', SPEC_FILE]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('"pvm tarifai" -> no question: the ad\'s own page (was https://app.jars.lt/klausk?t=[REDACTED])');
    expect(result.stdout).not.toContain(FOREIGN_TOKEN.slice(0, 8));
  });
});

describe('ad-texts', () => {
  const C = `customers/${CUSTOMER_ID}`;
  const PVM_TEXTS = {
    headlines: [{ text: 'DI konsultantas apskaitai', pinnedField: 'HEADLINE_1' }, { text: 'Atsakymai su šaltiniais' }, { text: 'Kada registruotis PVM?' }],
    descriptions: [{ text: 'Kada registruotis PVM mokėtoju, kokie tarifai. Atsako DI.' }, { text: 'Atsakymai remiasi JARS žinynu ir teisės aktais.' }],
  };
  /** The test campaign's ads as `ads` gives them, in place of the stand-in's. */
  const answeringAds = (results: unknown[]) =>
    standIn.setHandler((request, response) => {
      if (request.path !== MUTATE_PATH && isAds(request) && request.body.includes('FROM ad_group_ad WHERE campaign.id = 333')) return sendJson(response, 200, { results });
      return standardGoogle(request, response);
    });
  const rsa = (group: [string, string], id: string, texts: { headlines: unknown[]; descriptions: unknown[] }) => ({
    adGroup: { id: group[0], name: group[1] },
    adGroupAd: { status: 'ENABLED', ad: { id, type: 'RESPONSIVE_SEARCH_AD', responsiveSearchAd: texts } },
  });

  it('sends only the ad whose texts differ from the file, its headlines and descriptions whole', async () => {
    const result = await run(['ad-texts', '--file', SPEC_FILE]);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('Change           the texts of 1 ad of campaign 333 "Testo paieška": headlines, their pins, descriptions');
    expect(result.stdout).toContain("Review           an edited ad goes back under Google's review, and may show nothing until it passes");
    // klausimas's ad has the file's texts in another order: the same ad. Its other ad is not a responsive search ad.
    expect(result.stdout).toContain('Already so       1 ad');
    expect(result.stdout).toContain('Ad               pvm, ad 9101 (ENABLED)');
    expect(result.stdout).toContain('  Headlines      [1] DI konsultantas apskaitai (25)');
    expect(result.stdout).toContain('                     Kada registruotis PVM? (22)  (new)');
    expect(result.stdout).toContain('  Removed        Senas pavadinimas');
    expect(mutations()[0]!.operations).toEqual([
      { adOperation: { update: { resourceName: `${C}/ads/9101`, responsiveSearchAd: PVM_TEXTS }, updateMask: 'responsiveSearchAd.headlines,responsiveSearchAd.descriptions' } },
    ]);
  });

  it('sends a pin that moved, and says where it was', async () => {
    const files = { [SPEC_FILE]: specText({ sharedHeadlines: [{ text: 'DI konsultantas apskaitai', pin: 2 }, 'Atsakymai su šaltiniais'] }) };
    const result = await run(['ad-texts', '--file', SPEC_FILE], { files });
    expect(result.stdout).toContain('Change           the texts of 2 ads of campaign 333');
    expect(result.stdout).toContain('  Headlines      [2] DI konsultantas apskaitai (25)  (was pinned [1])');
    const operations = mutations()[0]!.operations as Array<{ adOperation: { update: { resourceName: string; responsiveSearchAd: { headlines: unknown[] } } } }>;
    expect(operations.map((operation) => operation.adOperation.update.resourceName)).toEqual([`${C}/ads/9101`, `${C}/ads/9102`]);
    expect(operations[1]!.adOperation.update.responsiveSearchAd.headlines[0]).toEqual({ text: 'DI konsultantas apskaitai', pinnedField: 'HEADLINE_2' });
  });

  it('sends nothing when every ad has the file\'s texts already', async () => {
    answeringAds([
      rsa(['5001', 'pvm'], '9101', PVM_TEXTS),
      rsa(['5002', 'klausimas'], '9102', {
        headlines: [{ text: 'DI konsultantas apskaitai', pinnedField: 'HEADLINE_1' }, { text: 'Atsakymai su šaltiniais' }, { text: 'Klausimas buhalteriui?' }, { text: 'Mokesčių klausimas?' }],
        descriptions: [{ text: 'Klausimas apie apskaitą? Paklauskite DI konsultanto.' }, { text: 'Atsakymai remiasi JARS žinynu ir teisės aktais.' }],
      }),
    ]);
    const result = await run(['ad-texts', '--file', SPEC_FILE]);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toContain('Nothing to change: the 2 ads of campaign 333 "Testo paieška" have the file\'s texts already.');
    expect(mutations()).toEqual([]);
  });

  it('refuses, sending nothing, when an ad group has no responsive search ad or more than one', async () => {
    answeringAds([rsa(['5002', 'klausimas'], '9102', PVM_TEXTS), rsa(['5002', 'klausimas'], '9104', PVM_TEXTS)]);
    const result = await run(['ad-texts', '--file', SPEC_FILE]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('error: AD_NOT_ONE: The campaign has no responsive search ad in pvm, and more than one in klausimas: nothing was sent.');
    expect(mutations()).toEqual([]);
  });

  it('refuses a file whose campaign is not in the account', async () => {
    const result = await run(['ad-texts', '--file', SPEC_FILE], { files: { [SPEC_FILE]: specText({ name: 'Nėra tokios' }) } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('error: NOT_FOUND: The campaign "Nėra tokios" is not in the account.');
    expect(result.stderr).toContain('ad-texts changes a campaign that exists');
    expect(mutations()).toEqual([]);
  });

  it('prints what a removed headline said, redacted', async () => {
    answeringAds([
      rsa(['5001', 'pvm'], '9101', { ...PVM_TEXTS, headlines: [...PVM_TEXTS.headlines.slice(0, 2), { text: `Senas ${FOREIGN_TOKEN}` }] }),
      rsa(['5002', 'klausimas'], '9102', PVM_TEXTS),
    ]);
    const result = await run(['ad-texts', '--file', SPEC_FILE]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('  Removed        Senas [REDACTED]');
    expect(result.stdout).not.toContain(FOREIGN_TOKEN);
  });
});
