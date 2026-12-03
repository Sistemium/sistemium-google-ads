import { EXIT_REFUSED, EXIT_USAGE, GoogleAdsCliError } from './errors.js';
import { createRedactor, type Redactor } from './redact.js';

/**
 * What the two commands share: what they are given, the one way out for text,
 * and how a table and a field are printed.
 */

/** What a command is given of the process it runs in. */
export interface HostDeps {
  /** The arguments after the script name. */
  readonly args: readonly string[];
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly now: () => Date;
  /** Null when the file does not exist. */
  readonly readText: (path: string) => string | null;
  /** The repository's root, where the CLI runs: it holds the config, the env file and the campaign files' folder. */
  readonly repoRoot: string;
  /** The value of the config's override variable (`envFileVariable`), or undefined. Asked once, for that one name. */
  readonly envFileOverride: (name: string) => string | undefined;
  /** The shared git directory (`<main checkout>/.git` in a worktree), or null outside git. */
  readonly gitCommonDir: () => string | null;
  readonly fetchImpl: typeof fetch;
}

export function usageError(message: string): GoogleAdsCliError {
  return new GoogleAdsCliError('USAGE', message);
}

/** Rows as a table: every column padded to its widest cell, the last one left free. */
export function table(headers: readonly string[], rows: ReadonlyArray<readonly string[]>, rightAligned: ReadonlySet<number> = new Set()): string[] {
  const widths = headers.map((header, column) => Math.max(header.length, ...rows.map((row) => (row[column] ?? '').length)));
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, column) => {
        if (column === cells.length - 1) return cell;
        return rightAligned.has(column) ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!);
      })
      .join('  ')
      .trimEnd();
  return [line(headers), ...rows.map(line)];
}

export function field(label: string, value: string): string {
  return `${label.padEnd(16)} ${value}`;
}

export const yesNo = (value: boolean): string => (value ? 'yes' : 'no');

function safeClassName(error: unknown): string {
  const name = error instanceof Error ? error.constructor.name : typeof error;
  return /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name) ? name : 'error';
}

export interface Streams {
  readonly redactor: Redactor;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

/**
 * A command, run with the only two ways out there are: both redact what they
 * are given. An error the package threw on purpose is printed by its code,
 * message and hint; any other by its class name alone.
 */
export async function runRedacted(deps: Pick<HostDeps, 'out' | 'err'>, body: (streams: Streams) => Promise<number>): Promise<number> {
  const redactor = createRedactor();
  const out = (text: string): void => deps.out(redactor.redact(text));
  const err = (text: string): void => deps.err(redactor.redact(text));
  try {
    return await body({ redactor, out, err });
  } catch (error) {
    if (error instanceof GoogleAdsCliError) {
      err(`error: ${error.code}: ${error.message}`);
      if (error.hint !== null) err(`hint: ${error.hint}`);
      return error.code === 'USAGE' ? EXIT_USAGE : EXIT_REFUSED;
    }
    // Not the message and not the stack: either may hold what the request held.
    err(`error: INTERNAL: an unexpected ${safeClassName(error)} was raised; its message is withheld on purpose.`);
    return EXIT_REFUSED;
  }
}
