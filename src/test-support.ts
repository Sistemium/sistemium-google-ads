/**
 * A stand-in for Google's token endpoint and the Google Ads API on loopback,
 * and a way to run the Google Ads CLI against it. No test reaches Google, and
 * none holds a real credential: the service account's key is generated for the
 * run, and every token here is made up.
 *
 * The secrets differ in shape on purpose, because the redactor protects them
 * in different ways and each way must be load-bearing in some test:
 * - `ACCESS_TOKEN` does not look like a Google token, so only the exact value
 *   the process holds can redact it;
 * - `FOREIGN_TOKEN` looks like one (`ya29.`) but the process never held it, so
 *   only the shape pass can redact it;
 * - the private key is redacted by its exact value, by each line of its body
 *   and by the PEM shape; the key as `.env` holds it (base64) by its exact value.
 */
import { createVerify, generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ADS_VERSION } from './ads.js';
import { ADS_SCOPE, TOKEN_URL } from './auth.js';
import { runCli, type CliDeps } from './cli.js';
import { CONFIG_FILE, parseConfig, type Config } from './config.js';

export const CUSTOMER_ID = '1234567890';
export const MANAGER_ID = '9876543210';
export const CLIENT_EMAIL = 'jars-ads-reader@jars-ads-123456.iam.gserviceaccount.com';
export const ACCESS_TOKEN = 'zq8-access-token-not-google-shaped-7c1e5b2d4096aa';
export const FOREIGN_TOKEN = 'ya29.ForeignTokenFromElsewhere0123456789abcdefABC';
export const DB_SECRET = 'mongodb+srv://admin:HUNTER2-database-password@cluster.example.net/accounting';
/** 2026-11-22 09:00 in Vilnius (UTC+2 in November). */
export const NOW = new Date('2026-11-22T07:00:00Z');
export const TODAY = '2026-11-22';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PUBLIC_KEY = publicKey;

export function serviceAccountJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'service_account',
    project_id: 'jars-ads-123456',
    private_key_id: 'abc123',
    private_key: PRIVATE_KEY,
    client_email: CLIENT_EMAIL,
    client_id: '100000000000000000001',
    token_uri: 'https://oauth2.googleapis.com/token',
    ...overrides,
  });
}

export const RAW_KEY = Buffer.from(serviceAccountJson(), 'utf8').toString('base64');
/** The lines of the PEM's body: a key quoted in part must be caught too. */
export const PEM_LINES = PRIVATE_KEY.split('\n').filter((line) => line.length >= 16 && !line.startsWith('-----'));

export const SECRETS = [ACCESS_TOKEN, FOREIGN_TOKEN, DB_SECRET, RAW_KEY, ...PEM_LINES];

export function envText(extra = ''): string {
  return `MONGODB_URI=${DB_SECRET}\nGOOGLE_ADS_SERVICE_ACCOUNT_KEY=${RAW_KEY}\nGOOGLE_ADS_CUSTOMER_ID=123-456-7890\n${extra}`;
}

export interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

export type Handler = (request: Recorded, response: http.ServerResponse) => unknown;

export interface Mutation {
  readonly validateOnly: unknown;
  readonly partialFailure: unknown;
  readonly operations: Array<Record<string, Record<string, unknown>>>;
}

export interface StandIn {
  readonly baseUrl: string;
  readonly tokenUrl: string;
  readonly requests: Recorded[];
  setHandler(handler: Handler): void;
  /** The GAQL of every search the CLI sent, in order. */
  queries(): string[];
  /** The assertions the token endpoint was sent (they are secrets too). */
  assertions(): string[];
  /** Every mutate the CLI sent, in order. */
  mutations(): Mutation[];
  close(): Promise<void>;
}

