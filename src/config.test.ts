import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { checkOperations } from './changes.js';
import { CONFIG_FILE, parseConfig } from './config.js';
import { envFilesFor } from './config-file.js';
import {
  CONFIG,
  CUSTOMER_ID,
  ENV_PATH,
  REPO_ROOT,
  SPEC_FILE,
  configText,
  envText,
  execute,
  isAds,
  questionsSpecText,
  specText,
  startStandIn,
  type StandIn,
} from './test-support.js';

/**
 * The repository's config: what it may say, what it may not, and that the CLI
 * does what it says. It names the site every address must be on, the folder of
 * the campaign files, the env file and the variable that may name another, and
 * the limits of a change. It cannot name where a request goes or what the key
 * is, and it never echoes a value it refuses.
 */

const CONFIG_PATH = `${REPO_ROOT}/${CONFIG_FILE}`;

describe('parseConfig', () => {
  it('reads the config of a repository, its amounts as cents and its site\'s host for the display path', () => {
    expect(CONFIG).toEqual({
      site: 'https://app.jars.lt/',
      displayHost: 'app.jars.lt',
      campaignDir: 'marketing/ads/google',
      envFile: '.env',
      envFileVariable: 'TEST_ENV_FILE',
      maxDailyBudgetCents: 10000,
      maxCpcCents: 1000,
      questionUrl: 'https://app.jars.lt/klausk?klausimas=',
    });
    const other = parseConfig(configText({ site: 'https://www.example.lt/shop/', envFile: '.env.local', envFileVariable: 'SHOP_ENV_FILE', maxDailyBudget: 25.5, maxCpc: 0.8, questionUrl: undefined }));
    expect(other).toMatchObject({ site: 'https://www.example.lt/shop/', displayHost: 'www.example.lt', envFile: '.env.local', maxDailyBudgetCents: 2550, maxCpcCents: 80, questionUrl: null });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['an unknown field, by its name', { adsBase: 'http://127.0.0.1:1' }, '"adsBase" is not one of its fields'],
    ['the token endpoint', { tokenUrl: 'https://evil.example/token' }, '"tokenUrl" is not one of its fields'],
    ['the account', { customerId: '1234567890' }, '"customerId" is not one of its fields'],
    ['the key', { GOOGLE_ADS_SERVICE_ACCOUNT_KEY: 'x' }, '"GOOGLE_ADS_SERVICE_ACCOUNT_KEY" is not one of its fields'],
    ['an unknown field whose name is no identifier', { 'a b': 1 }, 'it has a field that is not one of'],
    ['no site', { site: undefined }, 'site is missing.'],
    ['a site over http', { site: 'http://app.jars.lt/' }, 'site must be an https:// address'],
    ['a site without its last slash', { site: 'https://app.jars.lt' }, 'site must be an https:// address'],
    ['a site with a path without its last slash', { site: 'https://app.jars.lt/lt' }, 'site must be an https:// address'],
    ['a site with a port', { site: 'https://app.jars.lt:8443/' }, 'site must be an https:// address'],
    ['a site with a user', { site: 'https://user@app.jars.lt/' }, 'site must be an https:// address'],
    ['a site with a query', { site: 'https://app.jars.lt/?x=1/' }, 'site must be an https:// address'],
    ['a site of a bare name', { site: 'https://localhost/' }, 'site must be an https:// address'],
    ['a site in capitals', { site: 'https://App.Jars.lt/' }, 'site must be an https:// address'],
    ['a campaign folder that climbs out', { campaignDir: '../marketing' }, 'campaignDir must be a folder inside the repository'],
    ['a campaign folder from the root of the disk', { campaignDir: '/etc' }, 'campaignDir must be a folder inside the repository'],
    ['a campaign folder with a dot', { campaignDir: 'marketing/./ads' }, 'campaignDir must be a folder inside the repository'],
    ['a campaign folder ending in a slash', { campaignDir: 'marketing/' }, 'campaignDir must be a folder inside the repository'],
    ['an env file that is another file', { envFile: 'package.json' }, 'envFile must be the name of an env file at the root'],
    ['an env file elsewhere', { envFile: '../.env' }, 'envFile must be the name of an env file at the root'],
    ['an env file in a folder', { envFile: '.env/keys' }, 'envFile must be the name of an env file at the root'],
    ['an override variable that is a credential', { envFileVariable: 'GOOGLE_ADS_SERVICE_ACCOUNT_KEY' }, 'envFileVariable must be a variable name in capitals that ends in _ENV_FILE'],
    ['an override variable that only starts like one', { envFileVariable: 'JARS_ENV_FILE_KEY' }, 'envFileVariable must be'],
    ['an override variable in lower case', { envFileVariable: 'jars_env_file' }, 'envFileVariable must be'],
    ['no budget limit', { maxDailyBudget: undefined }, 'maxDailyBudget is missing.'],
    ['a budget limit of nothing', { maxDailyBudget: 0 }, 'maxDailyBudget must be a number above 0 and at most 1000.'],
    ['a budget limit above the package\'s', { maxDailyBudget: 1000.01 }, 'maxDailyBudget must be a number above 0 and at most 1000.'],
    ['a budget limit as a text', { maxDailyBudget: '100' }, 'maxDailyBudget must be a number'],
    ['a budget limit finer than a cent', { maxDailyBudget: 10.005 }, 'maxDailyBudget has more than two decimals.'],
    ['a bid limit above the package\'s', { maxCpc: 101 }, 'maxCpc must be a number above 0 and at most 100.'],
    ['a question address off the site', { questionUrl: 'https://example.com/ask?q=' }, 'questionUrl must be an address on site'],
    ['a question address without its "="', { questionUrl: 'https://app.jars.lt/klausk?klausimas' }, 'questionUrl must be'],
    ['a question address with two queries', { questionUrl: 'https://app.jars.lt/klausk?a=1?klausimas=' }, 'questionUrl must be'],
    ['a question address with a space', { questionUrl: 'https://app.jars.lt/klausk ?klausimas=' }, 'questionUrl must be'],
    ['a note that is not a text', { note: 1 }, 'note must be a text.'],
  ])('refuses %s', (_name, overrides, message) => {
    expect(() => parseConfig(configText(overrides))).toThrow(message);
    try {
      parseConfig(configText(overrides));
    } catch (error) {
      expect(error).toMatchObject({ code: 'CONFIG_INVALID' });
      expect((error as Error).message.startsWith(`${CONFIG_FILE}: `)).toBe(true);
    }
  });

  it('refuses what is not one JSON object', () => {
    expect(() => parseConfig('{"site": ')).toThrow(`${CONFIG_FILE}: it is not valid JSON.`);
    expect(() => parseConfig('[]')).toThrow(`${CONFIG_FILE}: it must be one JSON object.`);
    expect(() => parseConfig('KEY=value')).toThrow('it is not valid JSON.');
  });

  it('quotes no value it refuses', () => {
    const value = 'Opaque+Value/Pasted=Into.The.Config_0123456789';
    for (const field of ['site', 'campaignDir', 'envFile', 'envFileVariable', 'questionUrl']) {
      expect(() => parseConfig(configText({ [field]: value }))).toThrow();
      try {
        parseConfig(configText({ [field]: value }));
      } catch (error) {
        expect(`${(error as Error).message} ${String((error as { hint?: unknown }).hint)}`).not.toContain(value.slice(0, 8));
      }
    }
  });
});

