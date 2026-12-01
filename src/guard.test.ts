import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ENV_FILE_VARIABLE } from './config.js';
import { VARIABLES } from './credentials.js';

/**
 * Rules about the Google Ads CLI that a behaviour test cannot hold, because
 * what they prevent is a later edit that routes AROUND the defences: a
 * `console.log` that skips the redacting wrapper, a second `fetch` that puts
 * the token in a URL, a base URL read from the environment or the config that
 * would send the token to any host, a change sent without its dry run's code
 * or past the last check, a file read that is not one of the three it needs.
 * Nothing would fail until the harm was done.
 *
 * A source scan with comments removed, since several comments say why a thing
 * is not done.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(HERE, 'bin.ts');

function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

const MODULES = readdirSync(HERE)
  .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'test-support.ts' && name !== 'bin.ts')
  .sort();
const code = (name: string): string => withoutComments(readFileSync(join(HERE, name), 'utf8'));
const entry = withoutComments(readFileSync(ENTRY, 'utf8'));
const allCode = [...MODULES.map(code), entry];

const count = (text: string, pattern: RegExp): number => (text.match(pattern) ?? []).length;

describe('the Google Ads CLI sources', () => {
  it('found the modules it scans', () => {
    expect(MODULES).toEqual([
      'ads.ts',
      'auth.ts',
      'campaign-spec.ts',
      'changes.ts',
      'cli.ts',
      'config.ts',
      'conversion-spec.ts',
      'credentials.ts',
      'errors.ts',
      'http.ts',
      'index.ts',
      'period.ts',
      'redact.ts',
    ]);
  });

  it('knows three calls, and the change goes through the last check and as one transaction', () => {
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

  it('prints nothing by console, and writes to the two streams only inside the entry and the redacting wrapper', () => {
    // A call, not the word: the hints send the owner to the Cloud console.
    for (const text of allCode) expect(text).not.toMatch(/\bconsole\s*\.\s*[a-z]+\s*\(/);
    expect(count(code('cli.ts'), /\bdeps\.out\(/g)).toBe(1);
    expect(count(code('cli.ts'), /\bdeps\.err\(/g)).toBe(1);
    for (const name of MODULES.filter((module) => module !== 'cli.ts')) expect(code(name)).not.toMatch(/process\.std(?:out|err)|\.out\(|\.err\(/);
    expect(count(entry, /process\.std(?:out|err)\.write\(/g)).toBe(3);
  });

  it('reads no environment variable but the one the config names for the env file\'s path, and loads no env file wholesale', () => {
    for (const name of MODULES) expect(code(name)).not.toMatch(/process\.env|dotenv|loadEnvFile/);
    expect(entry).not.toMatch(/dotenv|loadEnvFile|process\.env\./);
    // One read, of a name the entry checks again: one that ends in _ENV_FILE, whatever the config says.
    expect(count(entry, /process\.env/g)).toBe(1);
    expect(entry).toMatch(/envFileOverride: \(name\) => \(ENV_FILE_VARIABLE\.test\(name\) \? process\.env\[name\] : undefined\),/);
    expect(code('config.ts')).toMatch(/export const ENV_FILE_VARIABLE = \/\^\[A-Z\]\[A-Z0-9_\]\{0,60\}_ENV_FILE\$\/;/);
    expect(VARIABLES.filter((variable) => ENV_FILE_VARIABLE.test(variable))).toEqual([]);
    // Asked once, for the config's variable, and only while the config is being turned into the env files' paths.
    const cli = code('cli.ts');
    expect(count(cli, /envFileOverride/g)).toBe(2);
    expect(cli).toMatch(/const envFiles = envFilesFor\(config, deps\.repoRoot, deps\.envFileOverride\(config\.envFileVariable\), deps\.gitCommonDir\);/);
  });

  it('reads three kinds of file: the config at the root, the env files, and a file in the config\'s campaign folder', () => {
    // The entry holds the one way to read a file; no module opens one itself, or loads one as a module.
    expect(count(entry, /readFileSync\(/g)).toBe(1);
    expect(entry).toMatch(/return readFileSync\(path, 'utf8'\);/);
    for (const text of allCode) expect(text).not.toMatch(/\bimport\(|\brequire\(|createReadStream|readdir|opendir|type: 'json'/);
    for (const name of MODULES) expect(code(name)).not.toMatch(/from 'node:fs'|from 'fs'|readFileSync|readFile\(/);
    // Every read goes through readText, from three places.
    const readers = Object.fromEntries(MODULES.map((name) => [name, count(code(name), /\breadText\(/g)]).filter(([, n]) => n !== 0));
    expect(readers).toEqual({ 'cli.ts': 1, 'config.ts': 1, 'credentials.ts': 1 });
    expect(code('config.ts')).toMatch(/export const CONFIG_FILE = 'google-ads\.config\.json';/);
    expect(code('config.ts')).toMatch(/text = readText\(join\(repoRoot, CONFIG_FILE\)\);/);
    expect(code('credentials.ts')).toMatch(/text = readText\(path\);/);
    // A campaign file is read only once its path is checked against the config's folder.
    expect(code('cli.ts')).toMatch(
      /if \(!specPath\(ctx\.config\.campaignDir\)\.test\(path\)\) throw usageError\([^\n]*\);\s*const source = ctx\.deps\.readText\(join\(ctx\.deps\.repoRoot, path\)\);/,
    );
    // The config is loaded from the root the entry gives, the same way for the usage and for a command.
    expect(count(code('cli.ts'), /loadConfig\(deps\.readText, deps\.repoRoot\)/g)).toBe(2);
    expect(count(code('cli.ts'), /loadConfig\(/g)).toBe(2);
    expect(entry).toMatch(/const repoRoot = process\.cwd\(\);/);
    // The one command run is git's, to find the main checkout's env file from a worktree.
    expect(count(entry, /execFileSync\(/g)).toBe(1);
    expect(entry).toMatch(/execFileSync\('git', \['rev-parse', '--path-format=absolute', '--git-common-dir'\]/);
    for (const name of MODULES) expect(code(name)).not.toMatch(/child_process|execFile|spawn|(?<![.\w])exec\(/);
  });

  it('lets the config say nothing about where a request goes, what the key is or which account it reaches', () => {
    const config = code('config.ts');
    expect(/const FIELDS = (\[[^\]]*\]) as const;/.exec(config)?.[1]).toBe("['note', 'site', 'campaignDir', 'envFile', 'envFileVariable', 'maxDailyBudget', 'maxCpc', 'questionUrl']");
    expect(config).not.toMatch(/adsBase|tokenUrl|baseUrl|ADS_BASE|TOKEN_URL|ADS_VERSION|customer|loginCustomer|GOOGLE_ADS_/i);
    // The client's limits are the config's, as loaded: no command builds its own.
    const cli = code('cli.ts');
    expect(count(cli, /new AdsClient\(/g)).toBe(1);
    expect(cli).toMatch(/limits: config,/);
    expect(count(cli, /limits:/g)).toBe(1);
  });

  it('never lets the entry choose where the key\'s signature or the token is sent', () => {
    expect(entry).not.toMatch(/adsBase|tokenUrl|baseUrl/);
    expect(code('ads.ts')).toMatch(/this\.options\.baseUrl \?\? ADS_BASE/);
    expect(code('auth.ts')).toMatch(/this\.options\.tokenUrl \?\? TOKEN_URL/);
    // The audience signed into the assertion is Google's endpoint, whatever URL a test sends it to.
    expect(code('auth.ts')).toMatch(/signAssertion\(key, now\(\), TOKEN_URL\)/);
    expect(code('ads.ts')).toMatch(/export const ADS_BASE = 'https:\/\/googleads\.googleapis\.com';/);
    expect(code('auth.ts')).toMatch(/export const TOKEN_URL = 'https:\/\/oauth2\.googleapis\.com\/token';/);
  });

  it('makes requests in one place, which follows no redirect', () => {
    const callers = MODULES.filter((name) => /\bfetchImpl\(|\bfetch\(/.test(code(name)));
    expect(callers).toEqual(['http.ts']);
    expect(count(code('http.ts'), /fetchImpl\(/g)).toBe(1);
    expect(code('http.ts')).toMatch(/redirect: 'manual'/);
    for (const text of allCode) expect(text).not.toMatch(/redirect: 'follow'/);
    // The two callers of `exchange`: the token request and the Ads client.
    expect(MODULES.filter((name) => /\bexchange\(/.test(code(name)) && name !== 'http.ts')).toEqual(['ads.ts', 'auth.ts']);
  });

  it('names the access token in one header, in ads.ts alone, and never in a URL or a body', () => {
    expect(MODULES.filter((name) => /Authorization/.test(code(name)))).toEqual(['ads.ts']);
    expect(count(code('ads.ts'), /Authorization/g)).toBe(1);
    expect(code('ads.ts')).toMatch(/Authorization: `Bearer \$\{token\}`/);
    expect(code('ads.ts')).not.toMatch(/searchParams|URLSearchParams|access_token/);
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
    for (const text of allCode) expect(text).not.toMatch(/--debug|--verbose|--force|--yes|DEBUG|VERBOSE/);
  });

  it('shows foreign text only through foreignText: Google\'s strings are redacted before they are cut', () => {
    expect(code('redact.ts')).toMatch(/export function foreignText[\s\S]*?oneLine\(redactor\.redact\(text\)\)\.slice\(0, maxChars\)/);
    for (const name of MODULES.filter((module) => module !== 'redact.ts')) expect(code(name)).not.toMatch(/oneLine\(/);
  });
});
