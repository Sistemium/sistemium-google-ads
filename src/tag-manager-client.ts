import type { TokenSource } from './auth.js';
import { GoogleAdsCliError } from './errors.js';
import { DEFAULT_TIMEOUT_MS, asArray, asRecord, asString, exchange, type Json } from './http.js';
import { foreignText, type Redactor } from './redact.js';
import { checkWrite, type Entity, type Write } from './tag-manager-check.js';
import type { Target } from './tag-manager-config.js';
import { draftOf, type State } from './tag-manager-plan.js';

/**
 * A narrow client for the Tag Manager API. What it guarantees, each pinned by a
 * test against a stand-in server:
 *
 * - **It knows five reads and two writes**, and builds their paths itself: the
 *   container by its public id, its workspaces, a workspace's tags, triggers and
 *   variables, the published version and the newest version's number; a new
 *   draft, and a write inside our draft. Nothing in it makes a version, and
 *   nothing publishes.
 * - **A write goes only to our own draft** of the config's container, the one
 *   this client read or created in this run, and only past `checkWrite`.
 * - **A write needs the token of an `--apply`**: with the token of a report or a
 *   dry run it is refused here, before Google would refuse it.
 * - **The access token is sent in an `Authorization: Bearer` header and nowhere
 *   else**, and nothing the other side sent is passed on as it came.
 */

/** Pinned. Tests pass another; the CLI's entry cannot, or the token could be sent to any host. */
export const TAG_MANAGER_API = 'https://tagmanager.googleapis.com/tagmanager/v2';

/** Our drafts carry this, so that a person's draft of the same name is not taken for one. It stays as it is: drafts already made carry it. */
export const DRAFT_DESCRIPTION = 'Made by sistemium-tag-manager. Published by the owner, in Tag Manager.';

/** A list that goes on longer is not read in part: a plan made from half a container would be wrong. */
const MAX_PAGES = 5;
const MAX_MESSAGE_CHARS = 300;
const ID = /^\d{1,20}$/;
const CONTAINER_PATH = /^accounts\/\d{1,20}\/containers\/\d{1,20}$/;
const PAGE_TOKEN = /^[A-Za-z0-9_\-=+/.]{1,2048}$/;
const REASON = /^[A-Za-z][A-Za-z0-9_]{2,60}$/;

const KINDS = ['tags', 'triggers', 'variables'] as const;
export type Kind = (typeof KINDS)[number];
const FIELD_OF: Readonly<Record<Kind, string>> = { tags: 'tag', triggers: 'trigger', variables: 'variable' };

export interface TagManagerClientOptions {
  readonly tokens: TokenSource<'tagManagerRead' | 'tagManagerEdit'>;
  readonly target: Target;
  readonly redactor: Redactor;
  readonly fetchImpl: typeof fetch;
  /** Tests only: the CLI's entry never sets it, or the token could be sent to any host. */
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
}

export interface Container {
  readonly path: string;
  /** As Tag Manager holds it: foreign text. */
  readonly name: string;
}

export interface Version extends State {
  /** The version's number, digits. */
  readonly id: string;
}

function unexpected(message: string): GoogleAdsCliError {
  return new GoogleAdsCliError('TAG_MANAGER_UNEXPECTED', message, 'Nothing was sent after it.');
}

function notRead(): GoogleAdsCliError {
  return new GoogleAdsCliError('CHANGE_REFUSED', 'A change was about to be sent before our draft was read.', 'A fault in the CLI, not in the container: this was not sent.');
}

