#!/usr/bin/env node
/**
 * Read a Google Tag Manager container and prepare changes to it, without
 * holding the service account's key and without publishing anything.
 *
 *   pnpm tag-manager whoami
 *   pnpm tag-manager change --file marketing/tag-manager/leads.json
 *   pnpm tag-manager --help
 *
 * Run through the repository's own script (`"tag-manager": "sistemium-tag-manager"`
 * in its package.json), so that it runs at the repository's root, which holds
 * `tag-manager.config.json`. A change is a dry run until it is given
 * `--apply <code>`, the code its dry run printed, after the owner's yes in chat,
 * and it goes into a draft of the CLI's own. The owner publishes, in Tag Manager.
 *
 * GOOGLE_ADS_SERVICE_ACCOUNT_KEY comes from the env file the config names, found
 * as the Ads CLI finds it; no other variable is read.
 */
import { start } from './entry.js';
import { runTagManagerCli } from './tag-manager-cli.js';

start(runTagManagerCli);
