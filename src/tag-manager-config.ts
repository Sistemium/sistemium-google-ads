import { configFields, configRefusal, envFileFields, folderField, readConfigFile, type ConfigRefusal, type EnvFileNames } from './config-file.js';

/**
 * What a repository that uses the Tag Manager CLI says about itself: one
 * committed file at its root, `tag-manager.config.json`, which holds no secret.
 *
 *   {
 *     "container": "GTM-ABC1234",
 *     "workspace": "CLI drafts",
 *     "changeDir": "marketing/tag-manager",
 *     "envFile": ".env",
 *     "envFileVariable": "EXAMPLE_ENV_FILE"
 *   }
 *
 * - `container`: the one container the CLI reads and drafts changes to.
 * - `workspace`: the name of the draft (a Tag Manager workspace) the CLI keeps
 *   for itself. Never the Default Workspace, which is where people work.
 * - `changeDir`: where the change files are, relative to the root; `--file`
 *   takes a path in it and nowhere else.
 * - `envFile`, `envFileVariable`: as in `google-ads.config.json`, for the same key.
 *
 * Nothing in it says where a request goes or what a token may do: the token
 * endpoint, the API and the scopes are pinned in the code.
 */

export const TAG_MANAGER_CONFIG_FILE = 'tag-manager.config.json';

/** The draft every container has, and people work in. */
export const DEFAULT_WORKSPACE = 'Default Workspace';

/** What a change is held to: the container it is made in and the draft it goes to. */
export interface Target {
  /** The container's public id, `GTM-ABC1234`. */
  readonly container: string;
  readonly workspace: string;
}

export interface TagManagerConfig extends Target, EnvFileNames {
  /** Relative to the root, without a slash at either end. */
  readonly changeDir: string;
}

const FIELDS = ['note', 'container', 'workspace', 'changeDir', 'envFile', 'envFileVariable'] as const;
const REQUIRED = ['container', 'workspace', 'changeDir', 'envFile', 'envFileVariable'] as const;

const CONTAINER = /^GTM-[A-Z0-9]{4,12}$/;
/** Letters, digits, spaces and `_.-`, starting and ending with a letter or a digit. */
const WORKSPACE = /^[\p{L}\p{N}](?:[\p{L}\p{N} _.-]{0,48}[\p{L}\p{N}])?$/u;

const refuse: ConfigRefusal = configRefusal(TAG_MANAGER_CONFIG_FILE, 'the container');

export function parseTagManagerConfig(text: string): TagManagerConfig {
  const raw = configFields(text, FIELDS, REQUIRED, refuse);
  const { container, workspace } = raw;
  if (typeof container !== 'string' || !CONTAINER.test(container)) refuse('container must be a container\'s id, such as GTM-ABC1234.');
  if (typeof workspace !== 'string' || !WORKSPACE.test(workspace)) refuse('workspace must be the name of the CLI\'s own draft: at most 50 letters, digits, spaces, _, . and -, with a letter or a digit at either end.');
  if (workspace.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase() === DEFAULT_WORKSPACE.toLowerCase()) refuse('workspace must not be the Default Workspace: that draft is where people work.');
  return { container, workspace, changeDir: folderField(raw.changeDir, 'changeDir', 'marketing/tag-manager', refuse), ...envFileFields(raw, refuse) };
}

/** The config at the root of the repository the CLI runs in. */
export function loadTagManagerConfig(readText: (path: string) => string | null, repoRoot: string): TagManagerConfig {
  return parseTagManagerConfig(readConfigFile(readText, repoRoot, TAG_MANAGER_CONFIG_FILE, 'pnpm tag-manager'));
}