function hintFor(status: number, reasons: readonly string[]): string | null {
  const has = (...wanted: string[]): boolean => wanted.some((reason) => reasons.includes(reason));
  if (has('SERVICE_DISABLED', 'accessNotConfigured')) return 'The Tag Manager API is not enabled in the service account\'s Cloud project. The owner enables it in the Cloud console.';
  if (status === 429 || has('rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'dailyLimitExceeded', 'RATE_LIMIT_EXCEEDED', 'RESOURCE_EXHAUSTED')) {
    return 'Tag Manager takes 25 requests in 100 seconds and 10,000 a day from this project. Try again in two minutes.';
  }
  if (status === 401) return 'Google refused the access token. Run whoami; the owner issues a new key if it was disabled.';
  if (status === 403 || status === 404) {
    return 'The service account may not reach this in the container. The owner adds its e-mail address in Tag Manager under Admin, User Management (the container\'s column): Read lets the CLI read, and a change needs Edit.';
  }
  if (status === 409 || status === 412) return 'Somebody edited it since it was read. Run the dry run again.';
  return null;
}

/** The entities of a list, whole. One without a name and a type would be lost from a plan, so it stops the run. */
function entities(value: unknown): Entity[] {
  return asArray(value).map((item) => {
    const record = asRecord(item);
    if (record === null || typeof record.name !== 'string' || typeof record.type !== 'string') throw unexpected('Tag Manager answered a tag, trigger or variable without a name or a type.');
    return record as Entity;
  });
}

export class TagManagerClient {
  private readonly options: TagManagerClientOptions;
  private found: Promise<Container> | null = null;
  /** Our draft, once this run has read or created it: the only place a write goes. */
  private draft: ReturnType<typeof draftOf> | null = null;

  constructor(options: TagManagerClientOptions) {
    this.options = options;
  }

  /** The config's container. */
  container(): Promise<Container> {
    this.found ??= this.findContainer();
    return this.found;
  }

  private async findContainer(): Promise<Container> {
    const json = await this.send('GET', `accounts/containers:lookup?tagId=${this.options.target.container}`, null);
    const path = asString(json.path);
    if (path === null || !CONTAINER_PATH.test(path) || json.publicId !== this.options.target.container) throw unexpected(`Tag Manager answered a container other than ${this.options.target.container}.`);
    return { path, name: asString(json.name) ?? '' };
  }

  /** The published version. */
  async live(): Promise<Version> {
    const json = await this.send('GET', `${(await this.container()).path}/versions:live`, null);
    const id = asString(json.containerVersionId);
    if (id === null || !ID.test(id)) throw unexpected('Tag Manager answered a published version without its number.');
    return { id, tags: entities(json.tag), triggers: entities(json.trigger), variables: entities(json.variable) };
  }

  /** The number of the newest version, which a new draft starts from. */
  async newestVersionId(): Promise<string> {
    const json = await this.send('GET', `${(await this.container()).path}/version_headers:latest`, null);
    const id = asString(json.containerVersionId);
    if (id === null || !ID.test(id)) throw unexpected('Tag Manager answered a newest version without its number.');
    return id;
  }

  /** What is in the workspace of that name, whoever's it is, or null when there is none. For reports: it is never written to. */
  async readWorkspace(name: string, kinds: readonly Kind[]): Promise<State | null> {
    const workspace = await this.workspaceNamed(name);
    return workspace === null ? null : this.contents(workspace.path, kinds);
  }

  /** Whether our draft is there, or a person's draft has its name. */
  async draftStatus(): Promise<'none' | 'ours' | 'taken'> {
    const workspace = await this.workspaceNamed(this.options.target.workspace);
    return workspace === null ? 'none' : workspace.ours ? 'ours' : 'taken';
  }

  /** Our draft, read whole, or null when there is none. */
  async readDraft(): Promise<State | null> {
    const workspace = await this.workspaceNamed(this.options.target.workspace);
    if (workspace === null) return null;
    if (!workspace.ours) {
      throw new GoogleAdsCliError('DRAFT_TAKEN', 'The draft the config names was not made by this CLI: nothing was sent.', 'Give "workspace" another name in the config, or ask the owner to rename that draft in Tag Manager.');
    }
    return this.openDraft(workspace.path);
  }

  /** A new draft of our own, read whole. */
  async createDraft(): Promise<State> {
    const { path } = await this.container();
    const json = await this.send('POST', `${path}/workspaces`, { name: this.options.target.workspace, description: DRAFT_DESCRIPTION });
    return this.openDraft(this.workspacePath(json.path, path));
  }

  /** Where our draft is, once this run has read or created it. */
  draftPath(): string {
    if (this.draft === null) throw notRead();
    return this.draft.path;
  }

  /** One write inside our draft, past the last check. The answer is Tag Manager's. */
  async write(write: Write): Promise<Json> {
    const draft = this.draft;
    if (draft === null) throw notRead();
    checkWrite(write, draft);
    const json = await this.send(write.method, write.fingerprint === null ? write.path : `${write.path}?fingerprint=${write.fingerprint}`, write.body);
    // A tag is written once: what was read of it is no longer what it is.
    if (write.method !== 'POST') draft.tags.delete(write.path.slice(`${draft.path}/tags/`.length));
    const trigger = asString(json.triggerId);
    if (write.path === `${draft.path}/triggers` && trigger !== null) draft.triggerIds.add(trigger);
    return json;
  }

  private async openDraft(path: string): Promise<State> {
    const state = await this.contents(path, KINDS);
    this.draft = draftOf((await this.container()).path, path, state);
    return state;
  }

  private async workspaceNamed(name: string): Promise<{ readonly path: string; readonly ours: boolean } | null> {
    const { path } = await this.container();
    const [found, another] = (await this.list(`${path}/workspaces`, 'workspace')).map(asRecord).filter((workspace) => workspace?.name === name);
    if (another !== undefined) throw unexpected('The container has more than one draft of that name.');
    return found === undefined ? null : { path: this.workspacePath(found?.path, path), ours: found?.description === DRAFT_DESCRIPTION };
  }

  private workspacePath(value: unknown, container: string): string {
    const path = asString(value);
    if (path === null || !path.startsWith(`${container}/workspaces/`) || !ID.test(path.slice(`${container}/workspaces/`.length))) throw unexpected('Tag Manager named a draft in an unexpected form.');
    return path;
  }

  private async contents(path: string, kinds: readonly Kind[]): Promise<State> {
    const state: Record<Kind, Entity[]> = { tags: [], triggers: [], variables: [] };
    for (const kind of kinds) state[kind] = entities(await this.list(`${path}/${kind}`, FIELD_OF[kind]));
    return state;
  }

  private async list(path: string, field: string): Promise<unknown[]> {
    const items: unknown[] = [];
    let query = '';
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const json = await this.send('GET', `${path}${query}`, null);
      items.push(...asArray(json[field]));
      const next = asString(json.nextPageToken);
      if (next === null || next === '') return items;
      if (!PAGE_TOKEN.test(next)) throw unexpected('Tag Manager named the next page of a list in an unexpected form.');
      query = `?pageToken=${encodeURIComponent(next)}`;
    }
    throw unexpected(`Tag Manager answered a list of more than ${MAX_PAGES} pages.`);
  }

  private async send(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body: Json | null): Promise<Json> {
    if (method !== 'GET' && this.options.tokens.access !== 'tagManagerEdit') throw new GoogleAdsCliError('CHANGE_REFUSED', 'A change was sent without --apply.', 'A fault in the CLI, not in the container: this was not sent.');
    const headers: Record<string, string> = { ...(await this.options.tokens.authorization()), Accept: 'application/json' };
    if (body !== null) headers['Content-Type'] = 'application/json';
    const { status, json } = await exchange(
      this.options.fetchImpl,
      `${this.options.baseUrl ?? TAG_MANAGER_API}/${path}`,
      { method, headers, body: body === null ? undefined : JSON.stringify(body) },
      'The Tag Manager API',
      this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      method === 'DELETE',
    );
    const failure = asRecord(json.error);
    if (failure !== null || status >= 400) throw this.refusal(status, failure);
    return json;
  }

  private refusal(status: number, failure: Json | null): GoogleAdsCliError {
    const reasons = [failure?.status, ...[...asArray(failure?.errors), ...asArray(failure?.details)].map((item) => asRecord(item)?.reason)]
      .map(asString)
      .filter((reason): reason is string => reason !== null && REASON.test(reason));
    const parts = [`HTTP ${status}`, ...new Set(reasons)].slice(0, 4);
    const text = asString(failure?.message);
    const message = text === null ? 'no message' : foreignText(this.options.redactor, text, MAX_MESSAGE_CHARS);
    return new GoogleAdsCliError('TAG_MANAGER_REFUSED', `Tag Manager refused the request (${parts.join(', ')}): ${message}`, hintFor(status, reasons));
  }
}
