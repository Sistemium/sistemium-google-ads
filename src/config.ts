import { dirname, join } from 'node:path';
import { GoogleAdsCliError } from './errors.js';

/**
 * What a repository that uses this CLI says about itself: one committed file
 * at its root, `google-ads.config.json`, which holds no secret.
 *
 *   {
 *     "site": "https://example.com/",
 *     "campaignDir": "marketing/ads/google",
 *     "envFile": ".env",
 *     "envFileVariable": "EXAMPLE_ENV_FILE",
 *     "maxDailyBudget": 100,
 *     "maxCpc": 10,
 *     "questionUrl": "https://example.com/ask?q="
 *   }
 *
 * - `site`: every address a change sends starts with it (a keyword's landing
 *   page, an ad's, a sitelink's), and the display path an ad shows is its host.
 *   An `https://` address ending in a slash, so that `https://example.com.evil/`
 *   is not on `https://example.com/`.
 * - `campaignDir`: where the campaign and conversion files are, relative to the
 *   root; `--file` takes a path in it and nowhere else.
 * - `envFile`: the name of the file at the root that holds the key. In a git
 *   worktree, which has none, the main checkout's is read too.
 * - `envFileVariable`: a variable that names one file instead, and then no
 *   other is read. Its name ends in `_ENV_FILE`, so it can never be a
 *   credential's.
 * - `maxDailyBudget`, `maxCpc`: the most a change may set a daily budget and a
 *   click's bid ceiling to, in the account's currency. This package caps them
 *   in turn, at `MAX_DAILY_BUDGET_LIMIT` and `MAX_CPC_LIMIT`.
 * - `questionUrl` (optional): a keyword in a campaign file may carry a question
 *   (`{ "text": …, "question": … }`), and a click on its ad then opens this
 *   address with the question appended, URL-encoded. Without it a question is
 *   refused.
 *
 * Nothing in it says where a request goes: the token endpoint and the Ads API
 * are pinned in the code, and the key, the account and the manager come only
 * from the env file.
 */

export const CONFIG_FILE = 'google-ads.config.json';

/** The override variable's name: ends in `_ENV_FILE`, so it is never one of the credentials' names. */
export const ENV_FILE_VARIABLE = /^[A-Z][A-Z0-9_]{0,60}_ENV_FILE$/;

/** The most a config may let a daily budget be, in the account's currency. */
export const MAX_DAILY_BUDGET_LIMIT = 1000;
/** The most a config may let a click's bid ceiling be, in the account's currency. */
export const MAX_CPC_LIMIT = 100;

/** What the last check before a mutate holds every change to. */
export interface Limits {
  /** `https://<host>/`, perhaps with a path, always ending in a slash. */
  readonly site: string;
  /** Whole cents of the account's currency. */
  readonly maxDailyBudgetCents: number;
  readonly maxCpcCents: number;
}

export interface Config extends Limits {
  /** The site's host, which an ad's display path starts with. */
  readonly displayHost: string;
  /** Relative to the root, without a slash at either end. */
  readonly campaignDir: string;
  readonly envFile: string;
  readonly envFileVariable: string;
  /** A keyword's question is sent as this address with the question appended; null when none may be. */
  readonly questionUrl: string | null;
}

const FIELDS = ['note', 'site', 'campaignDir', 'envFile', 'envFileVariable', 'maxDailyBudget', 'maxCpc', 'questionUrl'] as const;
const REQUIRED = ['site', 'campaignDir', 'envFile', 'envFileVariable', 'maxDailyBudget', 'maxCpc'] as const;

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
/** A lowercase host with at least one dot, no port and no user, then a path of whole segments that ends in a slash. */
const SITE = new RegExp(`^https://(${LABEL}(?:\\.${LABEL})+)/(?:[A-Za-z0-9._~-]+/)*$`);
/** Segments of lowercase letters, digits, `_` and `-`: no dot, so no `..`, and no slash at either end. */
const CAMPAIGN_DIR = /^[a-z0-9][a-z0-9_-]{0,60}(?:\/[a-z0-9][a-z0-9_-]{0,60}){0,7}$/;
/** `.env`, `.env.local`, `.env.production.local`: a dotenv file at the root, never another file. */
const ENV_FILE = /^\.env(?:\.[a-z0-9-]{1,30}){0,2}$/;
/** What an address with a query may hold, with no space. */
const URL_CHARS = /^[A-Za-z0-9:/._~?&=%+-]+$/;