export function sendJson(response: http.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

export const isToken = (request: Recorded): boolean => request.path === '/token';
export const isAds = (request: Recorded): boolean => request.path.startsWith(`/${ADS_VERSION}/`);
const SEARCH_PATH = `/${ADS_VERSION}/customers/${CUSTOMER_ID}/googleAds:search`;
export const MUTATE_PATH = `/${ADS_VERSION}/customers/${CUSTOMER_ID}/googleAds:mutate`;
export const BUDGET_111 = `customers/${CUSTOMER_ID}/campaignBudgets/444`;
/** The address keyword 5001~7012 of campaign 333 opens already: the question `questionsSpecText` gives it. */
export const KEYWORD_7012_URL = 'https://app.jars.lt/klausk?klausimas=Kada%20registruotis%20PVM%20mok%C4%97toju%3F';

/** A Google Ads failure envelope, as the REST interface sends one. */
export function adsFailure(status: number, rpcStatus: string, kind: string, value: string, message: string): unknown {
  return {
    error: {
      code: status,
      message: 'Request contains an invalid argument.',
      status: rpcStatus,
      details: [
        {
          '@type': `type.googleapis.com/google.ads.googleads.${ADS_VERSION}.errors.GoogleAdsFailure`,
          errors: [{ errorCode: { [kind]: value }, message }],
          requestId: 'Req-abc123',
        },
      ],
    },
  };
}

/** Whether an assertion is one the CLI should send: signed by the key, for this account and scope, good for an hour. */
export function assertionIsValid(assertion: string): boolean {
  const [header, claims, signature] = assertion.split('.');
  if (header === undefined || claims === undefined || signature === undefined) return false;
  const verified = createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(PUBLIC_KEY, Buffer.from(signature, 'base64url'));
  const decoded = JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as Record<string, unknown>;
  return (
    verified &&
    decoded.iss === CLIENT_EMAIL &&
    decoded.scope === ADS_SCOPE &&
    decoded.aud === TOKEN_URL &&
    decoded.iat === Math.floor(NOW.getTime() / 1000) &&
    decoded.exp === Math.floor(NOW.getTime() / 1000) + 3600
  );
}

/** What the account holds, by the query that asks for it. */
export function answerFor(query: string, pageToken: string | null): { results: unknown[]; nextPageToken?: string } | null {
  // The lookups a change makes first, by id: 111 is switched on with a budget of its own and Maximize clicks
  // with a 0.80 ceiling, 222 paused on a shared budget and a portfolio strategy, 334 bids by manual CPC.
  const campaignId = /FROM campaign WHERE campaign\.id = (\d+)$/.exec(query)?.[1];
  if (campaignId !== undefined) {
    if (campaignId === '111') {
      return {
        results: [
          {
            campaign: { id: '111', name: 'Klausk paieška', status: 'ENABLED', biddingStrategyType: 'TARGET_SPEND', targetSpend: { cpcBidCeilingMicros: '800000' } },
            campaignBudget: { resourceName: BUDGET_111, amountMicros: '10000000', referenceCount: '1' },
          },
        ],
      };
    }
    if (campaignId === '222') {
      return {
        results: [
          {
            campaign: { id: '222', name: 'Senoji kampanija', status: 'PAUSED', biddingStrategyType: 'TARGET_SPEND', biddingStrategy: `customers/${CUSTOMER_ID}/biddingStrategies/66` },
            campaignBudget: { resourceName: `customers/${CUSTOMER_ID}/campaignBudgets/555`, amountMicros: '5000000', referenceCount: '2' },
          },
        ],
      };
    }
    if (campaignId === '334') {
      return {
        results: [
          {
            campaign: { id: '334', name: 'Rankinė kampanija', status: 'PAUSED', biddingStrategyType: 'MANUAL_CPC' },
            campaignBudget: { resourceName: `customers/${CUSTOMER_ID}/campaignBudgets/666`, amountMicros: '3000000', referenceCount: '1' },
          },
        ],
      };
    }
    return { results: [] };
  }
  const adGroupId = /FROM ad_group WHERE ad_group\.id = (\d+)$/.exec(query)?.[1];
  if (adGroupId !== undefined) {
    return { results: adGroupId === '5001' ? [{ adGroup: { id: '5001', name: 'pvm', status: 'ENABLED' }, campaign: { name: 'Klausk paieška' } }] : [] };
  }
  const keywordId = /WHERE ad_group\.id = (\d+) AND ad_group_criterion\.criterion_id = (\d+)/.exec(query);
  if (keywordId !== null) {
    const found = keywordId[1] === '5001' && keywordId[2] === '7001';
    return { results: found ? [{ adGroup: { name: 'pvm' }, adGroupCriterion: { criterionId: '7001', keyword: { text: 'pvm mokėtojas', matchType: 'PHRASE' }, status: 'PAUSED', negative: false } }] : [] };
  }
  const sharedSetId = /FROM shared_set WHERE shared_set\.id = (\d+)$/.exec(query)?.[1];
  if (sharedSetId !== undefined) {
    return { results: sharedSetId === '8001' ? [{ sharedSet: { id: '8001', name: 'Bendri minus žodžiai', type: 'NEGATIVE_KEYWORDS', status: 'ENABLED' } }] : [] };
  }
  if (query.startsWith('SELECT shared_set.name FROM shared_set')) {
    return { results: [{ sharedSet: { name: 'Bendri minus žodžiai' } }] };
  }
  if (query.includes('FROM campaign_shared_set')) {
    return { results: [{ campaign: { id: '111', name: 'Klausk paieška' }, sharedSet: { id: '8001' } }] };
  }
  if (query.includes('FROM shared_criterion')) {
    return {
      results: [
        { sharedSet: { id: '8001', name: 'Bendri minus žodžiai' }, sharedCriterion: { criterionId: '9101', keyword: { text: 'kursai', matchType: 'PHRASE' } } },
        { sharedSet: { id: '8001', name: 'Bendri minus žodžiai' }, sharedCriterion: { criterionId: '9102', keyword: { text: 'atsisiųsti', matchType: 'PHRASE' } } },
      ],
    };
  }
  if (/FROM customer$/.test(query) && query.includes('customer.descriptive_name')) {
    return {
      results: [
        {
          customer: {
            resourceName: `customers/${CUSTOMER_ID}`,
            id: CUSTOMER_ID,
            descriptiveName: 'JARS Apskaita',
            currencyCode: 'EUR',
            timeZone: 'Europe/Vilnius',
            status: 'ENABLED',
            testAccount: false,
            manager: false,
          },
        },
      ],
    };
  }
  if (query.includes('FROM customer_user_access')) {
    return {
      results: [
        { customerUserAccess: { emailAddress: 'owner@example.com', accessRole: 'ADMIN' } },
        { customerUserAccess: { emailAddress: CLIENT_EMAIL, accessRole: 'READ_ONLY' } },
      ],
    };
  }
  if (query.startsWith('SELECT campaign.id, campaign.name FROM campaign WHERE campaign.status')) {
    return { results: [{ campaign: { id: '111', name: 'Klausk paieška' } }, { campaign: { id: '333', name: 'Testo paieška' } }] };
  }
  if (query.includes('FROM campaign WHERE campaign.status')) {
    // Two pages, so that the client's paging is exercised.
    if (pageToken === null) {
      return {
        results: [
          {
            campaign: { id: '111', name: 'Klausk paieška', status: 'ENABLED', servingStatus: 'SERVING', advertisingChannelType: 'SEARCH', biddingStrategyType: 'MAXIMIZE_CLICKS' },
            campaignBudget: { amountMicros: '10000000' },
          },
        ],
        nextPageToken: 'page-2',
      };
    }
    return {
      results: [
        {
          campaign: { id: '222', name: 'Senoji kampanija', status: 'PAUSED', servingStatus: 'SUSPENDED', advertisingChannelType: 'SEARCH', biddingStrategyType: 'MANUAL_CPC' },
          campaignBudget: { amountMicros: '5000000' },
        },
      ],
    };
  }
  if (/^SELECT campaign\.id, metrics\./.test(query)) {
    return { results: [{ campaign: { id: '111' }, metrics: { impressions: '1200', clicks: '48', ctr: 0.04, averageCpc: 312500, costMicros: '15000000', conversions: 3 } }] };
  }
  if (query.startsWith('SELECT segments.date')) {
    return {
      results: [
        { segments: { date: '2026-11-20' }, metrics: { impressions: '400', clicks: '16', ctr: 0.04, averageCpc: 300000, costMicros: '4800000', conversions: 1 } },
        { segments: { date: '2026-11-22' }, metrics: { impressions: '800', clicks: '32', ctr: 0.04, averageCpc: 318750, costMicros: '10200000', conversions: 2 } },
      ],
    };
  }
  if (query.includes('FROM search_term_view')) {
    return {
      results: [
        {
          searchTermView: { searchTerm: 'kada registruotis pvm mokėtoju', status: 'NONE' },
          adGroup: { name: 'pvm' },
          metrics: { impressions: '90', clicks: '12', ctr: 0.1333, averageCpc: 250000, costMicros: '3000000', conversions: 1 },
        },
        {
          searchTermView: { searchTerm: 'ufc turnyras\u001b[31m', status: 'EXCLUDED' },
          adGroup: { name: 'klausimas' },
          metrics: { impressions: '30', clicks: '1', ctr: 0.0333, averageCpc: 400000, costMicros: '400000', conversions: 0 },
        },
      ],
    };
  }
  if (query.includes('ad_group_criterion.final_urls') && query.includes('campaign.id = 333')) {
    // The test file's keywords as campaign 333 has them, and one keyword the file does not name.
    const keyword = (adGroup: [string, string], criterionId: string, text: string, matchType: string, finalUrls: string[]) => ({
      adGroup: { id: adGroup[0], name: adGroup[1] },
      adGroupCriterion: { criterionId, keyword: { text, matchType }, finalUrls },
    });
    const pvm: [string, string] = ['5001', 'pvm'];
    return {
      results: [
        keyword(pvm, '7011', 'pvm tarifai', 'PHRASE', []),
        keyword(pvm, '7012', 'Pvm mokėtojo registracija', 'PHRASE', [KEYWORD_7012_URL]),
        keyword(pvm, '7013', 'pvm klasifikatorius', 'EXACT', ['https://app.jars.lt/klausk?klausimas=Senas%3F']),
        keyword(pvm, '7015', 'pvm sąskaita', 'PHRASE', []),
        keyword(['5002', 'klausimas'], '7014', 'klausimas buhalteriui', 'PHRASE', []),
      ],
    };
  }
  if (query.includes('FROM ad_group_criterion') && query.includes('negative = FALSE')) {
    return {
      results: [
        { adGroup: { id: '5001', name: 'pvm' }, adGroupCriterion: { criterionId: '7001', keyword: { text: 'pvm mokėtojas', matchType: 'PHRASE' }, status: 'ENABLED', qualityInfo: { qualityScore: 7 } } },
        { adGroup: { id: '5001', name: 'pvm' }, adGroupCriterion: { criterionId: '7002', keyword: { text: 'pvm deklaracija', matchType: 'EXACT' }, status: 'ENABLED', qualityInfo: {} } },
      ],
    };
  }
  if (query.includes('FROM keyword_view')) {
    return { results: [{ adGroup: { id: '5001' }, adGroupCriterion: { criterionId: '7001' }, metrics: { impressions: '300', clicks: '9', ctr: 0.03, averageCpc: 200000, costMicros: '1800000', conversions: 1.5 } }] };
  }
  if (query.includes('FROM ad_group_criterion') && query.includes('negative = TRUE')) {
    return { results: [{ campaign: { name: 'Klausk paieška' }, adGroup: { id: '5001', name: 'pvm' }, adGroupCriterion: { criterionId: '7101', keyword: { text: 'darbas', matchType: 'BROAD' } } }] };
  }
  if (query.includes('FROM campaign_criterion')) {
    return { results: [{ campaign: { id: '111', name: 'Klausk paieška' }, campaignCriterion: { criterionId: '6001', keyword: { text: 'ufc', matchType: 'BROAD' } } }] };
  }
  if (query.includes('FROM ad_group_ad WHERE campaign.id = 333')) {
    // The test campaign's ads, for ad-texts: pvm's differs from the file (a headline renamed), klausimas's is the
    // file's in another order and with the fields Google adds, and klausimas also has an ad of another type.
    return {
      results: [
        {
          adGroup: { id: '5001', name: 'pvm' },
          adGroupAd: {
            status: 'ENABLED',
            ad: {
              id: '9101',
              type: 'RESPONSIVE_SEARCH_AD',
              responsiveSearchAd: {
                headlines: [{ text: 'DI konsultantas apskaitai', pinnedField: 'HEADLINE_1' }, { text: 'Atsakymai su šaltiniais' }, { text: 'Senas pavadinimas' }],
                descriptions: [{ text: 'Kada registruotis PVM mokėtoju, kokie tarifai. Atsako DI.' }, { text: 'Atsakymai remiasi JARS žinynu ir teisės aktais.' }],
              },
            },
          },
        },
        {
          adGroup: { id: '5002', name: 'klausimas' },
          adGroupAd: {
            status: 'ENABLED',
            ad: {
              id: '9102',
              type: 'RESPONSIVE_SEARCH_AD',
              responsiveSearchAd: {
                headlines: [
                  { text: 'Mokesčių klausimas?', assetPerformanceLabel: 'PENDING' },
                  { text: 'DI konsultantas apskaitai', pinnedField: 'HEADLINE_1', policySummaryInfo: { approvalStatus: 'APPROVED' } },
                  { text: 'Klausimas buhalteriui?' },
                  { text: 'Atsakymai su šaltiniais' },
                ],
                descriptions: [{ text: 'Atsakymai remiasi JARS žinynu ir teisės aktais.' }, { text: 'Klausimas apie apskaitą? Paklauskite DI konsultanto.' }],
              },
            },
          },
        },
        { adGroup: { id: '5002', name: 'klausimas' }, adGroupAd: { status: 'PAUSED', ad: { id: '9103', type: 'EXPANDED_TEXT_AD' } } },
      ],
    };
  }
  if (query.includes('FROM ad_group_ad')) {
    return {
      results: [
        {
          campaign: { name: 'Klausk paieška' },
          adGroup: { name: 'pvm' },
          adGroupAd: {
            status: 'ENABLED',
            ad: { id: '9001', type: 'RESPONSIVE_SEARCH_AD', finalUrls: ['https://app.jars.lt/klausk?klausimas=Kada'] },
            policySummary: { approvalStatus: 'APPROVED_LIMITED', reviewStatus: 'REVIEWED', policyTopicEntries: [{ topic: 'Financial services', type: 'LIMITED' }] },
          },
        },
      ],
    };
  }
  if (query.includes('FROM conversion_action')) {
    return {
      results: [
        {
          conversionAction: {
            id: '333',
            name: 'Bandomasis laikotarpis',
            status: 'ENABLED',
            type: 'WEBPAGE',
            category: 'SIGNUP',
            primaryForGoal: true,
            tagSnippets: [{ type: 'WEBPAGE', pageFormat: 'HTML', eventSnippet: "<script>gtag('event', 'conversion', {'send_to': 'AW-123456789/AbC-D_efGh'});</script>" }],
          },
        },
        { conversionAction: { id: '334', name: 'Klausimas', status: 'ENABLED', type: 'WEBPAGE', category: 'DEFAULT', primaryForGoal: false, tagSnippets: [] } },
      ],
    };
  }
  if (query.startsWith('SELECT campaign.name FROM campaign')) {
    return { results: [{ campaign: { resourceName: 'customers/1234567890/campaigns/111', name: 'Klausk paieška' } }] };
  }
  return null;
}

/** Google as the CLI expects it to answer, with the credentials it should be sent. */
export const standardGoogle: Handler = (request, response) => {
  if (isToken(request) && request.method === 'POST') {
    const form = new URLSearchParams(request.body);
    if (form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer' || !assertionIsValid(form.get('assertion') ?? '')) {
      return sendJson(response, 400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' });
    }
    return sendJson(response, 200, { access_token: ACCESS_TOKEN, expires_in: 3599, token_type: 'Bearer' });
  }
  if (!isAds(request)) return sendJson(response, 404, { error: { code: 404, message: 'Not found', status: 'NOT_FOUND' } });
  if (request.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
    return sendJson(response, 401, adsFailure(401, 'UNAUTHENTICATED', 'authenticationError', 'OAUTH_TOKEN_INVALID', 'Oauth token is invalid.'));
  }
  if (request.method === 'GET' && request.path === `/${ADS_VERSION}/customers:listAccessibleCustomers`) {
    return sendJson(response, 200, { resourceNames: [`customers/${CUSTOMER_ID}`] });
  }
  if (request.method === 'POST' && request.path === SEARCH_PATH) {
    const body = JSON.parse(request.body) as { query?: string; pageToken?: string };
    const answer = answerFor(body.query ?? '', body.pageToken ?? null);
    if (answer === null) return sendJson(response, 400, adsFailure(400, 'INVALID_ARGUMENT', 'queryError', 'UNRECOGNIZED_FIELD', 'Unrecognized field in the query.'));
    return sendJson(response, 200, { ...answer, fieldMask: 'stand-in' });
  }
  if (request.method === 'POST' && request.path === MUTATE_PATH) {
    const body = JSON.parse(request.body) as Mutation & { mutateOperations: Mutation['operations'] };
    if (body.validateOnly === true) return sendJson(response, 200, {});
    // One result per operation, named as Google names what it made: `campaignResult` for a `campaignOperation`.
    return sendJson(response, 200, {
      mutateOperationResponses: body.mutateOperations.map((operation, index) => {
        const kind = Object.keys(operation)[0] ?? 'unknownOperation';
        return { [kind.replace(/Operation$/, 'Result')]: { resourceName: `customers/${CUSTOMER_ID}/${kind.replace(/Operation$/, 's')}/${9000 + index}` } };
      }),
    });
  }
  return sendJson(response, 404, { error: { code: 404, message: 'Not found', status: 'NOT_FOUND' } });
};

export async function startStandIn(): Promise<StandIn> {
  const requests: Recorded[] = [];
  let handler: Handler = standardGoogle;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = req.url ?? '/';
      const recorded: Recorded = { method: req.method ?? 'GET', path: url.split('?')[0]!, url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      requests.push(recorded);
      Promise.resolve(handler(recorded, res)).catch(() => res.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl,
    tokenUrl: `${baseUrl}/token`,
    requests,
    setHandler: (next) => {
      handler = next;
    },
    queries: () => requests.filter((request) => request.path === SEARCH_PATH).map((request) => (JSON.parse(request.body) as { query: string }).query),
    assertions: () => requests.filter(isToken).map((request) => new URLSearchParams(request.body).get('assertion') ?? ''),
    mutations: () =>
      requests
        .filter((request) => request.path === MUTATE_PATH)
        .map((request) => {
          const body = JSON.parse(request.body) as { validateOnly: unknown; partialFailure: unknown; mutateOperations: Mutation['operations'] };
          return { validateOnly: body.validateOnly, partialFailure: body.partialFailure, operations: body.mutateOperations };
        }),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A port nothing listens on: a server that was started and closed. */
export async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export interface Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  /** What `runCli` rejected with, which it must never do. */
  readonly thrown: unknown;
}

export const REPO_ROOT = '/repo';
export const SPEC_FILE = 'marketing/ads/google/test-paieska.json';
export const CONVERSIONS_FILE = 'marketing/ads/google/test-konversijos.json';
/** Where the env file is found by default: the root's, by the config's name. */
export const ENV_PATH = `${REPO_ROOT}/.env`;

/** The test repository's config; `overrides` replace its fields, and a field set to undefined is left out. */
export function configText(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    note: 'The test repository.',
    site: 'https://app.jars.lt/',
    campaignDir: 'marketing/ads/google',
    envFile: '.env',
    envFileVariable: 'TEST_ENV_FILE',
    maxDailyBudget: 100,
    maxCpc: 10,
    questionUrl: 'https://app.jars.lt/klausk?klausimas=',
    ...overrides,
  });
}

/** The test repository's config as the CLI reads it: its site, limits and question address. */
export const CONFIG: Config = parseConfig(configText());

/** A conversions file, valid as it stands; `conversions` replaces its list. */
export function conversionsText(conversions?: unknown): string {
  return JSON.stringify({
    note: 'Test conversions.',
    conversions: conversions ?? [
      { name: 'Bandomoji įmonė', category: 'SIGNUP', goal: 'primary', counting: 'ONE_PER_CLICK' },
      { name: 'Klausimas konsultantui', category: 'ENGAGEMENT', goal: 'secondary', counting: 'ONE_PER_CLICK' },
    ],
  });
}

/** A small campaign file, valid as it stands; `overrides` replace its top-level fields. */
export function specText(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    note: 'A test campaign.',
    name: 'Testo paieška',
    currency: 'EUR',
    dailyBudget: '10.00',
    maxCpc: '0.80',
    location: 'geoTargetConstants/2440',
    schedule: { days: ['MONDAY', 'FRIDAY'], fromHour: 7, toHour: 20 },
    finalUrlSuffix: 'utm_source=google&utm_medium=cpc&utm_campaign=testas&utm_content=kampanija',
    negativeList: { name: 'Testo minus žodžiai', keywords: { phrase: ['darbas', 'kursai'], exact: ['ufc'] } },
    sharedHeadlines: [{ text: 'DI konsultantas apskaitai', pin: 1 }, 'Atsakymai su šaltiniais'],
    sharedDescriptions: ['Atsakymai remiasi JARS žinynu ir teisės aktais.'],
    adGroups: [
      {
        name: 'pvm',
        finalUrl: 'https://app.jars.lt/klausk?klausimas=Kada%20registruotis%20PVM%3F',
        finalUrlSuffix: 'utm_source=google&utm_medium=cpc&utm_campaign=testas&utm_content=pvm&utm_term={keyword}',
        path1: 'klausk',
        path2: 'pvm',
        keywords: { phrase: ['pvm tarifai', 'pvm mokėtojo registracija'], exact: ['pvm klasifikatorius'] },
        headlines: ['Kada registruotis PVM?'],
        description: 'Kada registruotis PVM mokėtoju, kokie tarifai. Atsako DI.',
      },
      {
        name: 'klausimas',
        finalUrl: 'https://app.jars.lt/klausk',
        finalUrlSuffix: 'utm_source=google&utm_medium=cpc&utm_campaign=testas&utm_content=klausimas&utm_term={keyword}',
        path1: 'klausk',
        path2: 'apskaita',
        keywords: { phrase: ['klausimas buhalteriui'] },
        headlines: ['Klausimas buhalteriui?', 'Mokesčių klausimas?'],
        description: 'Klausimas apie apskaitą? Paklauskite DI konsultanto.',
      },
    ],
    sitelinks: [{ text: 'Mokesčių kalendorius', line1: 'PVM, GPM ir SAM terminai', line2: 'Pakeitimai su šaltiniais', url: 'https://app.jars.lt/mokesciu-kalendorius' }],
    callouts: ['Atsako DI', 'Be registracijos'],
    snippet: { header: 'Service catalog', values: ['PVM', 'GPM', 'Atostogos'] },
    ...overrides,
  });
}

