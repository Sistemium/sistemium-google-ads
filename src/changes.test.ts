import { describe, expect, it } from 'vitest';
import { campaignOperations, campaignSummary, parseCampaignSpec, questionUrl } from './campaign-spec.js';
import { AD_TEXTS_MASK, centsOf, centsText, changeCode, checkOperations, type Operation } from './changes.js';
import { conversionOperations, parseConversionSpec } from './conversion-spec.js';
import { CONFIG, CUSTOMER_ID, conversionsText, questionsSpecText, specText } from './test-support.js';

const C = `customers/${CUSTOMER_ID}`;
const check = (operations: Operation[]) => () => checkOperations(operations, CUSTOMER_ID, CONFIG);

describe('checkOperations, the last check before a mutate is sent', () => {
  const pausedCampaign = { resourceName: `${C}/campaigns/-2`, name: 'X', status: 'PAUSED', campaignBudget: `${C}/campaignBudgets/-1`, targetSpend: { cpcBidCeilingMicros: '800000' } };
  const adTexts = {
    headlines: [{ text: 'Kada registruotis PVM mokėtoju', pinnedField: 'HEADLINE_1' }, { text: 'JARS DI konsultantas', pinnedField: 'HEADLINE_2' }, { text: 'Atsakymai su šaltiniais' }],
    descriptions: [{ text: 'Užduokite klausimą apie PVM. Atsako DI.', pinnedField: 'DESCRIPTION_1' }, { text: 'Atsakymai remiasi teisės aktais.' }],
  };
  const adUpdate = (responsiveSearchAd: Record<string, unknown>, extra: Record<string, unknown> = {}, mask: string = AD_TEXTS_MASK): Operation[] => [
    { adOperation: { update: { resourceName: `${C}/ads/9`, responsiveSearchAd, ...extra }, updateMask: mask } },
  ];
  const headlines = (count: number) => Array.from({ length: count }, (_, index) => ({ text: `Antraštė ${index + 1}` }));

  it('lets through what the commands build', () => {
    expect(
      check([
        { campaignBudgetOperation: { create: { resourceName: `${C}/campaignBudgets/-1`, amountMicros: '10000000' } } },
        { campaignOperation: { create: pausedCampaign } },
        { campaignOperation: { update: { resourceName: `${C}/campaigns/1`, status: 'PAUSED' }, updateMask: 'status' } },
        { campaignBudgetOperation: { update: { resourceName: `${C}/campaignBudgets/4`, amountMicros: '100000000' }, updateMask: 'amountMicros' } },
        { campaignOperation: { update: { resourceName: `${C}/campaigns/1`, targetSpend: { cpcBidCeilingMicros: '10000000' } }, updateMask: 'targetSpend.cpcBidCeilingMicros' } },
        { adOperation: { update: { resourceName: `${C}/ads/9`, responsiveSearchAd: adTexts }, updateMask: AD_TEXTS_MASK } },
        { adGroupOperation: { update: { resourceName: `${C}/adGroups/5`, status: 'ENABLED' }, updateMask: 'status' } },
        { adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5~7`, status: 'PAUSED' }, updateMask: 'status' } },
        { adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5~7`, finalUrls: ['https://app.jars.lt/klausk?klausimas=Kas%3F'] }, updateMask: 'finalUrls' } },
        { adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5~8`, finalUrls: [] }, updateMask: 'finalUrls' } },
        { campaignCriterionOperation: { remove: `${C}/campaignCriteria/1~6` } },
        { sharedCriterionOperation: { remove: `${C}/sharedCriteria/8~9` } },
      ]),
    ).not.toThrow();
  });

  it.each<[string, Operation[], string]>([
    ['a campaign created switched on', [{ campaignOperation: { create: { ...pausedCampaign, status: 'ENABLED' } } }], 'would leave a campaign switched on'],
    ['a campaign created with no status, which Google takes as ENABLED', [{ campaignOperation: { create: { ...pausedCampaign, status: undefined } } }], 'would leave a campaign switched on'],
    ['a campaign switched on', [{ campaignOperation: { update: { resourceName: `${C}/campaigns/1`, status: 'ENABLED' }, updateMask: 'status' } }], 'would leave a campaign switched on'],
    ['a campaign renamed while paused', [{ campaignOperation: { update: { resourceName: `${C}/campaigns/1`, status: 'PAUSED', name: 'Y' }, updateMask: 'status,name' } }], 'beyond its status'],
    ['a campaign with no bid ceiling', [{ campaignOperation: { create: { ...pausedCampaign, targetSpend: {} } } }], 'a bid ceiling that is not a whole number of micros'],
    ['a bid ceiling above the cap', [{ campaignOperation: { create: { ...pausedCampaign, targetSpend: { cpcBidCeilingMicros: '10010000' } } } }], 'outside 0 to 10'],
    ['a bid ceiling raised above the cap', [{ campaignOperation: { update: { resourceName: `${C}/campaigns/1`, targetSpend: { cpcBidCeilingMicros: '10010000' } }, updateMask: 'targetSpend.cpcBidCeilingMicros' } }], 'outside 0 to 10'],
    ['a bid ceiling of a part of a cent', [{ campaignOperation: { update: { resourceName: `${C}/campaigns/1`, targetSpend: { cpcBidCeilingMicros: '1205000' } }, updateMask: 'targetSpend.cpcBidCeilingMicros' } }], 'not a whole number of cents'],
    ['a bid ceiling of nothing', [{ campaignOperation: { update: { resourceName: `${C}/campaigns/1`, targetSpend: { cpcBidCeilingMicros: '0' } }, updateMask: 'targetSpend.cpcBidCeilingMicros' } }], 'outside 0 to 10'],
    [
      'a campaign switched on with its bid ceiling',
      [{ campaignOperation: { update: { resourceName: `${C}/campaigns/1`, status: 'ENABLED', targetSpend: { cpcBidCeilingMicros: '1200000' } }, updateMask: 'targetSpend.cpcBidCeilingMicros' } }],
      'beyond its bid ceiling',
    ],
    [
      'a bid ceiling sent with a spend target',
      [{ campaignOperation: { update: { resourceName: `${C}/campaigns/1`, targetSpend: { cpcBidCeilingMicros: '1200000', targetSpendMicros: '1' } }, updateMask: 'targetSpend.cpcBidCeilingMicros' } }],
      'beyond its bid ceiling',
    ],
    ['a bid ceiling update with no ceiling', [{ campaignOperation: { update: { resourceName: `${C}/campaigns/1` }, updateMask: 'targetSpend.cpcBidCeilingMicros' } }], 'beyond its bid ceiling'],
    [
      'a bid ceiling and a status in one mask',
      [{ campaignOperation: { update: { resourceName: `${C}/campaigns/1`, status: 'ENABLED', targetSpend: { cpcBidCeilingMicros: '1200000' } }, updateMask: 'targetSpend.cpcBidCeilingMicros,status' } }],
      'would leave a campaign switched on',
    ],
    ['a budget above the cap', [{ campaignBudgetOperation: { update: { resourceName: `${C}/campaignBudgets/4`, amountMicros: '100010000' }, updateMask: 'amountMicros' } }], 'outside 0 to 100'],
    ['a budget of a part of a cent', [{ campaignBudgetOperation: { create: { amountMicros: '10005000' } } }], 'not a whole number of cents'],
    ['a budget as a number', [{ campaignBudgetOperation: { create: { amountMicros: 10000000 } } }], 'not a whole number of micros'],
    ['a total budget', [{ campaignBudgetOperation: { create: { amountMicros: '10000000', totalAmountMicros: '1' } } }], 'total budget'],
    ['a budget update beyond the amount', [{ campaignBudgetOperation: { update: { resourceName: `${C}/campaignBudgets/4`, amountMicros: '1000000' }, updateMask: 'amountMicros,name' } }], 'beyond its amount'],
    ['a campaign removed', [{ campaignOperation: { remove: `${C}/campaigns/1` } }], 'removes something other than a negative keyword'],
    ['an ad removed', [{ adGroupAdOperation: { remove: `${C}/adGroupAds/5~9` } }], 'removes something other than a negative keyword'],
    ['an ad changed', [{ adGroupAdOperation: { update: { resourceName: `${C}/adGroupAds/5~9`, status: 'PAUSED' }, updateMask: 'status' } }], 'a kind of thing this CLI only creates'],
    ['an ad group renamed', [{ adGroupOperation: { update: { resourceName: `${C}/adGroups/5`, name: 'x', status: 'PAUSED' }, updateMask: 'name' } }], 'changes more than a status'],
    ['a kind of operation the CLI does not send', [{ customerUserAccessOperation: { update: { resourceName: `${C}/customerUserAccesses/1` } } }], 'of no kind this CLI may send'],
    ['two kinds in one operation', [{ campaignOperation: { create: pausedCampaign }, adGroupOperation: { create: {} } }], 'of no kind this CLI may send'],
    ['two verbs in one operation', [{ adGroupOperation: { create: {}, update: {} } }], 'must create, update or remove one thing'],
    ['an update that names nothing', [{ adGroupOperation: { update: { status: 'PAUSED' }, updateMask: 'status' } }], 'updates nothing it names'],
    ['a create with a mask', [{ adGroupOperation: { create: { name: 'x' }, updateMask: 'name' } }], 'creates with an update mask'],
    ['another account\'s resource', [{ campaignCriterionOperation: { remove: 'customers/9999999999/campaignCriteria/1~6' } }], 'another account'],
    ['another account named deep inside', [{ adGroupOperation: { create: { campaign: 'customers/9999999999/campaigns/1', name: 'x' } } }], 'another account'],
    ['a conversion action changed', [{ conversionActionOperation: { update: { resourceName: `${C}/conversionActions/7`, status: 'ENABLED' }, updateMask: 'status' } }], 'a kind of thing this CLI only creates'],
    ['a conversion action removed', [{ conversionActionOperation: { remove: `${C}/conversionActions/7` } }], 'removes something other than a negative keyword'],
    ['a keyword sent off the site', [{ adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5~7`, finalUrls: ['https://example.com/'] }, updateMask: 'finalUrls' } }], 'an address off https://app.jars.lt/'],
    ['a keyword sent to a look-alike host', [{ adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5~7`, finalUrls: ['https://app.jars.lt.example.com/'] }, updateMask: 'finalUrls' } }], 'an address off https://app.jars.lt/'],
    ['a keyword given two addresses', [{ adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5~7`, finalUrls: ['https://app.jars.lt/a', 'https://app.jars.lt/b'] }, updateMask: 'finalUrls' } }], 'other than one final URL or none'],
    ['a keyword address that is not a list', [{ adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5~7`, finalUrls: 'https://app.jars.lt/a' }, updateMask: 'finalUrls' } }], 'other than one final URL or none'],
    ['a keyword switched on with its address', [{ adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5~7`, finalUrls: [], status: 'ENABLED' }, updateMask: 'finalUrls' } }], 'beyond its final URL'],
    ['an ad group given a keyword\'s address', [{ adGroupOperation: { update: { resourceName: `${C}/adGroups/5`, finalUrls: [] }, updateMask: 'finalUrls' } }], 'changes more than a status'],
    ['an ad created on its own', [{ adOperation: { create: { responsiveSearchAd: adTexts } } }], 'more than change its texts'],
    ['an ad removed on its own', [{ adOperation: { remove: `${C}/ads/9` } }], 'removes something other than a negative keyword'],
    ['an ad\'s texts under another mask', adUpdate(adTexts, {}, 'responsiveSearchAd.headlines'), 'more than change its texts'],
    ['an ad sent elsewhere with its texts', adUpdate(adTexts, { finalUrls: ['https://example.com/'] }), 'beyond its headlines and descriptions'],
    ['an ad\'s display path with its texts', adUpdate({ ...adTexts, path1: 'kita' }), 'beyond its headlines and descriptions'],
    ['an ad\'s headlines without its descriptions', adUpdate({ headlines: adTexts.headlines }), 'beyond its headlines and descriptions'],
    ['an update that names no ad', [{ adOperation: { update: { resourceName: `${C}/adGroups/9`, responsiveSearchAd: adTexts }, updateMask: AD_TEXTS_MASK } }], 'names no ad'],
    ['another account\'s ad', [{ adOperation: { update: { resourceName: 'customers/9999999999/ads/9', responsiveSearchAd: adTexts }, updateMask: AD_TEXTS_MASK } }], 'another account'],
    ['two headlines', adUpdate({ ...adTexts, headlines: headlines(2) }), 'other than 3 to 15 headlines'],
    ['sixteen headlines', adUpdate({ ...adTexts, headlines: headlines(16) }), 'other than 3 to 15 headlines'],
    ['one description', adUpdate({ ...adTexts, descriptions: [{ text: 'Viena.' }] }), 'other than 2 to 4 descriptions'],
    ['a headline of 31 characters', adUpdate({ ...adTexts, headlines: [...headlines(2), { text: 'x'.repeat(31) }] }), 'not texts of 1 to 30 characters'],
    ['a description of 91 characters', adUpdate({ ...adTexts, descriptions: [{ text: 'Gerai.' }, { text: 'x'.repeat(91) }] }), 'not texts of 1 to 90 characters'],
    ['an empty headline', adUpdate({ ...adTexts, headlines: [...headlines(2), { text: ' ' }] }), 'not texts of 1 to 30 characters'],
    ['a headline with a line break', adUpdate({ ...adTexts, headlines: [...headlines(2), { text: 'Dvi\neilutės' }] }), 'not texts of 1 to 30 characters'],
    ['a headline that is not a text', adUpdate({ ...adTexts, headlines: [...headlines(2), { text: 7 }] }), 'not texts of 1 to 30 characters'],
    ['a headline with more than a text and a pin', adUpdate({ ...adTexts, headlines: [...headlines(2), { text: 'Gerai', assetPerformanceLabel: 'BEST' }] }), 'more than a text and a pin'],
    ['a headline pinned where a description goes', adUpdate({ ...adTexts, headlines: [...headlines(2), { text: 'Gerai', pinnedField: 'DESCRIPTION_1' }] }), 'pins one of an ad\'s headlines where it cannot go'],
    ['a description pinned where a headline goes', adUpdate({ ...adTexts, descriptions: [{ text: 'Gerai.', pinnedField: 'HEADLINE_1' }, { text: 'Taip.' }] }), 'pins one of an ad\'s descriptions where it cannot go'],
    ['nothing at all', [], 'A change is 1 to 1000 operations'],
  ])('refuses %s', (_name, operations, message) => {
    expect(check(operations)).toThrow(message);
  });

  it('refuses more than a thousand operations', () => {
    const many = Array.from({ length: 1001 }, () => ({ sharedCriterionOperation: { remove: `${C}/sharedCriteria/8~9` } }));
    expect(check(many)).toThrow('this one is 1001');
  });
});

