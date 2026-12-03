import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { TokenSource } from './auth.js';
import { specPath } from './campaign-spec.js';
import { field, runRedacted, table, usageError, type HostDeps } from './cli-common.js';
import { envFilesFor } from './config-file.js';
import { loadKey, teachKey } from './credentials.js';
import { EXIT_OK, EXIT_USAGE, GoogleAdsCliError } from './errors.js';
import { asArray, asRecord, asString } from './http.js';
import { foreignJson, foreignText, type Redactor } from './redact.js';
import type { Entity } from './tag-manager-check.js';
import { TagManagerClient, type Kind } from './tag-manager-client.js';
import { DEFAULT_WORKSPACE, TAG_MANAGER_CONFIG_FILE, loadTagManagerConfig, type TagManagerConfig } from './tag-manager-config.js';
import { changeCode, parameterValue, planOf, rehearse, triggerIdsOf, writeOf, type Operation, type Plan, type State } from './tag-manager-plan.js';
import { parseChangeSpec } from './tag-manager-spec.js';

/**
 * `pnpm tag-manager <command>`: read a Google Tag Manager container and prepare
 * changes to it, from a session that never holds the service account's key. The
 * repository it runs in says, in `tag-manager.config.json` at its root, which
 * container, which draft and which folder of change files. The rules for a
 * session are in the package's README; this file is the commands.
 *
 * A change goes into a draft of the CLI's own and no further: no token this
 * package can ask for lets it make a version or publish one. `change` is a dry
 * run unless it is given `--apply <code>`, the code its dry run printed, after
 * the owner's yes in chat to that change.
 *
 * Everything that leaves the process goes through `out` and `err`, which redact
 * it, and there is no verbose or debug flag.
 */

export interface TagManagerCliDeps extends HostDeps {
  /** Tests only. */
  readonly tagManagerBase?: string;
  readonly tokenUrl?: string;
  readonly timeoutMs?: number;
}

/** The usage, with the config's folder when it could be read. */
function usage(config: TagManagerConfig | null): string {
  const dir = config === null ? '<change folder>' : config.changeDir;
  return [
    'Usage: pnpm tag-manager <command> [options]',
    '',
    '  whoami                          the service account, the container it reaches, the published version, our draft',
    '  tags [--from <where>]           each tag: type, event, the triggers it fires on',
    '  triggers [--from <where>]       each trigger: type, the event it waits for',
    '  variables [--from <where>]      each variable: type, the dataLayer key it reads',
    '  show <tag|trigger|variable> <name> [--from <where>]',
    '                                  one of them, whole, as JSON',
    '',
    '[--from <where>] is live (the published version), default (the Default Workspace, where people work; this is the',
    'default) or ours (the CLI\'s own draft).',
    '',
    'Changes (a dry run, until --apply <code>):',
    `  change --file ${dir}/<name>.json`,
    '                                  new triggers on dataLayer events, Data Layer Variables and copies of GA4 event tags;',
    '                                  more triggers or event parameters for a GA4 event tag; Universal Analytics tags deleted',
    '',
    'A dry run prints the change and its code; --apply <code> makes exactly that change, in the CLI\'s own draft, once the',
    'owner has said yes to it in chat. Nothing here publishes: the owner does, in Tag Manager.',
    '',
    `The repository's ${TAG_MANAGER_CONFIG_FILE}, at its root, names the container, the draft, the change folder and the env file.`,
  ].join('\n');
}

type Command = 'whoami' | 'tags' | 'triggers' | 'variables' | 'show' | 'change';
const COMMANDS: ReadonlySet<string> = new Set<Command>(['whoami', 'tags', 'triggers', 'variables', 'show', 'change']);
const FROM_COMMANDS: ReadonlySet<string> = new Set(['tags', 'triggers', 'variables', 'show']);
const SHOW_KINDS: Readonly<Record<string, Kind>> = { tag: 'tags', trigger: 'triggers', variable: 'variables' };
const FROM: ReadonlySet<string> = new Set(['live', 'default', 'ours']);

const NAME_CHARS = 80;
/** A built-in trigger (All Pages and the like) has an id and is in no list. */
const ID = /^\d{1,20}$/;
const TYPE = /^[A-Za-z][A-Za-z0-9_]{0,60}$/;

interface Flags {
  readonly from?: string;
  readonly file?: string;
  readonly apply?: string;
}

interface Context {
  readonly deps: TagManagerCliDeps;
  readonly config: TagManagerConfig;
  readonly redactor: Redactor;
  readonly client: TagManagerClient;
  readonly clientEmail: string;
  readonly say: (text: string) => void;
}

