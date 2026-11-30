import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * r222 guard: `audit()` is the fan-out point — it writes the audit log AND
 * feeds notifications, the live activity feed and the plugin event bus. A
 * mutation route that skips it is invisible to all of them (env CRUD, alert
 * rules, notification channels, webhook secrets, system import/export and
 * more were). Every POST/PUT/PATCH/DELETE route in src/modules must reach
 * audit() — directly or through a helper named below — or be listed here
 * with the reason it is not a state change worth a trail.
 */
const EXEMPT: Record<string, string> = {
  'auth.ts POST /passkey/register/options': 'issues a WebAuthn challenge; the verify step is audited',
  'auth.ts POST /passkey/login/options': 'issues a WebAuthn challenge',
  'auth.ts POST /refresh': 'token rotation of an existing session',
  'auth.ts POST /logout': 'ends the caller\u2019s own session',
  'auth.ts POST /oidc/:slug/callback': 'SSO sign-in (session issuance), not a config change',
  'sso.ts POST /:name/saml-callback': 'SSO sign-in (session issuance), not a config change',
  'samlLogin.ts POST /:id/link': 'starts an IdP round-trip only; the link itself is stored and audited (auth.sso_link) by the ACS',
  'backupDestinations.ts POST /:id/test': 'connectivity probe, no state change',
  'uptime.ts POST /:id/check':
    'runs one check like the scheduler; a down/up transition it causes is audited by recordCheck (alert.monitor_down / alert.monitor_up)',
  'settings.ts POST /vault/test': 'connectivity probe, no state change',
  'services.ts POST /:id/wake': 'local wake audits service.wake in sleep.ts; node acceptance audits service.start when the durable lifecycle settles',
  'settings.ts POST /dns-records/test': 'connectivity probe, no state change',
  'settings.ts POST /dns-records/provider/test': 'G3.5: lists zones, no state change',
  'settings.ts POST /auto-url/detect-ip': 'asks a public echo service for the host IP; reads only, nothing is stored',
  'notifications.ts POST /channels/:id/test': 'sends a test message, no state change',
  'emailTemplates.ts POST /:wid/email-templates/preview': 'renders a preview, no state change',
  'services.ts POST /compose/preview': 'analyses YAML, no state change',
  'hooks.ts POST /:id': 'inbound git webhook; the deploy it queues is audited by the pipeline',
  'githubAppHooks.ts POST /:hookKey':
    'inbound GitHub App webhook; deploys are audited by the pipeline, installation/repo/rename changes by the module helpers it calls',
  'githubApps.ts POST /manifest': 'issues a signed setup state and a manifest, no state change (the completing call is audited)',
  'githubApps.ts POST /:id/installations/sync': 'audited as github_app.sync inside syncInstallations',
  'insights.ts POST /': 'repository analysis, no state change',
  'insights.ts POST /:id/insights/refresh': 're-runs repository analysis, no state change',
  'logSearch.ts POST /search': 'read (POST only for the body)',
  'templates.ts POST /:id/prepare': 'shared `queue` handler, audited as template.deploy',
  'templates.ts POST /:id/deploy': 'shared `queue` handler, audited as template.deploy',
  // 0.14: each task uncomments its entry in the same change that adds the
  // route. Not live yet because a stale entry (no such route) fails below.
  // ── 0.14 T2 proxy management ──
  'traefikCustom.ts POST /custom-config/validate': 'validates a candidate config, no state change',
  // ── end 0.14 T2 ──
  // ── 0.14 T5 secret providers ──
  // One static path per kind (an unknown kind is a plain 404), hence two entries.
  'secretProviders.ts POST /vault/test': 'connectivity probe; updates last_tested_* only',
  'secretProviders.ts POST /aws/test': 'connectivity probe; updates last_tested_* only',
  // G3.2
  'secretProviders.ts POST /gcp/test': 'connectivity probe; updates last_tested_* only',
  'secretProviders.ts POST /azure/test': 'connectivity probe; updates last_tested_* only',
  'secretProviders.ts POST /onepassword/test': 'connectivity probe; updates last_tested_* only',
  'secretProviders.ts POST /exec/test': 'runs the probe once; updates last_tested_* only',
  // ── end 0.14 T5 ──
  // 0.15 (DESIGN §1.6, §2.4, §4.4): every new mutation route audits — session
  // create / terminate, both settings PUTs, every grant write — so none is
  // exempt. The terminal attach WebSocket (GET /:id/attach) audits start and
  // end in its handler; the ROUTE matcher only sees POST/PUT/PATCH/DELETE, so
  // it needs no entry. A task that does add an exemption puts it in its block
  // in the same change that adds the route (a stale entry fails below).
  // ── 0.15 T2a terminals ──
  // ── end 0.15 T2a ──
  // ── 0.15 T2b node terminals ──
  // ── end 0.15 T2b ──
  // ── 0.15 T3 traffic ──
  // ── end 0.15 T3 ──
  // ── 0.15 T4 openapi ──
  // ── end 0.15 T4 ──
  // ── 0.15 T5 access grants ──
  // ── end 0.15 T5 ──
  // 0.16 multi-node (design §9): every new mutation audits — placement,
  // server roles, Swarm init / settings / join / leave, node volume create /
  // delete, the source `allowOnNodes` toggle, node database create — so none
  // is exempt by design. A task that does add an exemption puts it in its
  // block in the same change that adds the route (a stale entry fails below).
  // ── 0.16 T2 agent transport ──
  // ── end 0.16 T2 ──
  // ── 0.16 T3 node builds and private clones ──
  // ── end 0.16 T3 ──
  // ── 0.16 T4 build placement ──
  // ── end 0.16 T4 ──
  // ── 0.16 T5 node volumes ──
  // ── end 0.16 T5 ──
  // ── 0.16 T6 node databases ──
  // ── end 0.16 T6 ──
  // ── 0.16 T7 swarm ──
  // ── end 0.16 T7 ──
  // R4 remote MCP
  'mcpHttp.ts POST /': 'the MCP transport; each tool runs through the API route it maps to, which audits its own change',
  'mcpHttp.ts DELETE /': 'refused (405): sessions are stateless',
  'mcpOAuth.ts POST /authorize': 'issues a one-time code; the grant is audited as mcp.oauth.grant when the code is exchanged',
  // R5 runner protocol
  'ci.ts POST /attempts/:attemptId/heartbeat': 'renews a lease every 15 s; the attempt start and result are audited',
  'ci.ts POST /attempts/:attemptId/log': 'appends a log chunk; the attempt start and result are audited',
};