describe('the config\'s limits in the last check', () => {
  const lower = parseConfig(configText({ site: 'https://shop.example.lt/', questionUrl: undefined, maxDailyBudget: 20, maxCpc: 0.5 }));
  const C = `customers/${CUSTOMER_ID}`;
  const budget = (micros: string) => [{ campaignBudgetOperation: { update: { resourceName: `${C}/campaignBudgets/1`, amountMicros: micros }, updateMask: 'amountMicros' } }];
  const ceiling = (micros: string) => [{ campaignOperation: { update: { resourceName: `${C}/campaigns/1`, targetSpend: { cpcBidCeilingMicros: micros } }, updateMask: 'targetSpend.cpcBidCeilingMicros' } }];
  const landing = (url: string) => [{ adGroupCriterionOperation: { update: { resourceName: `${C}/adGroupCriteria/5~7`, finalUrls: [url] }, updateMask: 'finalUrls' } }];

  it('holds a change to the config\'s budget, ceiling and site, and to none other', () => {
    expect(() => checkOperations(budget('20000000'), CUSTOMER_ID, lower)).not.toThrow();
    expect(() => checkOperations(budget('20010000'), CUSTOMER_ID, lower)).toThrow('Operation 1 sets a daily budget outside 0 to 20 in the account\'s currency.');
    expect(() => checkOperations(budget('20010000'), CUSTOMER_ID, CONFIG)).not.toThrow();
    expect(() => checkOperations(ceiling('500000'), CUSTOMER_ID, lower)).not.toThrow();
    expect(() => checkOperations(ceiling('510000'), CUSTOMER_ID, lower)).toThrow('Operation 1 sets a bid ceiling outside 0 to 0.50 in the account\'s currency.');
    expect(() => checkOperations(landing('https://shop.example.lt/filtrai'), CUSTOMER_ID, lower)).not.toThrow();
    expect(() => checkOperations(landing('https://app.jars.lt/klausk'), CUSTOMER_ID, lower)).toThrow('Operation 1 sends a keyword to an address off https://shop.example.lt/.');
    expect(() => checkOperations(landing('https://shop.example.lt.evil.com/'), CUSTOMER_ID, lower)).toThrow('an address off https://shop.example.lt/.');
  });
});

