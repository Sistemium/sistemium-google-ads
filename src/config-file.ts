import { dirname, join } from 'node:path';
import { GoogleAdsCliError } from './errors.js';

/**
 * What the two configs have in common: each is one committed JSON file at the
 * repository's root that holds no secret, knows its fields, and names the env
 * file that holds the key. A refusal never quotes a value: a key pasted into the
 * wrong place would be printed by it.
 */

/** The files a config may be in, both at the root. */
export type ConfigFileName = 'google-ads.config.json' | 'tag-manager.config.json';

export interface EnvFileNames {
  /** The env file at the root that holds the key. */
  readonly envFile: string;
  /** A variable that may name one file instead. */
  readonly envFileVariable: string;
}

/** The override variable's name: ends in `_ENV_FILE`, so it is never one of the credentials' names. */
export const ENV_FILE_VARIABLE = /^[A-Z][A-Z0-9_]{0,60}_ENV_FILE$/;
/** Segments of lowercase letters, digits, `_` and `-`: no dot, so no `..`, and no slash at either end. */
const FOLDER = /^[a-z0-9][a-z0-9_-]{0,60}(?:\/[a-z0-9][a-z0-9_-]{0,60}){0,7}$/;
/** `.env`, `.env.local`, `.env.production.local`: a dotenv file at the root, never another file. */
const ENV_FILE = /^\.env(?:\.[a-z0-9-]{1,30}){0,2}$/;

export type ConfigRefusal = (message: string) => never;

/** The refusal of one config. `not` is what is not at fault, and was not reached: the account, or the container. */
export function configRefusal(file: ConfigFileName, not: string): ConfigRefusal {
  return (message) => {
    throw new GoogleAdsCliError('CONFIG_INVALID', `${file}: ${message}`, `The repository's own config is at fault, not ${not}: nothing was sent. The package's README gives the format.`);
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The config as one JSON object that has its required fields and no field it does not know. */
export function configFields(text: string, fields: readonly string[], required: readonly string[], refuse: ConfigRefusal): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return refuse('it is not valid JSON.');
  }
  if (!isRecord(raw)) return refuse('it must be one JSON object.');
  for (const key of Object.keys(raw)) {
    if (!fields.includes(key)) refuse(/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(key) ? `"${key}" is not one of its fields (${fields.join(', ')}).` : `it has a field that is not one of ${fields.join(', ')}.`);
  }
  for (const key of required) if (raw[key] === undefined) refuse(`${key} is missing.`);
  if (raw.note !== undefined && typeof raw.note !== 'string') refuse('note must be a text.');
  return raw;
}

/** A folder inside the repository, relative to its root. */
export function folderField(value: unknown, field: string, example: string, refuse: ConfigRefusal): string {
  if (typeof value !== 'string' || !FOLDER.test(value)) return refuse(`${field} must be a folder inside the repository, such as ${example}: lowercase letters, digits, _ and -, no dot, no slash at either end.`);
  return value;
}

export function envFileFields(raw: Readonly<Record<string, unknown>>, refuse: ConfigRefusal): EnvFileNames {
  const { envFile, envFileVariable } = raw;
  if (typeof envFile !== 'string' || !ENV_FILE.test(envFile)) return refuse('envFile must be the name of an env file at the root, such as .env or .env.local.');
  if (typeof envFileVariable !== 'string' || !ENV_FILE_VARIABLE.test(envFileVariable)) return refuse('envFileVariable must be a variable name in capitals that ends in _ENV_FILE, such as EXAMPLE_ENV_FILE.');
  return { envFile, envFileVariable };
}

/**
 * The text of the config at the root of the repository the CLI runs in.
 * `readText` answers null for a file that does not exist; any other failure to
 * read it is reported without the system's message.
 */
export function readConfigFile(readText: (path: string) => string | null, repoRoot: string, file: ConfigFileName, script: string): string {
  let text: string | null;
  try {
    text = readText(join(repoRoot, file));
  } catch {
    throw new GoogleAdsCliError('CONFIG_UNREADABLE', `${file} exists but cannot be read.`, 'Check its permissions.');
  }
  if (text === null) {
    throw new GoogleAdsCliError(
      'CONFIG_NOT_FOUND',
      `There is no ${file} in the folder the CLI runs in.`,
      `Run it through the repository's own script (${script}), whose root holds ${file}. The package's README gives the format.`,
    );
  }
  return text;
}

/**
 * The env files to read, most specific first: the one file the override
 * variable names, and then no other; or the config's file at the root, then
 * the main checkout's when this is a git worktree (`commonDir` is the shared
 * git directory, `<main checkout>/.git`, or null outside git). `commonDir` is
 * only asked when there is no override.
 */
export function envFilesFor(config: EnvFileNames, repoRoot: string, override: string | undefined, commonDir: () => string | null): string[] {
  if (override !== undefined && override !== '') return [override];
  const files = [join(repoRoot, config.envFile)];
  const common = commonDir();
  if (common !== null && common !== '') {
    const main = join(dirname(common), config.envFile);
    if (!files.includes(main)) files.push(main);
  }
  return files;
}