describe('the change code', () => {
  it('is the same for the same operations and differs for any other', () => {
    const one = [{ campaignOperation: { update: { resourceName: `${C}/campaigns/1`, status: 'PAUSED' }, updateMask: 'status' } }];
    const other = [{ campaignOperation: { update: { resourceName: `${C}/campaigns/2`, status: 'PAUSED' }, updateMask: 'status' } }];
    expect(changeCode(one)).toMatch(/^[0-9a-f]{12}$/);
    expect(changeCode(structuredClone(one))).toBe(changeCode(one));
    expect(changeCode(other)).not.toBe(changeCode(one));
  });
});

describe('amounts', () => {
  it.each([
    ['10', 1000],
    ['12.5', 1250],
    ['12.50', 1250],
    ['0.80', 80],
    [' 7 ', 700],
    ['12,50', null],
    ['1.005', null],
    ['-1', null],
    ['', null],
    ['1e3', null],
  ])('%j is %s cents', (text, cents) => {
    expect(centsOf(text)).toBe(cents);
  });

  it('prints cents as an amount', () => {
    expect([centsText(1250), centsText(80), centsText(100000)]).toEqual(['12.50', '0.80', '1000.00']);
  });
});

describe('a campaign file', () => {
  it.each<[string, Record<string, unknown>, string]>([
    ['an unknown field', { status: 'draft' }, 'The campaign file has an unknown field "status".'],
    ['a budget above the cap', { dailyBudget: '100.01' }, 'dailyBudget must be an amount such as "10.00", above 0 and at most 100.'],
    ['a budget as a number', { dailyBudget: 10 }, 'dailyBudget must be an amount'],
    ['a bid ceiling above the cap', { maxCpc: '10.50' }, 'maxCpc must be an amount such as "10.00", above 0 and at most 10.'],
    ['a location that is not a geo target', { location: 'Lithuania' }, 'location must be a geo target constant'],
    ['a schedule that ends before it starts', { schedule: { days: ['MONDAY'], fromHour: 20, toHour: 7 } }, 'schedule toHour must come after fromHour.'],
    ['a day that is not one', { schedule: { days: ['MONDAY', 'FUNDAY'], fromHour: 7, toHour: 20 } }, '"FUNDAY" is not one of'],
    ['a suffix that is not a query', { finalUrlSuffix: 'utm_source=google&x=<script>' }, 'finalUrlSuffix must be a query string'],
    ['a headline over 30 characters', { sharedHeadlines: ['Lietuvos apskaita ir mokesčiai!'] }, 'sharedHeadlines 1 is 31 characters; Google takes at most 30'],
    ['a pin that is not 1 to 3', { sharedHeadlines: [{ text: 'DI konsultantas', pin: 4 }] }, 'pin must be 1, 2 or 3.'],
    ['more than 15 headlines', { sharedHeadlines: Array.from({ length: 15 }, (_, i) => `Antraštė ${i}`) }, 'an ad takes 3 to 15 headlines, the shared ones included; it has 16.'],
    ['a headline twice', { sharedHeadlines: ['Kada registruotis PVM?', 'Antra', 'Trečia'] }, 'the headline "Kada registruotis PVM?" is there twice.'],
    ['a description over 90 characters', { sharedDescriptions: ['x'.repeat(91)] }, 'sharedDescriptions 1 is 91 characters; Google takes at most 90'],
    ['a text with a space around it', { name: ' Testas' }, 'name is empty or starts or ends with a space.'],
    ['a text with a control character', { name: 'Tes\u0007tas' }, 'name holds a control character.'],
    ['a negative with match punctuation', { negativeList: { name: 'X', keywords: { phrase: ['"darbas"'] } } }, 'carries match punctuation'],
    ['a negative list with no keywords', { negativeList: { name: 'X', keywords: {} } }, 'negativeList keywords must have 1 to 1000 keywords.'],
    ['an unknown match type', { negativeList: { name: 'X', keywords: { fuzzy: ['darbas'] } } }, 'negativeList keywords has an unknown field "fuzzy".'],
    ['a sitelink off the site', { sitelinks: [{ text: 'Kitur', line1: 'a', line2: 'b', url: 'https://example.com/' }] }, 'sitelinks 1 url must be an address on https://app.jars.lt/.'],
    ['a sitelink text over 25', { sitelinks: [{ text: 'Mokesčių kalendorius visiems', line1: 'a', line2: 'b', url: 'https://app.jars.lt/x' }] }, 'sitelinks 1 text is 28 characters; Google takes at most 25'],
    ['a snippet with two values', { snippet: { header: 'Service catalog', values: ['PVM', 'GPM'] } }, 'snippet values must have 3 to 10 entries; it has 2.'],
    ['a callout twice', { callouts: ['Atsako DI', 'atsako di'] }, 'callouts names "atsako di" twice.'],
    ['no ad groups', { adGroups: [] }, 'adGroups must be a list of 1 to 20 ad groups.'],
    ['a negative with a question', { negativeList: { name: 'X', keywords: { phrase: [{ text: 'darbas', question: 'Kur dirbti?' }] } } }, 'negativeList keywords phrase 1 must be a text: a negative keyword has no question.'],
    ['a keyword twice in one list', { negativeList: { name: 'X', keywords: { phrase: ['darbas', 'Darbas'] } } }, 'negativeList keywords phrase names "Darbas" twice.'],
  ])('refuses %s', (_name, overrides, message) => {
    expect(() => parseCampaignSpec(specText(overrides), CONFIG)).toThrow(message);
  });

  it('refuses a file that is not JSON, and an ad group off the site or with a slash in its path', () => {
    expect(() => parseCampaignSpec('{"name": ', CONFIG)).toThrow('The campaign file is not valid JSON.');
    const groups = JSON.parse(specText()).adGroups as Array<Record<string, unknown>>;
    expect(() => parseCampaignSpec(specText({ adGroups: [{ ...groups[0], finalUrl: 'http://app.jars.lt/klausk' }] }), CONFIG)).toThrow('adGroups 1 finalUrl must be an address on https://app.jars.lt/.');
    expect(() => parseCampaignSpec(specText({ adGroups: [{ ...groups[0], path2: 'pvm/x' }] }), CONFIG)).toThrow('a path holds no space or slash.');
    expect(() => parseCampaignSpec(specText({ adGroups: [groups[0], { ...groups[1], name: 'pvm' }] }), CONFIG)).toThrow('Two ad groups are named "pvm".');
  });

  it('takes a question per keyword, which must be one ending in a question mark, and sends it as the keyword\'s landing page', () => {
    const spec = parseCampaignSpec(questionsSpecText(), CONFIG);
    expect(spec.adGroups[0]!.keywords).toEqual([
      { text: 'pvm tarifai', match: 'PHRASE', question: 'Kokie PVM tarifai?', url: null },
      { text: 'pvm mokėtojo registracija', match: 'PHRASE', question: 'Kada registruotis PVM mokėtoju?', url: null },
      { text: 'pvm klasifikatorius', match: 'EXACT', question: null, url: null },
    ]);
    const creates = campaignOperations(spec, CUSTOMER_ID)
      .map((operation) => (operation.adGroupCriterionOperation as { create?: Record<string, unknown> } | undefined)?.create)
      .filter((create) => create !== undefined);
    expect(creates[0]).toMatchObject({ keyword: { text: 'pvm tarifai', matchType: 'PHRASE' }, finalUrls: [questionUrl(CONFIG.questionUrl!, 'Kokie PVM tarifai?')] });
    expect(creates[2]).not.toHaveProperty('finalUrls');
    expect(questionUrl(CONFIG.questionUrl!, 'Kada registruotis PVM mokėtoju?')).toBe('https://app.jars.lt/klausk?klausimas=Kada%20registruotis%20PVM%20mok%C4%97toju%3F');
    expect(campaignSummary(spec, 'Europe/Vilnius')).toContain(`${'  Questions'.padEnd(16)} "pvm tarifai" -> Kokie PVM tarifai?`);

    expect(() => parseCampaignSpec(questionsSpecText({ 'pvm tarifai': 'Kokie PVM tarifai' }), CONFIG)).toThrow('adGroups 1 keywords phrase 1 question must be a question, ending in "?": "Kokie PVM tarifai".');
    expect(() => parseCampaignSpec(questionsSpecText({ 'pvm tarifai': `${'x'.repeat(200)}?` }), CONFIG)).toThrow('question is 201 characters');
    const spec2 = JSON.parse(specText()) as { adGroups: Array<Record<string, unknown>> };
    spec2.adGroups[1] = { ...spec2.adGroups[1], keywords: { phrase: [{ text: 'klausimas buhalteriui', question: 'Kas?', page: 'https://app.jars.lt/' }] } };
    expect(() => parseCampaignSpec(JSON.stringify(spec2), CONFIG)).toThrow('adGroups 2 keywords phrase 1 has an unknown field "page".');
  });

  it('takes a page of the site per keyword instead of a question, never both, and sends it as the keyword\'s landing page', () => {
    const CALCULATOR = 'https://app.jars.lt/darbo-uzmokescio-skaiciuokle';
    const withEntry = (entry: Record<string, unknown>): string => {
      const spec = JSON.parse(specText()) as { adGroups: Array<Record<string, unknown>> };
      spec.adGroups[1] = { ...spec.adGroups[1], keywords: { phrase: [entry, 'klausimas buhalteriui'] } };
      return JSON.stringify(spec);
    };
    const spec = parseCampaignSpec(withEntry({ text: 'darbo užmokesčio skaičiavimas', url: CALCULATOR }), CONFIG);
    expect(spec.adGroups[1]!.keywords).toEqual([
      { text: 'darbo užmokesčio skaičiavimas', match: 'PHRASE', question: null, url: CALCULATOR },
      { text: 'klausimas buhalteriui', match: 'PHRASE', question: null, url: null },
    ]);
    const creates = campaignOperations(spec, CUSTOMER_ID)
      .map((operation) => (operation.adGroupCriterionOperation as { create?: { keyword: { text: string } } } | undefined)?.create)
      .filter((create) => create !== undefined);
    const created = (text: string) => creates.find((create) => create.keyword.text === text);
    expect(created('darbo užmokesčio skaičiavimas')).toMatchObject({ finalUrls: [CALCULATOR] });
    expect(created('klausimas buhalteriui')).toBeDefined();
    expect(created('klausimas buhalteriui')).not.toHaveProperty('finalUrls');
    expect(campaignSummary(spec, 'Europe/Vilnius')).toContain(`${'  Pages'.padEnd(16)} "darbo užmokesčio skaičiavimas" -> ${CALCULATOR}`);

    expect(() => parseCampaignSpec(withEntry({ text: 'darbo užmokesčio skaičiavimas', url: CALCULATOR, question: 'Kaip?' }), CONFIG)).toThrow(
      'adGroups 2 keywords phrase 1 gives both a question and a url: a keyword opens one of them.',
    );
    expect(() => parseCampaignSpec(withEntry({ text: 'darbo užmokesčio skaičiavimas', url: 'https://example.com/skaiciuokle' }), CONFIG)).toThrow(
      'adGroups 2 keywords phrase 1 url must be an address on https://app.jars.lt/.',
    );
    expect(() => parseCampaignSpec(withEntry({ text: 'darbo užmokesčio skaičiavimas', url: `${CALCULATOR} x` }), CONFIG)).toThrow('must be an address on https://app.jars.lt/.');
    expect(() => parseCampaignSpec(withEntry({ text: 'darbo užmokesčio skaičiavimas' }), CONFIG)).toThrow('question');
    const negative = JSON.parse(specText()) as { negativeList: Record<string, unknown> };
    negative.negativeList = { name: 'X', keywords: { phrase: [{ text: 'darbas', url: CALCULATOR }] } };
    expect(() => parseCampaignSpec(JSON.stringify(negative), CONFIG)).toThrow('negativeList keywords phrase 1 must be a text: a negative keyword has no question.');
  });

  it('counts a Lithuanian letter as one character, as Google does', () => {
    // 30 characters with diacritics: more bytes than characters.
    const headline = 'Lietuvos apskaita ir mokesčiai';
    expect(Buffer.byteLength(headline)).toBeGreaterThan(30);
    expect(() => parseCampaignSpec(specText({ sharedHeadlines: [headline, 'Antra', 'Trečia'] }), CONFIG)).not.toThrow();
  });
});