describe('envFilesFor', () => {
  const local = parseConfig(configText({ envFile: '.env.local' }));
  const never = (): string | null => {
    throw new Error('asked git');
  };

  it('reads the root\'s file by the config\'s name, then the main checkout\'s from a worktree', () => {
    expect(envFilesFor(local, '/work/tree', undefined, () => '/main/.git')).toEqual(['/work/tree/.env.local', '/main/.env.local']);
    expect(envFilesFor(local, '/main', undefined, () => '/main/.git')).toEqual(['/main/.env.local']);
    expect(envFilesFor(local, '/plain', undefined, () => null)).toEqual(['/plain/.env.local']);
    expect(envFilesFor(local, '/plain', '', () => null)).toEqual(['/plain/.env.local']);
  });

  it('reads the one file the override names and no other, without asking git', () => {
    expect(envFilesFor(local, '/work/tree', '/elsewhere/keys', never)).toEqual(['/elsewhere/keys']);
  });
});

describe('the CLI under a repository\'s config', () => {
  let standIn: StandIn;
  beforeAll(async () => {
    standIn = await startStandIn();
  });
  afterAll(async () => {
    await standIn.close();
  });
  beforeEach(() => {
    standIn.requests.length = 0;
  });

  const mutations = () => standIn.mutations();

  it('refuses to run without a config at the root, reading no env file and sending nothing', async () => {
    const read: string[] = [];
    const result = await execute(standIn, ['whoami'], { config: null }, read);
    expect(result).toMatchObject({ code: 1, thrown: null });
    expect(result.stderr).toContain(`error: CONFIG_NOT_FOUND: There is no ${CONFIG_FILE} in the folder the CLI runs in.`);
    expect(read).toEqual([CONFIG_PATH]);
    expect(standIn.requests).toEqual([]);
  });

  it('refuses a config that is wrong, reading no env file and sending nothing', async () => {
    const read: string[] = [];
    const result = await execute(standIn, ['whoami'], { config: configText({ site: 'http://app.jars.lt/' }) }, read);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`error: CONFIG_INVALID: ${CONFIG_FILE}: site must be an https:// address`);
    expect(read).toEqual([CONFIG_PATH]);
    expect(standIn.requests).toEqual([]);
  });

  it('prints the usage with the config\'s folder and limits, and without a config all the same', async () => {
    const own = await execute(standIn, ['--help'], { config: configText({ campaignDir: 'ads', maxDailyBudget: 40, maxCpc: 2.5 }) });
    expect(own.code).toBe(0);
    expect(own.stdout).toContain('  create-campaign --file ads/<name>.json');
    expect(own.stdout).toContain('budget --campaign <id> <amount>  the campaign\'s daily budget, at most 40 in the account\'s currency');
    expect(own.stdout).toContain('the most Maximize clicks bids for a click, at most 2.50 in the account\'s currency');
    const none = await execute(standIn, ['--help'], { config: null });
    expect(none.code).toBe(0);
    expect(none.stdout).toContain('  create-campaign --file <campaign folder>/<name>.json');
    expect(none.stdout).toContain('at most the config\'s maxDailyBudget');
    expect(standIn.requests).toEqual([]);
  });

  it('reads the env file by the config\'s name at the root, and no other', async () => {
    const read: string[] = [];
    const result = await execute(standIn, ['whoami'], { config: configText({ envFile: '.env.local' }), env: null, elsewhere: { [`${REPO_ROOT}/.env.local`]: envText() } }, read);
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(read).toEqual([CONFIG_PATH, `${REPO_ROOT}/.env.local`]);
  });

  it('reads the main checkout\'s env file from a worktree, after the root\'s', async () => {
    const read: string[] = [];
    const result = await execute(
      standIn,
      ['whoami'],
      { config: configText({ envFile: '.env.local' }), env: null, elsewhere: { '/main/.env.local': envText() }, gitCommonDir: () => '/main/.git' },
      read,
    );
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(read).toEqual([CONFIG_PATH, `${REPO_ROOT}/.env.local`, '/main/.env.local']);
  });

  it('asks for the config\'s override variable by its name, and then reads that one file and no other', async () => {
    const read: string[] = [];
    const asked: string[] = [];
    const result = await execute(
      standIn,
      ['whoami'],
      {
        config: configText({ envFileVariable: 'SHOP_ENV_FILE' }),
        elsewhere: { '/elsewhere/keys': envText() },
        envFileOverride: (name) => {
          asked.push(name);
          return '/elsewhere/keys';
        },
        gitCommonDir: () => {
          throw new Error('asked git');
        },
      },
      read,
    );
    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(asked).toEqual(['SHOP_ENV_FILE']);
    // The root has an env file too, and it is not read.
    expect(read).toEqual([CONFIG_PATH, '/elsewhere/keys']);
  });

  it('says in its hint which env file it looked for, and which variable may name another', async () => {
    const result = await execute(standIn, ['whoami'], { config: configText({ envFile: '.env.local', envFileVariable: 'SHOP_ENV_FILE' }), env: null });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('error: ENV_FILE_NOT_FOUND');
    expect(result.stderr).toContain('hint: The repo-root .env.local (or the one file SHOP_ENV_FILE names) must define GOOGLE_ADS_SERVICE_ACCOUNT_KEY and GOOGLE_ADS_CUSTOMER_ID.');
    expect(standIn.requests).toEqual([]);
  });

  it('holds a budget and a bid ceiling to the config\'s limits before it reads the account', async () => {
    const config = configText({ maxDailyBudget: 50, maxCpc: 1 });
    const over = await execute(standIn, ['budget', '--campaign', '111', '50.01'], { config });
    expect(over.code).toBe(2);
    expect(over.stderr).toContain('The daily amount is a number such as 10 or 12.50, above 0 and at most 50.');
    const ceiling = await execute(standIn, ['bid-ceiling', '--campaign', '111', '1.20'], { config });
    expect(ceiling.code).toBe(2);
    expect(ceiling.stderr).toContain('The bid ceiling is a number such as 1 or 1.20, above 0 and at most 1.');
    expect(standIn.requests).toEqual([]);
    const within = await execute(standIn, ['budget', '--campaign', '111', '50'], { config });
    expect(within).toMatchObject({ code: 0, stderr: '' });
    expect(mutations()).toHaveLength(1);
  });

  it('holds a campaign file to the config\'s site and limits, and shows the site\'s host as the display path', async () => {
    const shop = configText({ site: 'https://aquafilter.lt/', questionUrl: undefined, maxDailyBudget: 5 });
    const ours = specText().replaceAll('https://app.jars.lt/', 'https://aquafilter.lt/');

    const offSite = await execute(standIn, ['create-campaign', '--file', SPEC_FILE], { config: shop });
    expect(offSite.code).toBe(1);
    expect(offSite.stderr).toContain('error: SPEC_INVALID: adGroups 1 finalUrl must be an address on https://aquafilter.lt/.');

    const overBudget = await execute(standIn, ['create-campaign', '--file', SPEC_FILE], { config: shop, files: { [SPEC_FILE]: ours } });
    expect(overBudget.code).toBe(1);
    expect(overBudget.stderr).toContain('error: SPEC_INVALID: dailyBudget must be an amount such as "10.00", above 0 and at most 5.');
    expect(mutations()).toEqual([]);

    const fits = await execute(standIn, ['create-campaign', '--file', SPEC_FILE], { config: configText({ site: 'https://aquafilter.lt/', questionUrl: undefined }), files: { [SPEC_FILE]: ours } });
    expect(fits).toMatchObject({ code: 0, stderr: '' });
    expect(fits.stdout).toContain(`${'  Display path'.padEnd(16)} aquafilter.lt/klausk/pvm`);
    expect(fits.stdout).not.toContain('app.jars.lt');
    expect(mutations()).toHaveLength(1);
  });

  it('refuses a keyword\'s question where the config names no question address', async () => {
    const result = await execute(standIn, ['keyword-urls', '--file', SPEC_FILE], { config: configText({ questionUrl: undefined }), files: { [SPEC_FILE]: questionsSpecText() } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`error: SPEC_INVALID: adGroups 1 keywords phrase 1 gives a question, and this repository's ${CONFIG_FILE} names no questionUrl to send it to.`);
    expect(standIn.requests.filter(isAds).some((request) => request.path.endsWith(':mutate'))).toBe(false);
  });

  it('sends a keyword\'s question to the config\'s question address', async () => {
    const result = await execute(standIn, ['keyword-urls', '--file', SPEC_FILE], { config: configText({ questionUrl: 'https://app.jars.lt/paieska?q=' }), files: { [SPEC_FILE]: questionsSpecText() } });
    expect(result).toMatchObject({ code: 0, stderr: '' });
    const urls = mutations()[0]!.operations.map((operation) => (operation.adGroupCriterionOperation as { update: { finalUrls: string[] } }).update.finalUrls[0]);
    expect(urls).toContain('https://app.jars.lt/paieska?q=Kokie%20PVM%20tarifai%3F');
    expect(result.stdout).toContain('Address          https://app.jars.lt/paieska?q=<the question>, or the page the file names');
  });

  it('takes a file only from the config\'s campaign folder', async () => {
    const config = configText({ campaignDir: 'ads' });
    const elsewhere = await execute(standIn, ['create-campaign', '--file', SPEC_FILE], { config });
    expect(elsewhere.code).toBe(2);
    expect(elsewhere.stderr).toContain('create-campaign takes --file ads/<name>.json, a path inside the repository.');
    const read: string[] = [];
    const inside = await execute(standIn, ['create-campaign', '--file', 'ads/test-paieska.json'], { config, files: { 'ads/test-paieska.json': specText() } }, read);
    expect(inside).toMatchObject({ code: 0, stderr: '' });
    expect(read).toEqual([CONFIG_PATH, ENV_PATH, `${REPO_ROOT}/ads/test-paieska.json`]);
  });
});