// --- reading what the API sent ----------------------------------------------------

const shaped = (value: unknown, shape: RegExp): string => {
  const text = asString(value);
  return text !== null && shape.test(text) ? text : '?';
};

/** Text a person wrote (a name, an event), made safe to print. */
function shown(ctx: Context, value: string | null): string {
  if (value === null) return '';
  const text = foreignText(ctx.redactor, value, NAME_CHARS + 1);
  return text.length > NAME_CHARS ? `${text.slice(0, NAME_CHARS)}…` : text;
}

/** The dataLayer event a custom event trigger waits for, when it waits for exactly one. */
function eventOf(trigger: Entity): string | null {
  const filters = asArray(trigger.customEventFilter);
  const filter = asRecord(filters[0]);
  return filter === null || filters.length !== 1 ? null : parameterValue(filter, 'arg1');
}

function triggerNames(ctx: Context, state: State, tag: Entity): string {
  const ids = asArray(tag.firingTriggerId).map((id) => shaped(id, ID));
  const named = ids.map((id) => {
    const trigger = state.triggers.find((item) => item.triggerId === id);
    return trigger === undefined ? `built-in ${id}` : shown(ctx, trigger.name);
  });
  return named.length === 0 ? '-' : named.join(' + ');
}

// --- the reports ------------------------------------------------------------------

async function whoami(ctx: Context): Promise<void> {
  const container = await ctx.client.container();
  const status = await ctx.client.draftStatus();
  const draft = { none: 'none yet: --apply makes it', ours: 'there', taken: 'a draft of that name is there that this CLI did not make: a change is refused' }[status];
  ctx.say(field('Service account', ctx.clientEmail));
  ctx.say(field('Container', `${ctx.config.container}  ${shown(ctx, container.name)}`));
  ctx.say(field('Published', `version ${(await ctx.client.live()).id}`));
  ctx.say(field('Our draft', `"${ctx.config.workspace}": ${draft}`));
  ctx.say(field('API', 'Tag Manager API v2; this CLI edits its own draft only, with --apply <code>, and cannot publish'));
}

/** What `--from` names, and where it is from, in words. */
async function read(ctx: Context, flags: Flags, kinds: readonly Kind[]): Promise<State> {
  const from = flags.from ?? 'default';
  if (from === 'live') {
    const version = await ctx.client.live();
    ctx.say(`${ctx.config.container} · published version ${version.id}`);
    return version;
  }
  const name = from === 'ours' ? ctx.config.workspace : DEFAULT_WORKSPACE;
  const state = await ctx.client.readWorkspace(name, kinds);
  if (state === null) throw new GoogleAdsCliError('NO_DRAFT', `The container has no draft named "${name}".`, from === 'ours' ? 'The first --apply makes it, and Tag Manager removes it when it is published.' : '--from live reads the published version.');
  ctx.say(`${ctx.config.container} · draft "${name}"`);
  return state;
}

async function tags(ctx: Context, flags: Flags): Promise<void> {
  const state = await read(ctx, flags, ['tags', 'triggers']);
  const rows = state.tags.map((tag) => [
    shaped(tag.tagId, ID),
    shaped(tag.type, TYPE),
    tag.paused === true ? 'paused' : '',
    shown(ctx, parameterValue(tag, 'eventName')),
    triggerNames(ctx, state, tag),
    shown(ctx, tag.name),
  ]);
  for (const line of table(['id', 'type', 'paused', 'event', 'fires on', 'name'], rows)) ctx.say(line);
}

async function triggers(ctx: Context, flags: Flags): Promise<void> {
  const state = await read(ctx, flags, ['triggers']);
  const rows = state.triggers.map((trigger) => [shaped(trigger.triggerId, ID), shaped(trigger.type, TYPE), shown(ctx, eventOf(trigger)), shown(ctx, trigger.name)]);
  for (const line of table(['id', 'type', 'event', 'name'], rows)) ctx.say(line);
}

async function variables(ctx: Context, flags: Flags): Promise<void> {
  const state = await read(ctx, flags, ['variables']);
  const rows = state.variables.map((variable) => [shaped(variable.variableId, ID), shaped(variable.type, TYPE), variable.type === 'v' ? shown(ctx, parameterValue(variable, 'name')) : '', shown(ctx, variable.name)]);
  for (const line of table(['id', 'type', 'dataLayer key', 'name'], rows)) ctx.say(line);
}