describe('a conversions file', () => {
  it.each<[string, unknown, string]>([
    ['no actions', [], 'conversions must be a list of 1 to 10 conversion actions.'],
    ['an unknown field', [{ name: 'A', category: 'SIGNUP', goal: 'primary', counting: 'ONE_PER_CLICK', value: 5 }], 'conversions 1 has an unknown field "value".'],
    ['a category that is not one', [{ name: 'A', category: 'MONEY', goal: 'primary', counting: 'ONE_PER_CLICK' }], 'conversions 1 category must be one of'],
    ['a goal that is not one', [{ name: 'A', category: 'SIGNUP', goal: 'main', counting: 'ONE_PER_CLICK' }], 'conversions 1 goal must be "primary" or "secondary".'],
    ['a counting that is not one', [{ name: 'A', category: 'SIGNUP', goal: 'primary', counting: 'ALL' }], 'conversions 1 counting must be ONE_PER_CLICK or MANY_PER_CLICK.'],
    ['a name with a space at the end', [{ name: 'A ', category: 'SIGNUP', goal: 'primary', counting: 'ONE_PER_CLICK' }], 'conversions 1 name must be a text'],
    ['a name twice', [{ name: 'A', category: 'SIGNUP', goal: 'primary', counting: 'ONE_PER_CLICK' }, { name: 'a', category: 'SIGNUP', goal: 'primary', counting: 'ONE_PER_CLICK' }], 'Two conversion actions are named "a".'],
  ])('refuses %s', (_name, conversions, message) => {
    expect(() => parseConversionSpec(conversionsText(conversions))).toThrow(message);
  });

  it('builds each action as the file has it: primary or secondary, counted once per click or every time', () => {
    const operations = conversionOperations(parseConversionSpec(conversionsText()));
    expect(operations).toEqual([
      { conversionActionOperation: { create: { name: 'Bandomoji įmonė', type: 'WEBPAGE', category: 'SIGNUP', status: 'ENABLED', primaryForGoal: true, countingType: 'ONE_PER_CLICK' } } },
      { conversionActionOperation: { create: { name: 'Klausimas konsultantui', type: 'WEBPAGE', category: 'ENGAGEMENT', status: 'ENABLED', primaryForGoal: false, countingType: 'ONE_PER_CLICK' } } },
    ]);
    expect(() => checkOperations(operations, CUSTOMER_ID, CONFIG)).not.toThrow();
  });
});
