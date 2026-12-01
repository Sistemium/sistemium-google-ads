#!/usr/bin/env node
/**
 * Read and change a Google Ads account without holding its key.
 *
 *   pnpm google-ads whoami
 *   pnpm google-ads campaigns [--days 7 | --from 2026-11-01 --to 2026-11-22]
 *   pnpm google-ads --help
 *
 * Run through the repository's own script (`"google-ads": "sistemium-google-ads"`
 * in its package.json), so that it runs at the repository's root, which holds
 * `google-ads.config.json`. A change is a dry run, which Google checks without
 * making it, until it is given `--apply <code>`, the code its dry run printed,
 * after the owner's yes in chat. No command switches a campaign on. The rules
 * for a session (never read the env file, never print a variable) are in the
 * package's README.
 *
 * GOOGLE_ADS_SERVICE_ACCOUNT_KEY, GOOGLE_ADS_CUSTOMER_ID and the optional
 * GOOGLE_ADS_LOGIN_CUSTOMER_ID come from the env file the config names, at the
 * root. A git worktree has none of its own, so the main checkout's is found
 * through the shared git directory; the config's override variable names one
 * file instead, and then no other is read.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { runCli } from './cli.js';
import { ENV_FILE_VARIABLE } from './config.js';

/** In a worktree the common git directory is the main checkout's `.git`; null outside git. */
function gitCommonDir(cwd: string): string | null {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return common === '' ? null : common;
  } catch {
    // Not a git checkout: the root's file is the only candidate.
    return null;
  }
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Everything, setup included, runs in here, so that a failure anywhere becomes the one fixed line below. */
async function main(): Promise<number> {
  const repoRoot = process.cwd();
  return runCli({
    args: process.argv.slice(2),
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
    now: () => new Date(),
    readText: readOrNull,
    repoRoot,
    envFileOverride: (name) => (ENV_FILE_VARIABLE.test(name) ? process.env[name] : undefined),
    gitCommonDir: () => gitCommonDir(repoRoot),
    fetchImpl: fetch,
  });
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    // runCli never rejects, so this is the setup failing. Not the error: its message and stack may name a path or hold a value.
    process.stderr.write('error: INTERNAL: the CLI failed to start; details are withheld on purpose.\n');
    process.exitCode = 1;
  },
);
