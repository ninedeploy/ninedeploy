import type { DB } from '@ninedeploy/db';
import { DEFAULT_MCP_HTTP_POLICY, type McpHttpPolicy } from '@ninedeploy/schemas';
import { setSettingJson } from './settings.js';
import { readSingletonSetting } from './singletonSettings.js';

/** R4: remote MCP's on/off and read-only switches (the operator's settings row). */
const KEY = 'mcp_http';

export async function getMcpHttpPolicy(db: DB): Promise<McpHttpPolicy> {
  // N20: read through the declared shape; a malformed row is the default, now with a log.
  return (await readSingletonSetting(db, KEY)) ?? DEFAULT_MCP_HTTP_POLICY;
}

export async function setMcpHttpPolicy(db: DB, policy: McpHttpPolicy): Promise<void> {
  await setSettingJson(db, KEY, policy);
}