/** The test campaign file with questions on two keywords of its pvm group; `questions` replaces them. */
export function questionsSpecText(questions: Record<string, string> = { 'pvm tarifai': 'Kokie PVM tarifai?', 'pvm mokėtojo registracija': 'Kada registruotis PVM mokėtoju?' }): string {
  const spec = JSON.parse(specText()) as { adGroups: Array<{ keywords: Record<string, string[]> }> };
  const withQuestions = spec.adGroups.map((group) => ({
    ...group,
    keywords: Object.fromEntries(
      Object.entries(group.keywords).map(([match, texts]) => [match, texts.map((text) => (questions[text] === undefined ? text : { text, question: questions[text] }))]),
    ),
  }));
  return JSON.stringify({ ...spec, adGroups: withQuestions });
}

export interface ExecuteOptions extends Partial<CliDeps> {
  /** The env file's text at the root (`ENV_PATH`); null for no file. */
  readonly env?: string | null;
  /** The config's text at the root; null for no config. */
  readonly config?: string | null;
  /** Any other file, by its absolute path: an env file elsewhere. */
  readonly elsewhere?: Record<string, string>;
  /** Repository files, by repo-relative path. */
  readonly files?: Record<string, string>;
}

/**
 * The CLI run against the stand-in, in a repository held in memory: its config,
 * its env file and its other files. Every path the CLI read is pushed to `read`.
 */
