/**
 * What a repository may use besides the CLIs: the configs' readers, the campaign
 * and conversion files' readers and builders, and the Tag Manager change file's
 * reader, so that its own tests can hold its committed files to what the CLIs
 * would send. Nothing here reads an env file or reaches Google.
 */
export { CONFIG_FILE, MAX_CPC_LIMIT, MAX_DAILY_BUDGET_LIMIT, parseConfig, type Config, type Limits } from './config.js';
export { ENV_FILE_VARIABLE } from './config-file.js';
export {
  adTextsOf,
  campaignOperations,
  campaignSummary,
  keywordUrl,
  parseCampaignSpec,
  questionUrl,
  quoted,
  specPath,
  type AdGroupSpec,
  type AdText,
  type CampaignSpec,
  type Headline,
  type Keyword,
  type MatchType,
  type SpecRules,
} from './campaign-spec.js';
export { conversionOperations, conversionSummary, parseConversionSpec, type ConversionSpec } from './conversion-spec.js';
export { AD_TEXTS_MASK, CEILING_MASK, centsOf, centsText, changeCode, checkOperations, type Operation } from './changes.js';
export { DEFAULT_WORKSPACE, TAG_MANAGER_CONFIG_FILE, parseTagManagerConfig, type Target, type TagManagerConfig } from './tag-manager-config.js';
export { parseChangeSpec, type ChangeSpec } from './tag-manager-spec.js';
export { GoogleAdsCliError } from './errors.js';