/** A config error never quotes a value: a key pasted into the wrong place would be printed by it. */
function configError(message: string): never {
  throw new GoogleAdsCliError('CONFIG_INVALID', `${CONFIG_FILE}: ${message}`, 'The repository\'s own config is at fault, not the account: nothing was sent. The package\'s README gives the format.');
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** An amount in the account's currency, above 0, at most `max`, with at most two decimals, as whole cents. */
function cents(value: unknown, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max) configError(`${field} must be a number above 0 and at most ${max}.`);
  const whole = Math.round(value * 100);
  if (Math.abs(value * 100 - whole) > 1e-6) configError(`${field} has more than two decimals.`);
  return whole;
}

export function parseConfig(text: string): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    configError('it is not valid JSON.');
  }
  if (!isRecord(raw)) configError('it must be one JSON object.');
  for (const key of Object.keys(raw)) {
    if (!(FIELDS as readonly string[]).includes(key)) configError(/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(key) ? `"${key}" is not one of its fields (${FIELDS.join(', ')}).` : `it has a field that is not one of ${FIELDS.join(', ')}.`);
  }
  for (const key of REQUIRED) if (raw[key] === undefined) configError(`${key} is missing.`);
  if (raw.note !== undefined && typeof raw.note !== 'string') configError('note must be a text.');

  const site = raw.site;
  const host = typeof site === 'string' && site.length <= 200 ? SITE.exec(site)?.[1] : undefined;
  if (typeof site !== 'string' || host === undefined) configError('site must be an https:// address of a host, ending in a slash, such as https://example.com/.');

  const campaignDir = raw.campaignDir;
  if (typeof campaignDir !== 'string' || !CAMPAIGN_DIR.test(campaignDir)) configError('campaignDir must be a folder inside the repository, such as marketing/ads/google: lowercase letters, digits, _ and -, no dot, no slash at either end.');

  const envFile = raw.envFile;
  if (typeof envFile !== 'string' || !ENV_FILE.test(envFile)) configError('envFile must be the name of an env file at the root, such as .env or .env.local.');

  const envFileVariable = raw.envFileVariable;
  if (typeof envFileVariable !== 'string' || !ENV_FILE_VARIABLE.test(envFileVariable)) configError('envFileVariable must be a variable name in capitals that ends in _ENV_FILE, such as EXAMPLE_ENV_FILE.');

  const maxDailyBudgetCents = cents(raw.maxDailyBudget, MAX_DAILY_BUDGET_LIMIT, 'maxDailyBudget');
  const maxCpcCents = cents(raw.maxCpc, MAX_CPC_LIMIT, 'maxCpc');

  let questionUrl: string | null = null;
  if (raw.questionUrl !== undefined) {
    const value = raw.questionUrl;
    if (typeof value !== 'string' || value.length > 500 || !URL_CHARS.test(value) || !value.startsWith(site) || !value.endsWith('=') || value.split('?').length !== 2) {
      configError('questionUrl must be an address on site with a query that ends in "=", such as https://example.com/ask?q=, which a keyword\'s question is appended to.');
    }
    questionUrl = value;
  }

  return { site, displayHost: host, campaignDir, envFile, envFileVariable, maxDailyBudgetCents, maxCpcCents, questionUrl };
}

/**
 * The config at the root of the repository the CLI runs in. `readText`
 * answers null for a file that does not exist; any other failure to read it
 * is reported without the system's message.
 */
export function loadConfig(readText: (path: string) => string | null, repoRoot: string): Config {
  let text: string | null;
  try {
    text = readText(join(repoRoot, CONFIG_FILE));
  } catch {
    throw new GoogleAdsCliError('CONFIG_UNREADABLE', `${CONFIG_FILE} exists but cannot be read.`, 'Check its permissions.');
  }
  if (text === null) {
    throw new GoogleAdsCliError(
      'CONFIG_NOT_FOUND',
      `There is no ${CONFIG_FILE} in the folder the CLI runs in.`,
      `Run it through the repository's own script (pnpm google-ads), whose root holds ${CONFIG_FILE}. The package's README gives the format.`,
    );
  }
  return parseConfig(text);
}

/**
 * The env files to read, most specific first: the one file the override
 * variable names, and then no other; or the config's file at the root, then
 * the main checkout's when this is a git worktree (`commonDir` is the shared
 * git directory, `<main checkout>/.git`, or null outside git). `commonDir` is
 * only asked when there is no override.
 */
export function envFilesFor(config: Config, repoRoot: string, override: string | undefined, commonDir: () => string | null): string[] {
  if (override !== undefined && override !== '') return [override];
  const files = [join(repoRoot, config.envFile)];
  const common = commonDir();
  if (common !== null && common !== '') {
    const main = join(dirname(common), config.envFile);
    if (!files.includes(main)) files.push(main);
  }
  return files;
}