export async function execute(standIn: StandIn, args: string[], overrides: ExecuteOptions = {}, read: string[] = []): Promise<Result> {
  const out: string[] = [];
  const err: string[] = [];
  let code = -1;
  let thrown: unknown = null;
  const { env = envText(), config = configText(), elsewhere = {}, files = { [SPEC_FILE]: specText(), [CONVERSIONS_FILE]: conversionsText() }, ...rest } = overrides;
  const inRepo = new Map(Object.entries(files).map(([path, text]) => [`${REPO_ROOT}/${path}`, text]));
  if (config !== null) inRepo.set(`${REPO_ROOT}/${CONFIG_FILE}`, config);
  if (env !== null) inRepo.set(ENV_PATH, env);
  for (const [path, text] of Object.entries(elsewhere)) inRepo.set(path, text);
  try {
    code = await runCli({
      args,
      out: (text) => out.push(text),
      err: (text) => err.push(text),
      now: () => NOW,
      readText: (path) => {
        read.push(path);
        return inRepo.get(path) ?? null;
      },
      repoRoot: REPO_ROOT,
      envFileOverride: () => undefined,
      gitCommonDir: () => null,
      fetchImpl: fetch,
      adsBase: standIn.baseUrl,
      tokenUrl: standIn.tokenUrl,
      timeoutMs: 2000,
      ...rest,
    });
  } catch (error) {
    thrown = error;
  }
  return { code, stdout: out.join('\n'), stderr: err.join('\n'), thrown };
}

/** The strings that mean a secret reached somewhere: each whole, and its first 8 characters (a prefix is a leak too). */
export function leaksIn(text: string, secrets: readonly string[] = SECRETS): string[] {
  return secrets.filter((secret) => text.includes(secret) || text.includes(secret.slice(0, 8)));
}

/** Everything a result exposes: both streams, and a thrown error's message and stack. */
export function exposedBy(result: Result): string {
  const thrown = result.thrown instanceof Error ? `${result.thrown.message}\n${result.thrown.stack ?? ''}` : String(result.thrown ?? '');
  return [result.stdout, result.stderr, thrown].join('\n');
}
