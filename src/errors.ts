/**
 * The only error the Google Ads CLI throws on purpose.
 *
 * Its `message` is written by this CLI, or holds Google's own `message` after a
 * redaction pass, and it carries no `cause`: a cause is where a fetch error
 * keeps what the request held. The CLI prints `code`, `message` and `hint` and
 * nothing else, so an error from anywhere else (a bug, a library) is reported
 * by its class name alone.
 */
export class GoogleAdsCliError extends Error {
  readonly code: string;
  readonly hint: string | null;

  constructor(code: string, message: string, hint: string | null = null) {
    super(message);
    this.name = 'GoogleAdsCliError';
    this.code = code;
    this.hint = hint;
  }
}

export const EXIT_OK = 0;
export const EXIT_REFUSED = 1;
export const EXIT_USAGE = 2;