async function show(ctx: Context, flags: Flags, positionals: readonly string[]): Promise<void> {
  const [kind = '', name = ''] = positionals;
  const list = SHOW_KINDS[kind]!;
  const state = await read(ctx, flags, [list]);
  const found = state[list].filter((entity) => entity.name === name);
  if (found.length === 0) throw new GoogleAdsCliError('NOT_FOUND', `There is no ${kind} of that name.`, `${list} lists them.`);
  for (const entity of found) ctx.say(foreignJson(ctx.redactor, entity));
}

// --- the change -------------------------------------------------------------------

/** The text of a change file, `<changeDir>/<name>.json` inside the repository. */
function specSource(ctx: Context, flags: Flags): string {
  const path = flags.file ?? '';
  if (!specPath(ctx.config.changeDir).test(path)) throw usageError(`change takes --file ${ctx.config.changeDir}/<name>.json, a path inside the repository.`);
  const source = ctx.deps.readText(join(ctx.deps.repoRoot, path));
  if (source === null) throw new GoogleAdsCliError('SPEC_NOT_FOUND', `There is no ${path}.`);
  return source;
}

/** What a change is worked out from: our draft, or, when there is none, the published version a new draft starts from. */
async function changeBase(ctx: Context): Promise<{ readonly state: State; readonly words: string; readonly isDraft: boolean }> {
  const draft = await ctx.client.readDraft();
  if (draft !== null) return { state: draft, words: `our draft "${ctx.config.workspace}", which is there already`, isDraft: true };
  const live = await ctx.client.live();
  const newest = await ctx.client.newestVersionId();
  if (newest !== live.id) {
    throw new GoogleAdsCliError('UNPUBLISHED_VERSION', `The newest version (${newest}) is not the published one (${live.id}), and a new draft would start from it: nothing was sent.`, 'The owner publishes that version, or deletes it, in Tag Manager first.');
  }
  return { state: live, words: `published version ${live.id}; a new draft "${ctx.config.workspace}" will start from it`, isDraft: false };
}

/**
 * A dry run, or with `--apply <code>` the change itself. The code is the
 * change's own: the same file against a container that changed in between makes
 * another change, whose code differs, and no tag, trigger or variable is
 * touched. A new draft is read and planned again before anything goes into it.
 */
async function runChange(ctx: Context, flags: Flags, source: string): Promise<void> {
  const spec = parseChangeSpec(source);
  const base = await changeBase(ctx);
  const { operations, lines }: Plan = planOf(spec, base.state);
  ctx.say(field('Container', ctx.config.container));
  ctx.say(field('Worked out from', base.words));
  if (operations.length === 0) {
    ctx.say('Nothing to change: all the file asks for is there already.');
    return;
  }
  for (const line of lines) ctx.say(`- ${line}`);
  ctx.say(field('Operations', String(operations.length)));
  rehearse((await ctx.client.container()).path, base.state, operations);
  const code = changeCode(ctx.config, operations);
  if (flags.apply === undefined) {
    ctx.say(`DRY RUN: nothing was changed in Tag Manager. To make exactly this change, run the same command with --apply ${code}`);
    return;
  }
  if (flags.apply !== code) {
    throw new GoogleAdsCliError('CHANGE_DIFFERS', `--apply ${flags.apply} is not this change's code (${code}): nothing was sent.`, 'The file or the container differs from the dry run that was approved. Run the dry run again, and apply what the owner approves.');
  }
  ctx.say(`APPLYING change ${code}`);
  if (base.isDraft) return sendAll(ctx, base.state, operations, lines);

  const state = await ctx.client.createDraft();
  const again = planOf(spec, state);
  if (changeCode(ctx.config, again.operations) !== flags.apply) {
    throw new GoogleAdsCliError('CHANGE_DIFFERS', `The new draft "${ctx.config.workspace}" was made and does not hold what the published version does, so this is another change: nothing was put into it.`, 'Run the dry run again: it is now worked out from that draft. Apply what the owner approves.');
  }
  rehearse((await ctx.client.container()).path, state, again.operations);
  return sendAll(ctx, state, again.operations, again.lines);
}

