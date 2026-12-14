import type { FastifyPluginAsync } from 'fastify';
import { setup } from '@ninedeploy/schemas';
import { adoptSetupAcmeEmail } from '../lib/setupAcme.js';
import { createFirstAdmin } from './auth.js';
import { authRoutes } from './auth.js';
import { aboutRoutes } from './about.js';
import { activityRoutes } from './activity.js';
import { alertRoutes } from './alerts.js';
import { monitorRoutes, publicStatusRoutes, statusPageRoutes } from './uptime.js';
import { dashboardRoutes } from './dashboard.js';
import { onboardingRoutes } from './onboarding.js';
import { attachmentRoutes, databasesRoutes } from './databases.js';
import { environmentRoutes } from './environments.js';
import { aiRoutes } from './ai.js';
import { studioProxyRoutes } from './studioProxy.js';
import { backupRoutes, databaseBackupRoutes } from './backups.js';
import { databaseBackupPolicyRoutes } from './backupPolicy.js';
import { databasePublicAccessRoutes } from './databasePublicAccess.js';
import { databaseImportRoutes } from './databaseImports.js';
import { databaseUpgradeRoutes } from './databaseUpgrades.js';
import { databaseStandbyRoutes } from './databaseStandbys.js';
import { databaseVersionRoutes } from './databaseVersions.js';
import { volumeImportRoutes } from './volumeImports.js';
import { pgbouncerRoutes } from './pgbouncer.js';
import { pitrRoutes } from './pitr.js';
import { logSearchRoutes } from './logSearch.js';
import { backupDestinationRoutes } from './backupDestinations.js';
import { buildCacheRoutes } from './buildCache.js';
import { brandingRoutes } from './branding.js';
import { configPresetsRoutes } from './configPresets.js';
import { deploysRoutes } from './deploys.js';
import { domainIndexRoutes } from './domainIndex.js';
import { domainPresetsRoutes } from './domainPresets.js';
import { domainsRoutes } from './domains.js';
import { domainTransferStartRoutes, domainTransferTokenRoutes } from './domainTransfers.js';
import { envRoutes, envSearchRoutes, projectEnvRoutes } from './env.js';
import { sourceUploadRoutes } from './sourceUploads.js';
import { publicBadgeRoutes, serviceBadgeRoutes } from './badges.js';
import { hostAddressRoutes } from './hostAddresses.js';
import { hostIpRoutes } from './hostIps.js';
import { publicDeployHookRoutes, serviceDeployHookRoutes } from './deployHooks.js';
import { serviceFileRoutes } from './serviceFiles.js';
import { hookReceiveRoutes, webhookMgmtRoutes } from './hooks.js';
import { githubAppHookRoutes } from './githubAppHooks.js';
import { serviceGithubRoutes } from './serviceGithub.js';
import { insightsRoutes, serviceInsightsRoutes } from './insights.js';
import { jobRoutes } from './jobs.js';
import { ciRunnerAdminRoutes, ciRunnerProtocolRoutes, ciServiceRoutes } from './ci.js';
import { serverRoutes } from './servers.js';
import { nodeOsUpdateRoutes, osUpdateRoutes } from './osUpdates.js';
import { cloudRoutes } from './cloud.js';
import { deployFreezeRoutes } from './deployFreezes.js';
import { panelAccessRoutes } from './panelAccess.js';
import { credentialRoutes } from './credentials.js';
import { usageRoutes } from './usage.js';
import { imageScanPolicyRoutes, serviceImageScanRoutes } from './imageScans.js';
import { databaseTunnelRoutes } from './databaseTunnel.js';
import { serviceTunnelRoutes } from './serviceTunnel.js';
import { pendingChangeRoutes } from './pendingChanges.js';
import { restartLimitRoutes } from './restartLimit.js';
import { gitPollRoutes } from './gitPoll.js';
import { serviceCapabilityRoutes } from './serviceCapabilities.js';
import { mcpEndpointRoutes, mcpPolicyRoutes } from './mcpHttp.js';
import { mcpOAuthConsentRoutes, mcpOAuthServerRoutes } from './mcpOAuth.js';
import { serviceMaintenanceRoutes } from './maintenance.js';
import { inlineDockerfileRoutes } from './inlineDockerfile.js';
import { serviceMoveRoutes } from './serviceMoveWithData.js';
import { instanceGitopsRoutes } from './instanceGitops.js';
import { serviceErrorRoutes } from './errorIngest.js';
import { domainComposeRouteRoutes } from './composeRoutes.js';
import { samlLoginRoutes } from './samlLogin.js';
import { domainForwardAuthRoutes, forwardAuthGrantRoutes } from './forwardAuth.js';
import { twoFactorRequirementRoutes, workspaceTwoFactorRoutes } from './twoFactorPolicy.js';
import { publicRegistryHookRoutes, serviceRegistryHookRoutes } from './registryHooks.js';
import { commitStatusRoutes } from './commitStatus.js';
import { projectRoutes } from './projects.js';
import { notificationRoutes } from './notifications.js';
import { networkRoutes } from './networks.js';
import { orchestratorsRoutes } from './orchestrators.js';
import { egressRoutes } from './egress.js';
import { ssoRoutes } from './sso.js';
import { scimManagementRoutes } from './scim.js';
import { metricRoutes, statsRoutes } from './stats.js';
import { metricHistoryRoutes } from './metricHistory.js';
import { servicesRoutes } from './services.js';
import { manifestRoutes } from './manifest.js';
import { serviceMigrationRoutes } from './serviceMigration.js';
import { serviceVolumesRoutes } from './serviceVolumes.js';
import { settingsRoutes } from './settings.js';
import { secretProviderRoutes } from './secretProviders.js';
import { configCenterRoutes } from './configCenter.js';
import { pluginRoutes } from './plugins.js';
import { menuRoutes } from './menus.js';
import { sourcesRoutes } from './sources.js';
import { githubAppsRoutes } from './githubApps.js';
import { systemRoutes } from './resources.js';
import { panelBackupRoutes } from './panelBackup.js';
import { templateRoutes } from './templates.js';
import { topologyRoutes } from './topology.js';
import { tunnelRoutes } from './tunnels.js';
import { traefikRoutes } from './traefik.js';
import { traefikCustomRoutes } from './traefikCustom.js';
import { demoRoutes } from './demo.js';
import { userRoutes } from './users.js';
import { volumeRoutes } from './volumes.js';
import { nodeVolumeFileRoutes } from './nodeVolumeFiles.js';
import { volumeBackupRoutes } from './volumeBackups.js';
import { containerRoutes } from './containers.js';
import { logDrainRoutes } from './logDrains.js';
import { housekeepingRoutes } from './housekeeping.js';
import { housekeepingImageRoutes } from './images.js';
import { doctorRoutes } from './doctor.js';
import { workspaceRoutes } from './workspaces.js';
import { emailTemplateRoutes } from './emailTemplates.js';
import { firewallRoutes } from './firewall.js';
import { acceptInvitationRoutes, invitationRoutes, publicInvitationRoutes } from './invitations.js';
import { labelRoutes } from './labels.js';
import { serviceTagRoutes } from './serviceTags.js';
import { terminalRoutes } from './terminals.js';
import { serviceTrafficRoutes, trafficRoutes } from './traffic.js';
import { openapiRoutes } from './openapi.js';
import { accessGrantRoutes, accessMeRoutes, projectAccessRoutes } from './accessGrants.js';
import { serverSwarmRoutes, swarmRoutes } from './swarm.js';
import { serverRolesRoutes } from './serverRoles.js';
import { servicePlacementRoutes } from './servicePlacement.js';
import { deploymentTransferRoutes, imageTransferRoutes } from './imageTransfers.js';

