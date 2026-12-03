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
import { runCli } from './cli.js';
import { start } from './entry.js';

start(runCli);
