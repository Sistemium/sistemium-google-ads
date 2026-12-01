/**
 * What a repository may use besides the CLI: the config's reader, and the
 * campaign and conversion files' readers and builders, so that its own tests
 * can hold its committed files to what the CLI would send. Nothing here
 * reads an env file or reaches Google.
 */
export { CONFIG_FILE, ENV_FILE_VARIABLE, MAX_CPC_LIMIT, MAX_DAILY_BUDGET_LIMIT, parseConfig, type Config, type Limits } from './config.js';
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
export { GoogleAdsCliError } from './errors.js';