/** All versioned API routes, mounted under /v1. */
export const apiRoutes: FastifyPluginAsync = async (app) => {
  // Bootstrap: create the first admin user. Only succeeds when no users exist.
  // Rate-limited tighter than the global default to deter setup-race attacks.
  // A2: `acmeEmail` (optional) becomes the Let's Encrypt email once the account exists.
  app.post('/setup', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
    const input = setup.parse(req.body);
    const session = await createFirstAdmin(app.db, input);
    if (input.acmeEmail) await adoptSetupAcmeEmail(app.db, session.user.id, input.acmeEmail, app.log);
    return session;
  });

  // Public webhook receiver (auto-deploy on verified push).
  await app.register(hookReceiveRoutes, { prefix: '/hooks' });
  // GitHub App deliveries (0.13). The two-segment path never collides with
  // the per-service `/hooks/:id` (a static segment outranks a parameter).
  await app.register(githubAppHookRoutes, { prefix: '/hooks/github-app' });

  await app.register(authRoutes, { prefix: '/auth' });
  // G1.4: what the workspace 2FA policies ask of this session.
  await app.register(twoFactorRequirementRoutes, { prefix: '/auth/2fa' });
  // G3.6: SAML sign-in (SP-initiated, verified with node-saml)
  await app.register(samlLoginRoutes, { prefix: '/auth/saml' });
  // Public invitation routes (token-only access) MUST be registered before the
  // authenticated workspace routes so that the unmatched :token path resolves
  // here, not as a /workspaces/:id sub-route.
  await app.register(publicInvitationRoutes);
  // Authenticated accept route — public path, but requires a valid session.
  await app.register(acceptInvitationRoutes);
  await app.register(workspaceRoutes, { prefix: '/workspaces' });
  await app.register(workspaceTwoFactorRoutes, { prefix: '/workspaces' });
  // Email template overrides (G-30) — workspace-scoped.
  // The /:wid path is owned by workspaceRoutes; the new
  // module re-uses it as the prefix and the routes add
  // the /:wid/email-templates suffix.
  await app.register(emailTemplateRoutes, { prefix: '/workspaces' });
  // Workspace-scoped invitation management (auth required) piggy-backs on the
  // workspaces prefix so callers see a single /v1/workspaces/:id/invitations.
  await app.register(invitationRoutes, { prefix: '/workspaces' });
  // Project / environment access grants under /workspaces/:wid/access-grants
  // (0.15, DESIGN §4.4); workspace admin.
  await app.register(accessGrantRoutes, { prefix: '/workspaces' });
  // The caller's own grants and guest workspaces (0.15).
  await app.register(accessMeRoutes, { prefix: '/access' });
  await app.register(userRoutes, { prefix: '/users' });
  await app.register(demoRoutes, { prefix: '/demo' });
  await app.register(projectRoutes, { prefix: '/projects' });
  await app.register(projectEnvRoutes, { prefix: '/projects' });
  // Who reaches a project, and through what (0.15, DESIGN §4.4).
  await app.register(projectAccessRoutes, { prefix: '/projects' });
  await app.register(activityRoutes, { prefix: '/activity' });
  await app.register(alertRoutes, { prefix: '/alerts' });
  await app.register(aboutRoutes, { prefix: '/about' });
  // The OpenAPI 3.1 document at /v1/openapi.json, behind login (0.15, DESIGN §3.1).
  await app.register(openapiRoutes);
  await app.register(notificationRoutes, { prefix: '/notifications' });
  await app.register(databasesRoutes, { prefix: '/databases' });
  await app.register(databaseBackupRoutes, { prefix: '/databases' });
  // Per-database backup schedule + retention + destination (0.12).
  await app.register(databaseBackupPolicyRoutes, { prefix: '/databases' });
  // Public database access through a TCP sidecar (0.14, DESIGN §1.2).
  await app.register(databasePublicAccessRoutes, { prefix: '/databases' });
  // G5.8: a TCP tunnel to a panel-host database (WebSocket)
  await app.register(databaseTunnelRoutes, { prefix: '/databases' });
  // G5.8: the same tunnel to a port of a panel-host docker service
  await app.register(serviceTunnelRoutes, { prefix: '/services' });
  // Chunked dump imports into a managed database (0.14, DESIGN §3.3).
  await app.register(databaseImportRoutes, { prefix: '/databases' });
  // O2: major-version upgrades of a managed database (lib/databaseUpgrade.ts).
  await app.register(databaseUpgradeRoutes, { prefix: '/databases' });
  // N12: the release of a database that has no version (lib/databaseVersion.ts).
  await app.register(databaseVersionRoutes, { prefix: '/databases' });
  // N12: a standby of a PostgreSQL database, and its promotion (lib/databaseStandby.ts).
  await app.register(databaseStandbyRoutes, { prefix: '/databases' });
  await app.register(volumeImportRoutes, { prefix: '/services' });
  // Deployment lanes (production / staging / development) per workspace.
  await app.register(environmentRoutes, { prefix: '/environments' });
  await app.register(aiRoutes, { prefix: '/ai' });
  // Same-origin reverse proxy for the database Web Studio — serves the
  // loopback-bound studio container through the panel origin so the
  // embedded iframe works under HTTPS and CSP, and rides the panel auth.
  await app.register(studioProxyRoutes, { prefix: '/databases' });
  // PgBouncer sidecar (G-32) — per-database enable /
  // disable / status. Mounted under the same /databases
  // prefix as the rest of the per-DB routes.
  await app.register(pgbouncerRoutes, { prefix: '/databases' });
  // R3: PostgreSQL point-in-time recovery (WAL archive, base backups, recover into a new database).
  await app.register(pitrRoutes, { prefix: '/databases' });
  await app.register(backupRoutes, { prefix: '/backups' });
  await app.register(backupDestinationRoutes, { prefix: '/backup-destinations' });
  await app.register(domainIndexRoutes, { prefix: '/domains' });
  // Domain transfer (G-29): the start route lives next to
  // the other /v1/domains/* routes, the token-based
  // preview / accept / cancel live under /domain-transfers.
  await app.register(domainTransferStartRoutes, { prefix: '/domains' });
  await app.register(domainTransferTokenRoutes, { prefix: '/domain-transfers' });
  await app.register(domainPresetsRoutes, { prefix: '/domain-presets' });
  await app.register(configPresetsRoutes, { prefix: '/config-presets' });
  await app.register(networkRoutes, { prefix: '/networks' });
  await app.register(volumeRoutes, { prefix: '/volumes' });
  await app.register(nodeVolumeFileRoutes, { prefix: '/servers/:serverId/volumes' });
  await app.register(volumeBackupRoutes, { prefix: '/volumes' });
  await app.register(containerRoutes, { prefix: '/containers' });
  await app.register(containerRoutes, { prefix: '/servers/:serverId/containers', nodeRoute: true });
  // Interactive shells: sessions, the attach socket, history and settings
  // (0.15, DESIGN §1.6); operator only.
  await app.register(terminalRoutes, { prefix: '/terminals' });
  await app.register(statsRoutes, { prefix: '/stats' });
  // G4.2 OS security updates: the panel host and each node (operator only).
  await app.register(osUpdateRoutes, { prefix: '/os-updates' });
  await app.register(nodeOsUpdateRoutes, { prefix: '/servers/:serverId/os-updates' });
  // G4.3 cloud servers (Hetzner Cloud), operator only.
  await app.register(cloudRoutes, { prefix: '/cloud' });
  await app.register(deployFreezeRoutes, { prefix: '/deploy-freezes' });
  await app.register(usageRoutes, { prefix: '/usage' });
  await app.register(imageScanPolicyRoutes, { prefix: '/image-scanning' });
  // R4: remote MCP over Streamable HTTP, and its operator policy.
  await app.register(mcpPolicyRoutes, { prefix: '/mcp/policy' });
  await app.register(mcpEndpointRoutes, { prefix: '/mcp' });
  await app.register(mcpOAuthServerRoutes, { prefix: '/oauth' });
  await app.register(mcpOAuthConsentRoutes, { prefix: '/oauth' });
  // R5: CI jobs on enrolled runners.
  await app.register(ciRunnerAdminRoutes, { prefix: '/ci/runners' });
  await app.register(ciRunnerProtocolRoutes, { prefix: '/ci/runner' });
  await app.register(ciServiceRoutes, { prefix: '/services' });
  await app.register(dashboardRoutes, { prefix: '/dashboard' });
  // 0.16.1: the operator's Getting started checklist (Dashboard card).
  await app.register(onboardingRoutes, { prefix: '/onboarding' });
  await app.register(systemRoutes, { prefix: '/system' });
  await app.register(panelBackupRoutes, { prefix: '/system/panel-backup' });
  await app.register(sourcesRoutes, { prefix: '/sources' });
  // GitHub App registration and installations (0.13), operator-only.
  await app.register(githubAppsRoutes, { prefix: '/github-apps' });
  await app.register(insightsRoutes, { prefix: '/insights' });
  await app.register(settingsRoutes, { prefix: '/settings' });
  // Vault / OpenBao and AWS Secrets Manager (0.14, DESIGN §4.2), operator-only.
  await app.register(secretProviderRoutes, { prefix: '/settings/secret-providers' });
  // O4: the panel IP allow-list (enforced by plugins/panelAccess.ts).
  await app.register(panelAccessRoutes, { prefix: '/settings/panel-access' });
  // N16: every secret the panel issued, in one list for an operator.
  await app.register(credentialRoutes, { prefix: '/credentials' });
  await app.register(firewallRoutes, { prefix: '/firewall' });
  await app.register(configCenterRoutes, { prefix: '/config' });
  await app.register(buildCacheRoutes, { prefix: '/build-cache' });
  await app.register(orchestratorsRoutes, { prefix: '/orchestrators' });
  await app.register(brandingRoutes, { prefix: '/branding' });
  await app.register(egressRoutes, { prefix: '/egress' });
  await app.register(ssoRoutes, { prefix: '/sso' });
  // r153: the IdP-facing SCIM endpoint is mounted in app.ts, outside /v1.
  // This plugin already sits under /v1, so it used to land at /v1/scim/v2
  // (and the management API at /v1/v1/scim).
  await app.register(scimManagementRoutes, { prefix: '/scim' });
  await app.register(pluginRoutes, { prefix: '/plugins' });
  await app.register(menuRoutes, { prefix: '/menus' });
  await app.register(topologyRoutes, { prefix: '/topology' });
  await app.register(tunnelRoutes, { prefix: '/tunnels' });
  await app.register(templateRoutes, { prefix: '/templates' });
  await app.register(servicesRoutes, { prefix: '/services' });
  await app.register(manifestRoutes, { prefix: '/services' });
  await app.register(serviceVolumesRoutes, { prefix: '/services' });
  await app.register(deploysRoutes, { prefix: '/services' });
  await app.register(domainsRoutes, { prefix: '/services' });
  await app.register(webhookMgmtRoutes, { prefix: '/services' });
  // GitHub App link, feedback toggles and PAT → App migration (0.13).
  await app.register(serviceGithubRoutes, { prefix: '/services' });
  await app.register(attachmentRoutes, { prefix: '/services' });
  await app.register(envRoutes, { prefix: '/services' });
  // 0.16.1: deploy from an uploaded .zip / .tar.gz (own body parser and limit).
  await app.register(sourceUploadRoutes, { prefix: '/services' });
  // 0.16.1 status badges: management (member) and the public SVG (token).
  await app.register(serviceBadgeRoutes, { prefix: '/services' });
  await app.register(publicBadgeRoutes, { prefix: '/badges' });
  // 0.16.1: the panel host's IPs, for a port mapping's Host IP field.
  await app.register(hostAddressRoutes, { prefix: '/services' });
  // 0.16.1: the panel host's IP inventory (label, primary, dedicate).
  await app.register(hostIpRoutes, { prefix: '/host-ips' });
  // Deploy hooks: management (member) and the public POST (token).
  await app.register(serviceDeployHookRoutes, { prefix: '/services' });
  await app.register(serviceFileRoutes, { prefix: '/services' });
  await app.register(publicDeployHookRoutes, { prefix: '/deploy-hooks' });
  // G1.7 registry push webhooks: management (member) and the public POST (token).
  await app.register(serviceRegistryHookRoutes, { prefix: '/services' });
  // ROADMAP 0.16.8 item 8: commit statuses on GitLab, Gitea and Bitbucket.
  await app.register(commitStatusRoutes, { prefix: '/services' });
  await app.register(publicRegistryHookRoutes, { prefix: '/registry-hooks' });
  // 0.16.8 uptime monitors and status pages (operator), and the public page JSON.
  await app.register(monitorRoutes, { prefix: '/monitors' });
  await app.register(statusPageRoutes, { prefix: '/status-pages' });
  await app.register(publicStatusRoutes, { prefix: '/status' });
  await app.register(serviceInsightsRoutes, { prefix: '/services' });
  // Historical CPU/memory series for one service. `metricRoutes` is a separate
  // export from stats.ts and was never registered: `GET /v1/services/:id/metrics`
  // 404'd, so the charts on Monitoring and the service Overview tab had nothing
  // to read while the collector kept writing a row every 30 seconds.
  await app.register(metricRoutes, { prefix: '/services' });
  // Per-service request analytics, GET /services/:id/traffic (0.15, DESIGN §2.4).
  await app.register(serviceTrafficRoutes, { prefix: '/services' });
  // Multi-node (mount point M1): build placement and the image transfer
  // history per service, under the `services` scope.
  await app.register(servicePlacementRoutes, { prefix: '/services' });
  await app.register(imageTransferRoutes, { prefix: '/services' });
  await app.register(metricHistoryRoutes, { prefix: '/metric-history' });
  await app.register(envSearchRoutes, { prefix: '/env' });
  await app.register(jobRoutes, { prefix: '/services' });
  await app.register(serverRoutes, { prefix: '/servers' });
  // Multi-node (M1): build-server roles (PATCH /servers/:id) and Swarm
  // join / leave per node; operator only.
  await app.register(serverRolesRoutes, { prefix: '/servers' });
  await app.register(serverSwarmRoutes, { prefix: '/servers' });
  await app.register(logDrainRoutes, { prefix: '/log-drains' });
  // Cluster log search (G-16) — round-trips to the
  // configured Loki drain. Sits next to the log-drain
  // admin routes because it shares the URL prefix; the
  // route itself is member-only.
  await app.register(logSearchRoutes, { prefix: '/log-drains' });
  await app.register(housekeepingRoutes, { prefix: '/housekeeping' });
  // Doctor — system-wide analysis + guarded repairs. Sits next to
  // housekeeping as the other admin "clean up my host" surface.
  await app.register(doctorRoutes, { prefix: '/doctor' });
  // Image inventory + retention — sibling routes to auto-prune
  // (both live under /housekeeping). Mounted after
  // housekeepingRoutes so the existing `/prune` literal path
  // resolves first and is not shadowed by the new `/images`
  // namespace.
  await app.register(housekeepingImageRoutes, { prefix: '/housekeeping' });
  await app.register(serviceMigrationRoutes, { prefix: '/services' });
  // /services/:id/tags is mounted before /services to keep the literal path
  // ahead of any wildcard :id handler. The serviceTags module also registers
  // under /labels so the new endpoints share a router.
  await app.register(serviceTagRoutes, { prefix: '/services' });
  await app.register(serviceImageScanRoutes, { prefix: '/services' });
  // G5.2: the pending changes tray
  await app.register(pendingChangeRoutes, { prefix: '/services' });
  // G1.3: the restart-loop limit
  await app.register(restartLimitRoutes, { prefix: '/services' });
  // X2: Git polling, for a server that cannot receive webhooks
  await app.register(gitPollRoutes, { prefix: '/services' });
  // C1: what a service can use, from the same checks its routes refuse with.
  await app.register(serviceCapabilityRoutes, { prefix: '/services' });
  // G2.2: maintenance mode and custom error pages
  await app.register(serviceMaintenanceRoutes, { prefix: '/services' });
  // G1.1: a Dockerfile pasted in the panel
  await app.register(inlineDockerfileRoutes, { prefix: '/services' });
  // G3.1: move a service with its data volume
  await app.register(serviceMoveRoutes(), { prefix: '/services' });
  // G5.3: the instance as a file in a repository
  await app.register(instanceGitopsRoutes(), { prefix: '/gitops' });
  // G5.4: error issues and the Sentry DSN of a service
  await app.register(serviceErrorRoutes, { prefix: '/services' });
  // G2.1: a domain per compose service
  await app.register(domainComposeRouteRoutes, { prefix: '/domains' });
  // G2.3: panel sign-in in front of a domain
  await app.register(domainForwardAuthRoutes, { prefix: '/domains' });
  await app.register(forwardAuthGrantRoutes, { prefix: '/forward-auth' });
  await app.register(labelRoutes, { prefix: '/labels' });
  await app.register(traefikRoutes, { prefix: '' });
  // Custom dynamic config and custom certificates (0.14, DESIGN §2.5),
  // operator-only. `traefikRoutes` above owns the other /traefik paths.
  await app.register(traefikCustomRoutes, { prefix: '/traefik' });
  // Instance-wide traffic analytics: settings and summary (0.15, DESIGN §2.4);
  // operator only, opt-in.
  await app.register(trafficRoutes, { prefix: '/traffic' });
  // Multi-node (M1): the image transfers of one deployment, and the Swarm
  // cluster (operator only, opt-in).
  await app.register(deploymentTransferRoutes, { prefix: '/deployments' });
  await app.register(swarmRoutes, { prefix: '/swarm' });
};
