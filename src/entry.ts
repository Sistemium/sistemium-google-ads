import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { HostDeps } from './cli-common.js';
import { ENV_FILE_VARIABLE } from './config-file.js';

/**
 * What both commands run in: the process's arguments, streams, files, one
 * environment variable and network, handed to the command. It is the only file
 * that touches any of them.
 */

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
async function main(run: (deps: HostDeps) => Promise<number>): Promise<number> {
  const repoRoot = process.cwd();
  return run({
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

export function start(run: (deps: HostDeps) => Promise<number>): void {
  main(run).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      // A command never rejects, so this is the setup failing. Not the error: its message and stack may name a path or hold a value.
      process.stderr.write('error: INTERNAL: the CLI failed to start; details are withheld on purpose.\n');
      process.exitCode = 1;
    },
  );
}
