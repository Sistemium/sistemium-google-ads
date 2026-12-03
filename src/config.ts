import { configFields, configRefusal, envFileFields, folderField, readConfigFile, type ConfigRefusal, type EnvFileNames } from './config-file.js';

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

export interface Config extends Limits, EnvFileNames {
  /** The site's host, which an ad's display path starts with. */
  readonly displayHost: string;
  /** Relative to the root, without a slash at either end. */
  readonly campaignDir: string;
  /** A keyword's question is sent as this address with the question appended; null when none may be. */
  readonly questionUrl: string | null;
}

const FIELDS = ['note', 'site', 'campaignDir', 'envFile', 'envFileVariable', 'maxDailyBudget', 'maxCpc', 'questionUrl'] as const;
const REQUIRED = ['site', 'campaignDir', 'envFile', 'envFileVariable', 'maxDailyBudget', 'maxCpc'] as const;

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
/** A lowercase host with at least one dot, no port and no user, then a path of whole segments that ends in a slash. */
const SITE = new RegExp(`^https://(${LABEL}(?:\\.${LABEL})+)/(?:[A-Za-z0-9._~-]+/)*$`);
/** What an address with a query may hold, with no space. */
const URL_CHARS = /^[A-Za-z0-9:/._~?&=%+-]+$/;

const configError: ConfigRefusal = configRefusal(CONFIG_FILE, 'the account');

/** An amount in the account's currency, above 0, at most `max`, with at most two decimals, as whole cents. */
function cents(value: unknown, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > max) configError(`${field} must be a number above 0 and at most ${max}.`);
  const whole = Math.round(value * 100);
  if (Math.abs(value * 100 - whole) > 1e-6) configError(`${field} has more than two decimals.`);
  return whole;
}

export function parseConfig(text: string): Config {
  const raw = configFields(text, FIELDS, REQUIRED, configError);

  const site = raw.site;
  const host = typeof site === 'string' && site.length <= 200 ? SITE.exec(site)?.[1] : undefined;
  if (typeof site !== 'string' || host === undefined) configError('site must be an https:// address of a host, ending in a slash, such as https://example.com/.');

  const campaignDir = folderField(raw.campaignDir, 'campaignDir', 'marketing/ads/google', configError);
  const { envFile, envFileVariable } = envFileFields(raw, configError);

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

/** The config at the root of the repository the CLI runs in. */
export function loadConfig(readText: (path: string) => string | null, repoRoot: string): Config {
  return parseConfig(readConfigFile(readText, repoRoot, CONFIG_FILE, 'pnpm google-ads'));
}