// importSystemArchive (lib/systemArchive.ts) audits `system.import`; the panel
// backup helpers (lib/panelBackup.ts) audit every run and restore outcome;
// setPitr (lib/pitr.ts) audits every enable, disable and retention change;
// configureRemotePitr (lib/pitrRemote.ts) audits committed operator configuration;
// rollbackDatabaseUpgrade and finalizeDatabaseUpgrade (lib/databaseUpgrade.ts)
// audit their outcome once the work is done (it can still be refused);
// provisionDatabase (modules/databases.ts) audits database creation for both routes;
// createServiceDomain and verifyServiceDomain audit both direct domain changes and cutovers;
// createStandby, removeStandby, promoteStandby and finalizeStandby (lib/databaseStandby.ts) audit each admission and outcome;
// rewindStandby (the same, the face createStandby has for the previous volume) audits the admission as database.standby_rewind;
// configureFailover (the same; setAutoFailover is its one-boolean face) audits arming, disarming and the waits of the automatic failover.
const HELPERS =
  /\baudit\(|\bdeactivateUser\(|\bregisterAccount\(|\bcreateFirstAdmin\(|\bimportSystemArchive\(|\bstartPanelBackup\(|\brestorePanelBackup\(|\bsetPitr\(|\bsetLegacyVersion\(|\bconfigureRemotePitr\(|\brollbackDatabaseUpgrade\(|\bfinalizeDatabaseUpgrade\(|\bprovisionDatabase\(|\bcreateServiceDomain\(|\bverifyServiceDomain\(|\bcreateStandby\(|\bremoveStandby\(|\bpromoteStandby\(|\bfinalizeStandby\(|\brewindStandby\(|\bconfigureFailover\(/;
const ROUTE = /\b(?:app|scope|api|r|instance|protectedScope|admin)\.(post|put|patch|delete)\b(?:<[\s\S]*?>)?\(\s*'([^']*)'/g;

describe('audit coverage (r222)', () => {
  it('every mutation route in src/modules reaches audit() or is exempt with a reason', () => {
    const dir = new URL('../src/modules/', import.meta.url);
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts')).sort()) {
      const src = readFileSync(new URL(file, dir), 'utf8');
      const hits = [...src.matchAll(ROUTE)];
      hits.forEach((m, i) => {
        const key = `${file} ${m[1]!.toUpperCase()} ${m[2]}`;
        seen.add(key);
        const body = src.slice(m.index, i + 1 < hits.length ? hits[i + 1]!.index : src.length);
        if (!HELPERS.test(body) && !EXEMPT[key]) missing.push(key);
      });
    }
    expect(missing).toEqual([]);
    // Keep the exemption list honest: a stale entry would hide a new route.
    expect(Object.keys(EXEMPT).filter((k) => !seen.has(k))).toEqual([]);
  });
});
