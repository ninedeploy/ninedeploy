import type { HelpTopic } from '../types.js';
import { DATA_TOPICS_TR } from './data.js';
import { DATABASE_TAB_TOPICS_TR } from './databaseTabs.js';
import { DEPLOY_TOPICS_TR } from './deploy.js';
import { MISC_TOPICS_TR } from './misc.js';
import { MULTI_NODE_TOPICS_TR } from './multiNode.js';
import { NETWORK_TOPICS_TR } from './network.js';
import { OPERATIONS_TOPICS_TR } from './operations.js';
import { ORGANIZE_TOPICS_TR } from './organize.js';
import { SERVICE_TAB_TOPICS_TR } from './serviceTabs.js';
import { SETTINGS_TAB_TOPICS_TR } from './settingsTabs.js';
import { SYSTEM_TOPICS_TR } from './system.js';

/** The Turkish help topics, one for each entry of HELP_TOPICS (test/helpTurkish.test.ts). */
export const HELP_TOPICS_TR: Record<string, HelpTopic> = {
  ...MISC_TOPICS_TR,
  ...DEPLOY_TOPICS_TR,
  ...SERVICE_TAB_TOPICS_TR,
  ...ORGANIZE_TOPICS_TR,
  ...DATA_TOPICS_TR,
  ...DATABASE_TAB_TOPICS_TR,
  ...NETWORK_TOPICS_TR,
  ...SYSTEM_TOPICS_TR,
  ...SETTINGS_TAB_TOPICS_TR,
  ...OPERATIONS_TOPICS_TR,
  ...MULTI_NODE_TOPICS_TR,
};