/** The operations, one write at a time: Tag Manager has no transaction. Called by `runChange` alone, once the code is compared. */
async function sendAll(ctx: Context, state: State, operations: readonly Operation[], lines: readonly string[]): Promise<void> {
  const draft = { path: ctx.client.draftPath() };
  const triggerIds = triggerIdsOf(state);
  let made = 0;
  try {
    for (const [index, operation] of operations.entries()) {
      const answer = await ctx.client.write(writeOf(operation, draft, triggerIds));
      made += 1;
      if (operation.kind === 'createTrigger') triggerIds.set(operation.name, asString(answer.triggerId) ?? '');
      ctx.say(`done: ${lines[index] ?? ''}`);
    }
  } catch (error) {
    ctx.say(`STOPPED after ${made} of ${operations.length}. What is done stays in the draft "${ctx.config.workspace}", and the one that failed may be in it too. The next dry run gives the rest.`);
    throw error;
  }
  ctx.say(`DONE: all ${made} are in the draft "${ctx.config.workspace}". Nothing is published: the owner reviews and publishes it in Tag Manager.`);
}

// --- the command line -------------------------------------------------------------------

const OPTIONS = {
  from: { type: 'string' },
  file: { type: 'string' },
  apply: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const;

function parseFlags(args: readonly string[]): { command: string | undefined; positionals: string[]; flags: Flags; help: boolean } {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], options: OPTIONS, allowPositionals: true, strict: true });
  } catch {
    // Not the parser's message: it quotes the argument, which could be anything that was pasted.
    throw usageError('Unknown option or a missing value. Run with --help.');
  }
  const [command, ...positionals] = parsed.positionals;
  const { from, file, apply, help } = parsed.values;
  return { command, positionals, flags: { from, file, apply }, help: help === true };
}

function checkFlags(command: string, positionals: readonly string[], flags: Flags): void {
  if (!COMMANDS.has(command)) throw usageError('Unknown command. Run with --help.');
  if (flags.from !== undefined) {
    if (!FROM_COMMANDS.has(command)) throw usageError(`--from has no meaning for ${command}.`);
    if (!FROM.has(flags.from)) throw usageError('--from is live, default or ours.');
  }
  if (flags.file !== undefined && command !== 'change') throw usageError('--file belongs to change.');
  if (flags.apply !== undefined) {
    if (command !== 'change') throw usageError(`--apply has no meaning for ${command}: it only reads.`);
    if (!/^[0-9a-f]{12}$/.test(flags.apply)) throw usageError('--apply takes the code the dry run printed (12 characters, 0-9 and a-f).');
  }
  if (command === 'show') {
    if (positionals.length !== 2 || !Object.hasOwn(SHOW_KINDS, positionals[0]!)) throw usageError('show takes tag, trigger or variable, and a name in quotes.');
  } else if (positionals.length !== 0) {
    throw usageError(`${command} takes no positional arguments.`);
  }
}

export function runTagManagerCli(deps: TagManagerCliDeps): Promise<number> {
  return runRedacted(deps, async ({ redactor, out, err }) => {
    const { command, positionals, flags, help } = parseFlags(deps.args);
    if (help || command === undefined) {
      // The usage names the config's folder, and is printed all the same where the config cannot be read.
      let config: TagManagerConfig | null = null;
      try {
        config = loadTagManagerConfig(deps.readText, deps.repoRoot);
      } catch (error) {
        if (!(error instanceof GoogleAdsCliError)) throw error;
      }
      (help ? out : err)(usage(config));
      return help ? EXIT_OK : EXIT_USAGE;
    }
    checkFlags(command, positionals, flags);

    const config = loadTagManagerConfig(deps.readText, deps.repoRoot);
    const envFiles = envFilesFor(config, deps.repoRoot, deps.envFileOverride(config.envFileVariable), deps.gitCommonDir);
    const settings = loadKey(envFiles, deps.readText, config);
    teachKey(redactor, settings);
    const tokens = new TokenSource({
      key: settings.key,
      access: flags.apply === undefined ? 'tagManagerRead' : 'tagManagerEdit',
      redactor,
      now: deps.now,
      fetchImpl: deps.fetchImpl,
      tokenUrl: deps.tokenUrl,
      timeoutMs: deps.timeoutMs,
    });
    const ctx: Context = {
      deps,
      config,
      redactor,
      clientEmail: settings.key.clientEmail,
      say: out,
      client: new TagManagerClient({ tokens, target: config, redactor, fetchImpl: deps.fetchImpl, baseUrl: deps.tagManagerBase, timeoutMs: deps.timeoutMs }),
    };

    switch (command as Command) {
      case 'whoami':
        await whoami(ctx);
        break;
      case 'tags':
        await tags(ctx, flags);
        break;
      case 'triggers':
        await triggers(ctx, flags);
        break;
      case 'variables':
        await variables(ctx, flags);
        break;
      case 'show':
        await show(ctx, flags, positionals);
        break;
      case 'change':
        await runChange(ctx, flags, specSource(ctx, flags));
        break;
    }
    return EXIT_OK;
  });
}
