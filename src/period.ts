import { GoogleAdsCliError } from './errors.js';

/**
 * The days a report covers, and how its figures are printed.
 *
 * Google Ads counts `segments.date` in the ACCOUNT's time zone, so "today" is
 * read in the zone the account reports (`customer.time_zone`), never assumed.
 */

export interface Period {
  /** Inclusive, `YYYY-MM-DD`. */
  readonly from: string;
  readonly to: string;
}

export const DEFAULT_DAYS = 7;
export const MAX_DAYS = 400;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The calendar day of `now` in `timeZone`, `YYYY-MM-DD`. */
export function dayIn(now: Date, timeZone: string): string {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  } catch {
    throw new GoogleAdsCliError('ACCOUNT_TIME_ZONE_UNKNOWN', 'The account reports a time zone this machine does not know.');
  }
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** A `YYYY-MM-DD` that names a real day, as a UTC midnight. */
function parseDay(text: string, flag: string): number {
  const time = DAY.test(text) ? Date.parse(`${text}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== text) {
    throw new GoogleAdsCliError('USAGE', `${flag} must be a day written YYYY-MM-DD.`);
  }
  return time;
}

const iso = (time: number): string => new Date(time).toISOString().slice(0, 10);
const ONE_DAY_MS = 86_400_000;

/**
 * The period of `--days`, `--from` and `--to`. `--days N` is the last N days up
 * to today, today included (default 7); `--from` and `--to` name the days
 * instead, `--to` defaulting to today. Today is the account's.
 */
export function resolvePeriod(options: { days?: string; from?: string; to?: string }, today: string): Period {
  if (options.days !== undefined && (options.from !== undefined || options.to !== undefined)) {
    throw new GoogleAdsCliError('USAGE', '--days and --from/--to name the period two ways: give one.');
  }
  const todayTime = parseDay(today, 'today');
  if (options.from === undefined && options.to === undefined) {
    const raw = options.days ?? String(DEFAULT_DAYS);
    if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > MAX_DAYS) {
      throw new GoogleAdsCliError('USAGE', `--days must be a whole number from 1 to ${MAX_DAYS}.`);
    }
    return { from: iso(todayTime - (Number(raw) - 1) * ONE_DAY_MS), to: today };
  }
  if (options.from === undefined) throw new GoogleAdsCliError('USAGE', '--to needs --from.');
  const from = parseDay(options.from, '--from');
  const to = options.to === undefined ? todayTime : parseDay(options.to, '--to');
  if (from > to) throw new GoogleAdsCliError('USAGE', '--from is after --to.');
  if (to > todayTime) throw new GoogleAdsCliError('USAGE', '--to is after today in the account\'s time zone.');
  if ((to - from) / ONE_DAY_MS + 1 > MAX_DAYS) throw new GoogleAdsCliError('USAGE', `A period is at most ${MAX_DAYS} days.`);
  return { from: iso(from), to: iso(to) };
}

/** The GAQL condition for a period. Both ends were built here, so nothing foreign reaches the query. */
export function duringPeriod(period: Period): string {
  return `segments.date BETWEEN '${period.from}' AND '${period.to}'`;
}

/** A number Google sends as an int64 string, a number, or not at all. */
export function numberOf(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) return Number(value);
  return 0;
}

/** Micros of the account's currency (Google's unit for money) as an amount with two decimals. */
export function money(micros: unknown): string {
  return (numberOf(micros) / 1_000_000).toFixed(2);
}

export function whole(value: unknown): string {
  return String(Math.round(numberOf(value)));
}

/** Conversions are fractional when they are attributed across clicks. */
export function conversions(value: unknown): string {
  const n = numberOf(value);
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/** A share Google sends as a fraction (ctr), as a percentage. */
export function percent(fraction: unknown): string {
  return `${(numberOf(fraction) * 100).toFixed(2)}%`;
}
