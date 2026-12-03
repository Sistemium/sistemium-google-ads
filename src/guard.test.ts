import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SCOPES } from './auth.js';
import { ENV_FILE_VARIABLE } from './config-file.js';
import { VARIABLES } from './credentials.js';

/**
 * Rules about the two CLIs that a behaviour test cannot hold, because what they
 * prevent is a later edit that routes AROUND the defences: a `console.log` that
 * skips the redacting wrapper, a second `fetch` that puts the token in a URL, a
 * base URL read from the environment or the config that would send the token to
 * any host, a scope that lets a token publish, a change sent without its dry
 * run's code or past the last check, a file read that is not one of the three
 * kinds they need. Nothing would fail until the harm was done.
 *
 * The process itself (streams, files, the environment, git) is touched in one
 * file, `entry.ts`, which both bins start through: a bin holds nothing else.
 *
 * A source scan with comments removed, since several comments say why a thing
 * is not done.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(HERE, 'entry.ts');
const BINS = ['bin.ts', 'tag-manager-bin.ts'];

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

const MODULES = readdirSync(HERE)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'test-support.ts' && name !== 'entry.ts' && !BINS.includes(name))
  .sort();
const code = (name: string): string => withoutComments(readFileSync(join(HERE, name), 'utf8'));
const entry = withoutComments(readFileSync(ENTRY, 'utf8'));
const allCode = [...MODULES.map(code), ...BINS.map(code), entry];

const count = (text: string, pattern: RegExp): number => (text.match(pattern) ?? []).length;

describe('the sources', () => {
  it('found the modules it scans', () => {
    expect(MODULES).toEqual([
      'ads.ts',
      'auth.ts',
      'campaign-spec.ts',
      'changes.ts',
      'cli-common.ts',
      'cli.ts',
      'config-file.ts',
      'config.ts',
      'conversion-spec.ts',
      'credentials.ts',
      'errors.ts',
      'http.ts',
      'index.ts',
      'period.ts',
      'redact.ts',
      'tag-manager-check.ts',
      'tag-manager-cli.ts',
      'tag-manager-client.ts',
      'tag-manager-config.ts',
      'tag-manager-plan.ts',
      'tag-manager-spec.ts',
    ]);
  });

  it('starts each command from a bin that does nothing else, through the one entry', () => {
    const bare = (name: string): string => code(name).replace('#!/usr/bin/env node', '').trim();
    expect(bare('bin.ts')).toBe("import { runCli } from './cli.js';\nimport { start } from './entry.js';\n\nstart(runCli);");
    expect(bare('tag-manager-bin.ts')).toBe("import { start } from './entry.js';\nimport { runTagManagerCli } from './tag-manager-cli.js';\n\nstart(runTagManagerCli);");
    for (const name of MODULES) expect(code(name)).not.toMatch(/from '\.\/(?:entry|bin|tag-manager-bin)\.js'/);
  });

  it('asks for three scopes, each for its own command, and for none that publishes', () => {
    // The scopes a token can be asked for, whole: auth.ts alone spells any, and an assertion takes one by its name.
    expect(SCOPES).toEqual({
      ads: 'https://www.googleapis.com/auth/adwords',
      tagManagerRead: 'https://www.googleapis.com/auth/tagmanager.readonly',
      tagManagerEdit: 'https://www.googleapis.com/auth/tagmanager.readonly https://www.googleapis.com/auth/tagmanager.edit.containers',
    });
    const auth = code('auth.ts');
    expect(auth.match(/googleapis\.com\/auth\/[a-z.]+/g)).toEqual(['adwords', 'tagmanager.readonly', 'tagmanager.readonly', 'tagmanager.edit.containers'].map((scope) => `googleapis.com/auth/${scope}`));
    for (const name of [...MODULES, ...BINS].filter((module) => module !== 'auth.ts')) expect(code(name)).not.toMatch(/googleapis\.com\/auth|\bSCOPES\b|\bscope:/);
    expect(count(auth, /\bscope: /g)).toBe(1);
    expect(auth).toMatch(/iss: key\.clientEmail, scope: SCOPES\[access\], aud: audience/);
    for (const text of allCode) expect(text).not.toMatch(/tagmanager\.(?:publish|manage|delete|edit\.containerversions)/);
    // Each command names its own access and no other's, and only an --apply of Tag Manager may edit.
    const sources = Object.fromEntries(MODULES.map((name) => [name, count(code(name), /new TokenSource\(/g)]).filter(([, n]) => n !== 0));
    expect(sources).toEqual({ 'cli.ts': 1, 'tag-manager-cli.ts': 1 });
    expect(code('cli.ts')).toMatch(/\n\s*access: 'ads',\n/);
    expect(count(code('cli.ts'), /access:/g)).toBe(1);
    expect(code('tag-manager-cli.ts')).toMatch(/\n\s*access: flags\.apply === undefined \? 'tagManagerRead' : 'tagManagerEdit',\n/);
    expect(count(code('tag-manager-cli.ts'), /access:/g)).toBe(1);
    // And each client takes a token of its own API's access alone.
    expect(code('ads.ts')).toMatch(/readonly tokens: TokenSource<'ads'>;/);
    expect(code('tag-manager-client.ts')).toMatch(/readonly tokens: TokenSource<'tagManagerRead' \| 'tagManagerEdit'>;/);
  });

  it('knows three Ads calls, and the change goes through the last check and as one transaction', () => {
    for (const text of allCode) expect(text).not.toMatch(/:upload|:generate|Service\/|partialFailure: true/i);
    const ads = code('ads.ts');
    expect(ads.match(/this\.send\(/g)).toHaveLength(3);
    expect(ads).toMatch(/this\.send\('POST', `\/customers\/\$\{this\.options\.customerId\}\/googleAds:search`, body\)/);
    expect(ads).toMatch(/this\.send\('GET', '\/customers:listAccessibleCustomers', null\)/);
    // The check runs first, inside the one method that sends a change, and nothing else names the mutate path.
    expect(ads).toMatch(
      /async mutate\(operations: readonly Operation\[\], validateOnly: boolean\): Promise<string\[\]> \{\s*checkOperations\(operations, this\.options\.customerId, this\.options\.limits\);\s*const json = await this\.send\('POST', `\/customers\/\$\{this\.options\.customerId\}\/googleAds:mutate`, \{ mutateOperations: operations, partialFailure: false, validateOnly \}\);/,
    );
    expect(allCode.join('\n').match(/googleAds:mutate/g)).toHaveLength(1);
  });

  it('sends a change only from runChange: a dry run first, and the change only once its code matches', () => {
    const cli = code('cli.ts');
    expect(cli.match(/\.mutate\(/g)).toHaveLength(2);
    const body = /async function runChange\([\s\S]*?\n\}\n/.exec(cli)?.[0] ?? '';
    expect(body).toMatch(/if \(flags\.apply === undefined\) \{\s*await ctx\.ads\.mutate\(change\.operations, true\);[\s\S]*?return;\s*\}/);
    const guard = body.indexOf('if (flags.apply !== code)');
    const send = body.indexOf('await ctx.ads.mutate(change.operations, false)');
    expect(guard).toBeGreaterThan(0);
    expect(send).toBeGreaterThan(guard);
    expect(body).toMatch(/const code = changeCode\(change\.operations\);/);
    for (const name of MODULES.filter((module) => module !== 'cli.ts' && module !== 'ads.ts')) expect(code(name)).not.toMatch(/\.mutate\(/);
  });

  it('knows five Tag Manager reads and two writes, none of which makes a version or publishes one', () => {
    const client = code('tag-manager-client.ts');
    // Every request, in the order of the source. The lists are the workspaces, and a workspace's tags, triggers and variables.
    expect([...client.matchAll(/this\.send\(([^;]*)\);/g)].map((match) => match[1])).toEqual([
      "'GET', `accounts/containers:lookup?tagId=${this.options.target.container}`, null",
      "'GET', `${(await this.container()).path}/versions:live`, null",
      "'GET', `${(await this.container()).path}/version_headers:latest`, null",
      "'POST', `${path}/workspaces`, { name: this.options.target.workspace, description: DRAFT_DESCRIPTION }",
      'write.method, write.fingerprint === null ? write.path : `${write.path}?fingerprint=${write.fingerprint}`, write.body',
      "'GET', `${path}${query}`, null",
    ]);
    expect(count(client, /this\.send\(/g)).toBe(6);
    expect([...client.matchAll(/this\.list\(([^,]*),/g)].map((match) => match[1])).toEqual(['`${path}/workspaces`', '`${path}/${kind}`']);
    for (const text of allCode) expect(text).not.toMatch(/create_version|quick_preview|bulk_update|resolve_conflict|move_tag_id|:publish|\/publish|:sync|:revert|:combine|:undelete|:set_latest|user_permissions|\/environments|\/templates|\/gtag_config|\/destinations/);
    // Nothing else names the API's paths.
    for (const name of MODULES.filter((module) => module !== 'tag-manager-client.ts')) expect(code(name)).not.toMatch(/containers:lookup|versions:live|version_headers/);
  });

  it('sends a Tag Manager write only with the token of an --apply, into the draft the client itself opened, past the last check', () => {
    const client = code('tag-manager-client.ts');
    expect(client).toMatch(/private async send\([^)]*\): Promise<Json> \{\s*if \(method !== 'GET' && this\.options\.tokens\.access !== 'tagManagerEdit'\) throw /);
    expect(client).toMatch(/async write\(write: Write\): Promise<Json> \{\s*const draft = this\.draft;\s*if \(draft === null\) throw notRead\(\);\s*checkWrite\(write, draft\);\s*const json = await this\.send\(/);
    // The draft is set in one place, reached only by the read of a draft that is ours and by the creation of one.
    expect(count(client, /this\.draft = /g)).toBe(1);
    expect(count(client, /this\.openDraft\(/g)).toBe(2);
    expect(client).toMatch(/if \(!workspace\.ours\) \{\s*throw [\s\S]*?\}\s*return this\.openDraft\(workspace\.path\);/);
    expect(client).toMatch(/ours: found\?\.description === DRAFT_DESCRIPTION/);
    expect(client).toMatch(/export const DRAFT_DESCRIPTION = 'Made by sistemium-tag-manager\. Published by the owner, in Tag Manager\.';/);
  });

  it('changes Tag Manager only from runChange: nothing on a dry run, and nothing before the code matches, in a new draft twice', () => {
    const cli = code('tag-manager-cli.ts');
    expect(count(cli, /\.createDraft\(/g)).toBe(1);
    expect(count(cli, /\.write\(/g)).toBe(1);
    expect(count(cli, /\bsendAll\(/g)).toBe(3);
    for (const name of MODULES.filter((module) => module !== 'tag-manager-cli.ts' && module !== 'tag-manager-client.ts')) expect(code(name)).not.toMatch(/\.write\(|\.createDraft\(|\bsendAll\(/);
    const body = /async function runChange\([\s\S]*?\n\}\n/.exec(cli)?.[0] ?? '';
    const order = [
      'rehearse((await ctx.client.container()).path, base.state, operations);',
      'const code = changeCode(ctx.config, operations);',
      'if (flags.apply === undefined) {',
      'return;',
      'if (flags.apply !== code) {',
      "throw new GoogleAdsCliError('CHANGE_DIFFERS'",
      'if (base.isDraft) return sendAll(ctx, base.state, operations, lines);',
      'const state = await ctx.client.createDraft();',
      'const again = planOf(spec, state);',
      'if (changeCode(ctx.config, again.operations) !== flags.apply) {',
      "throw new GoogleAdsCliError('CHANGE_DIFFERS'",
      'rehearse((await ctx.client.container()).path, state, again.operations);',
      'return sendAll(ctx, state, again.operations, again.lines);',
    ];
    let from = 0;
    for (const step of order) {
      const at = body.indexOf(step, from);
      expect(at, step).toBeGreaterThan(-1);
      from = at + step.length;
    }
    expect(/async function sendAll\([\s\S]*?\n\}\n/.exec(cli)?.[0]).toContain('ctx.client.write(writeOf(operation, draft, triggerIds))');
  });

  it('can create three types of thing in Tag Manager, and none that holds a script', () => {
    const written = ['tag-manager-check.ts', 'tag-manager-plan.ts', 'tag-manager-spec.ts', 'tag-manager-client.ts', 'tag-manager-cli.ts'].map(code).join('\n');
    expect(code('tag-manager-check.ts')).toMatch(/export const GA4_EVENT = 'gaawe';\s*export const UNIVERSAL_ANALYTICS = 'ua';/);
    // Every type the code spells: the two above, a trigger's, a variable's, and those of a parameter and a condition.
    expect([...new Set([...written.matchAll(/\btype: '([A-Za-z]+)'/g)].map((match) => match[1]))].sort()).toEqual(['boolean', 'customEvent', 'equals', 'integer', 'list', 'map', 'string', 'template', 'v']);
    expect(written).not.toMatch(/'(?:html|jsm|img|cvt_[^']*|j|k|u|smm|remm)'/);
  });

  it('prints nothing by console, and writes to the two streams only inside the entry and the redacting wrapper', () => {
    // A call, not the word: the hints send the owner to the Cloud console.
    for (const text of allCode) expect(text).not.toMatch(/\bconsole\s*\.\s*[a-z]+\s*\(/);
    // The wrapper both commands run in: neither holds a way out of its own.
    const common = code('cli-common.ts');
    expect(common).toMatch(/const out = \(text: string\): void => deps\.out\(redactor\.redact\(text\)\);\s*const err = \(text: string\): void => deps\.err\(redactor\.redact\(text\)\);/);
    expect(count(common, /\bdeps\.out\b/g)).toBe(1);
    expect(count(common, /\bdeps\.err\b/g)).toBe(1);
    for (const name of MODULES.filter((module) => module !== 'cli-common.ts')) expect(code(name)).not.toMatch(/process\.std(?:out|err)|\.out\b|\.err\b/);
    expect(code('cli.ts')).toMatch(/return runRedacted\(deps, async \(\{ redactor, out, err \}\) => \{/);
    expect(code('tag-manager-cli.ts')).toMatch(/return runRedacted\(deps, async \(\{ redactor, out, err \}\) => \{/);
    expect(count(entry, /process\.std(?:out|err)\.write\(/g)).toBe(3);
  });

  it('reads no environment variable but the one the config names for the env file\'s path, and loads no env file wholesale', () => {
    for (const name of MODULES) expect(code(name)).not.toMatch(/process\.env|dotenv|loadEnvFile/);
    expect(entry).not.toMatch(/dotenv|loadEnvFile|process\.env\./);
    // One read, of a name the entry checks again: one that ends in _ENV_FILE, whatever the config says.
    expect(count(entry, /process\.env/g)).toBe(1);
    expect(entry).toMatch(/envFileOverride: \(name\) => \(ENV_FILE_VARIABLE\.test\(name\) \? process\.env\[name\] : undefined\),/);
    expect(code('config-file.ts')).toMatch(/export const ENV_FILE_VARIABLE = \/\^\[A-Z\]\[A-Z0-9_\]\{0,60\}_ENV_FILE\$\/;/);
    expect(VARIABLES.filter((variable) => ENV_FILE_VARIABLE.test(variable))).toEqual([]);
    // Asked once, for the config's variable, and only while the config is being turned into the env files' paths.
    expect(count(code('cli-common.ts'), /envFileOverride/g)).toBe(1);
    for (const name of ['cli.ts', 'tag-manager-cli.ts']) {
      const cli = code(name);
      expect(count(cli, /envFileOverride/g)).toBe(1);
      expect(cli).toMatch(/const envFiles = envFilesFor\(config, deps\.repoRoot, deps\.envFileOverride\(config\.envFileVariable\), deps\.gitCommonDir\);/);
    }
    // The Tag Manager CLI reads the key and no other variable.
    expect(code('tag-manager-cli.ts')).toMatch(/const settings = loadKey\(envFiles, deps\.readText, config\);/);
    expect(code('tag-manager-cli.ts')).not.toMatch(/loadSettings|VARIABLE/);
    expect(code('credentials.ts')).toMatch(/readVariables\(envFiles, readText, where, \[KEY_VARIABLE\], KEY_VARIABLE\)/);
  });

  it('reads three kinds of file: a config at the root, the env files, and a file in the config\'s campaign or change folder', () => {
    // The entry holds the one way to read a file; no module opens one itself, or loads one as a module.
    expect(count(entry, /readFileSync\(/g)).toBe(1);
    expect(entry).toMatch(/return readFileSync\(path, 'utf8'\);/);
    for (const text of allCode) expect(text).not.toMatch(/\bimport\(|\brequire\(|createReadStream|readdir|opendir|type: 'json'/);
    for (const name of MODULES) expect(code(name)).not.toMatch(/from 'node:fs'|from 'fs'|readFileSync|readFile\(/);
    // Every read goes through readText, from four places.
    const readers = Object.fromEntries(MODULES.map((name) => [name, count(code(name), /\breadText\(/g)]).filter(([, n]) => n !== 0));
    expect(readers).toEqual({ 'cli.ts': 1, 'config-file.ts': 1, 'credentials.ts': 1, 'tag-manager-cli.ts': 1 });
    expect(code('config.ts')).toMatch(/export const CONFIG_FILE = 'google-ads\.config\.json';/);
    expect(code('tag-manager-config.ts')).toMatch(/export const TAG_MANAGER_CONFIG_FILE = 'tag-manager\.config\.json';/);
    // A config's file is one of those two names, both fixed, at the root.
    expect(code('config-file.ts')).toMatch(/export type ConfigFileName = 'google-ads\.config\.json' \| 'tag-manager\.config\.json';/);
    expect(code('config-file.ts')).toMatch(/text = readText\(join\(repoRoot, file\)\);/);
    const loads = MODULES.flatMap((name) => [...code(name).matchAll(/(?<!function )readConfigFile\(([^)]*)\)/g)].map((match) => `${name}: ${match[1]}`));
    expect(loads).toEqual(["config.ts: readText, repoRoot, CONFIG_FILE, 'pnpm google-ads'", "tag-manager-config.ts: readText, repoRoot, TAG_MANAGER_CONFIG_FILE, 'pnpm tag-manager'"]);
    expect(code('credentials.ts')).toMatch(/text = readText\(path\);/);
    // A campaign file is read only once its path is checked against the config's folder.
    expect(code('cli.ts')).toMatch(
      /if \(!specPath\(ctx\.config\.campaignDir\)\.test\(path\)\) throw usageError\([^\n]*\);\s*const source = ctx\.deps\.readText\(join\(ctx\.deps\.repoRoot, path\)\);/,
    );
    expect(code('tag-manager-cli.ts')).toMatch(
      /if \(!specPath\(ctx\.config\.changeDir\)\.test\(path\)\) throw usageError\([^\n]*\);\s*const source = ctx\.deps\.readText\(join\(ctx\.deps\.repoRoot, path\)\);/,
    );
    // The config is loaded from the root the entry gives, the same way for the usage and for a command.
    expect(count(code('cli.ts'), /loadConfig\(deps\.readText, deps\.repoRoot\)/g)).toBe(2);
    expect(count(code('cli.ts'), /loadConfig\(/g)).toBe(2);
    expect(count(code('tag-manager-cli.ts'), /loadTagManagerConfig\(deps\.readText, deps\.repoRoot\)/g)).toBe(2);
    expect(count(code('tag-manager-cli.ts'), /loadTagManagerConfig\(/g)).toBe(2);
    expect(entry).toMatch(/const repoRoot = process\.cwd\(\);/);
    // The one command run is git's, to find the main checkout's env file from a worktree.
    expect(count(entry, /execFileSync\(/g)).toBe(1);
    expect(entry).toMatch(/execFileSync\('git', \['rev-parse', '--path-format=absolute', '--git-common-dir'\]/);
    for (const name of MODULES) expect(code(name)).not.toMatch(/child_process|execFile|spawn|(?<![.\w])exec\(/);
  });

  it('lets the configs say nothing about where a request goes, what the key is or which account it reaches', () => {
    const config = code('config.ts');
    expect(/const FIELDS = (\[[^\]]*\]) as const;/.exec(config)?.[1]).toBe("['note', 'site', 'campaignDir', 'envFile', 'envFileVariable', 'maxDailyBudget', 'maxCpc', 'questionUrl']");
    expect(config).not.toMatch(/adsBase|tokenUrl|baseUrl|ADS_BASE|TOKEN_URL|ADS_VERSION|customer|loginCustomer|GOOGLE_ADS_/i);
    const tagManager = code('tag-manager-config.ts');
    expect(/const FIELDS = (\[[^\]]*\]) as const;/.exec(tagManager)?.[1]).toBe("['note', 'container', 'workspace', 'changeDir', 'envFile', 'envFileVariable']");
    for (const text of [tagManager, code('config-file.ts')]) expect(text).not.toMatch(/tokenUrl|baseUrl|TOKEN_URL|TAG_MANAGER_API|scope|access|GOOGLE_ADS_/i);
    // The container and the draft a change goes to are the config's, as loaded.
    expect(count(code('tag-manager-cli.ts'), /new TagManagerClient\(/g)).toBe(1);
    expect(code('tag-manager-cli.ts')).toMatch(/new TagManagerClient\(\{ tokens, target: config, redactor,/);
    // The client's limits are the config's, as loaded: no command builds its own.
    const cli = code('cli.ts');
    expect(count(cli, /new AdsClient\(/g)).toBe(1);
    expect(cli).toMatch(/limits: config,/);
    expect(count(cli, /limits:/g)).toBe(1);
  });

  it('never lets the entry choose where the key\'s signature or the token is sent', () => {
    expect(entry).not.toMatch(/adsBase|tagManagerBase|tokenUrl|baseUrl/);
    expect(code('cli-common.ts')).not.toMatch(/adsBase|tagManagerBase|tokenUrl|baseUrl/);
    expect(code('tag-manager-client.ts')).toMatch(/`\$\{this\.options\.baseUrl \?\? TAG_MANAGER_API\}\/\$\{path\}`/);
    expect(code('tag-manager-client.ts')).toMatch(/export const TAG_MANAGER_API = 'https:\/\/tagmanager\.googleapis\.com\/tagmanager\/v2';/);
    expect(code('ads.ts')).toMatch(/this\.options\.baseUrl \?\? ADS_BASE/);
    expect(code('auth.ts')).toMatch(/this\.options\.tokenUrl \?\? TOKEN_URL/);
    // The audience signed into the assertion is Google's endpoint, whatever URL a test sends it to.
    expect(code('auth.ts')).toMatch(/signAssertion\(key, this\.options\.access, now\(\), TOKEN_URL\)/);
    expect(code('ads.ts')).toMatch(/export const ADS_BASE = 'https:\/\/googleads\.googleapis\.com';/);
    expect(code('auth.ts')).toMatch(/export const TOKEN_URL = 'https:\/\/oauth2\.googleapis\.com\/token';/);
  });

  it('makes requests in one place, which follows no redirect', () => {
    const callers = MODULES.filter((name) => /\bfetchImpl\(|\bfetch\(/.test(code(name)));
    expect(callers).toEqual(['http.ts']);
    expect(count(code('http.ts'), /fetchImpl\(/g)).toBe(1);
    expect(code('http.ts')).toMatch(/redirect: 'manual'/);
    for (const text of allCode) expect(text).not.toMatch(/redirect: 'follow'/);
    // The three callers of `exchange`: the token request and the two clients.
    expect(MODULES.filter((name) => /\bexchange\(/.test(code(name)) && name !== 'http.ts')).toEqual(['ads.ts', 'auth.ts', 'tag-manager-client.ts']);
    // A body may be missing only from the answer to a Tag Manager deletion.
    expect(code('http.ts')).toMatch(/emptyIsFine = false\)/);
    expect(code('tag-manager-client.ts')).toMatch(/DEFAULT_TIMEOUT_MS,\s*method === 'DELETE',\s*\);/);
  });

  it('names the access token in one header, made in auth.ts alone, and never in a URL or a body', () => {
    // The token itself never leaves auth.ts: a client is given the header, and puts it among the headers.
    expect(MODULES.filter((name) => /Authorization|Bearer \$\{token/.test(code(name)))).toEqual(['auth.ts']);
    const auth = code('auth.ts');
    expect(count(auth, /Authorization/g)).toBe(2);
    expect(auth).toMatch(/async authorization\(\): Promise<\{ readonly Authorization: string \}> \{\s*this\.token \?\?= this\.fetchToken\(\);\s*const token = await this\.token;\s*return \{ Authorization: `Bearer \$\{token\}` \};\s*\}/);
    expect(auth).toMatch(/private token: Promise<string> \| null = null;/);
    expect(auth).toMatch(/private async fetchToken\(\)/);
    for (const name of MODULES.filter((module) => module !== 'ads.ts' && module !== 'tag-manager-client.ts' && module !== 'auth.ts')) expect(code(name)).not.toMatch(/authorization\(/);
    for (const name of ['ads.ts', 'tag-manager-client.ts']) {
      expect(count(code(name), /authorization\(/g)).toBe(1);
      expect(code(name)).toMatch(/const headers: Record<string, string> = \{ \.\.\.\(await this\.options\.tokens\.authorization\(\)\), Accept: 'application\/json' \};/);
      // Headers are sent as headers, and read for nothing else.
      expect([...code(name).matchAll(/\bheaders\b/g)].length).toBe(name === 'ads.ts' ? 4 : 3);
      expect(code(name)).not.toMatch(/searchParams|URLSearchParams|access_token/);
    }
  });

  it('sends no developer token: Google sunset them and will refuse one in a later version', () => {
    for (const text of allCode) expect(text).not.toMatch(/['"]developer-token['"]|developerToken/);
  });

  it('writes no file', () => {
    for (const text of allCode) expect(text).not.toMatch(/writeFile|appendFile|createWriteStream|mkdir|rmSync|unlink/);
  });

  it('has no verbose or debug switch, and --apply takes a value: the change\'s code', () => {
    const options = /const OPTIONS = \{([\s\S]*?)\} as const;/.exec(code('cli.ts'))?.[1] ?? '';
    expect([...options.matchAll(/^\s*'?([a-z-]+)'?:/gm)].map((match) => match[1])).toEqual(['days', 'from', 'to', 'campaign', 'limit', 'ad-group', 'keyword', 'list', 'match', 'file', 'apply', 'help']);
    expect(options).toMatch(/apply: \{ type: 'string' \}/);
    const tagManager = /const OPTIONS = \{([\s\S]*?)\} as const;/.exec(code('tag-manager-cli.ts'))?.[1] ?? '';
    expect([...tagManager.matchAll(/^\s*'?([a-z-]+)'?:/gm)].map((match) => match[1])).toEqual(['from', 'file', 'apply', 'help']);
    expect(tagManager).toMatch(/apply: \{ type: 'string' \}/);
    for (const text of allCode) expect(text).not.toMatch(/--debug|--verbose|--force|--yes|DEBUG|VERBOSE/);
  });

  it('shows foreign text only through foreignText: Google\'s strings are redacted before they are cut', () => {
    expect(code('redact.ts')).toMatch(/export function foreignText[\s\S]*?oneLine\(redactor\.redact\(text\)\)\.slice\(0, maxChars\)/);
    for (const name of MODULES.filter((module) => module !== 'redact.ts')) expect(code(name)).not.toMatch(/oneLine\(/);
    // What is printed whole, as JSON, is redacted string by string before it is put into JSON.
    expect(code('redact.ts')).toMatch(/export function foreignJson[\s\S]*?if \(typeof inner === 'string'\) return redactor\.redact\(inner\);[\s\S]*?JSON\.stringify\(clean\(value\), null, 2\)/);
    expect(MODULES.filter((name) => /foreignJson\(/.test(code(name)))).toEqual(['redact.ts', 'tag-manager-cli.ts']);
  });
});
