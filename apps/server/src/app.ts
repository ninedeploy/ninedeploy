import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { ZodError } from '@oxog/vld';
import { config } from './config.js';
import { ABOUT } from './version.js';
import { apiRoutes } from './modules/api.js';
import { scimRoutes } from './modules/scim.js';
import { mcpOAuthWellKnownRoutes } from './modules/mcpOAuth.js';
import { publicStatusHtmlRoutes } from './modules/uptime.js';
import { eventRoutes } from './modules/events.js';
import { healthRoutes } from './modules/health.js';
import { panelAllowedOrigins } from './lib/allowedOrigins.js';
import { pinoSink, setLogSink } from './lib/log.js';
import { attachRouteRegistry } from './lib/routeRegistry.js';
import { websocketServerOptions } from './lib/websocketOptions.js';
import authPlugin from './plugins/auth.js';
import panelAccessPlugin from './plugins/panelAccess.js';
import backupSchedulerPlugin from './plugins/backupScheduler.js';
import pitrSchedulerPlugin from './plugins/pitrScheduler.js';
import databaseStandbysPlugin from './plugins/databaseStandbys.js';
import autoUpdateSchedulerPlugin from './plugins/autoUpdateScheduler.js';
import githubRunnerSchedulerPlugin from './plugins/githubRunnerScheduler.js';
import ciSchedulerPlugin from './plugins/ciScheduler.js';
import cloudNodeSchedulerPlugin from './plugins/cloudNodeScheduler.js';
import imageScanSchedulerPlugin from './plugins/imageScanScheduler.js';
import { errorIngestPublicRoutes } from './modules/errorIngest.js';
import gitopsSchedulerPlugin from './plugins/gitopsScheduler.js';
import sharedCertificateSyncPlugin from './plugins/sharedCertificateSync.js';
import restartLimiterPlugin from './plugins/restartLimiter.js';
import gitPollerPlugin from './plugins/gitPoller.js';
import collectorPlugin from './plugins/collector.js';
import observabilityPlugin from './plugins/observability.js';
import uptimePlugin from './plugins/uptime.js';
import autoscalerPlugin from './plugins/autoscaler.js';
import sleeperPlugin from './plugins/sleeper.js';
import { wakeRoutes } from './modules/wake.js';
import { maintenancePageRoutes } from './modules/maintenance.js';
import { forwardAuthVerifyRoutes } from './modules/forwardAuth.js';
import dbPlugin from './plugins/db.js';
import housekeepingPlugin from './plugins/housekeeping.js';
import logShipperPlugin from './plugins/logShipper.js';
import jobSchedulerPlugin from './plugins/jobScheduler.js';
import panelBackupSchedulerPlugin from './plugins/panelBackupScheduler.js';
import kernelPlugin from './plugins/kernel.js';
import githubFeedbackPlugin from './plugins/githubFeedback.js';
import rateLimitPlugin from './plugins/rateLimit.js';
import rawBodyPlugin from './plugins/rawBody.js';
import runtimeStatePlugin from './plugins/runtimeState.js';
import fanoutRecoveryPlugin from './plugins/fanoutRecovery.js';
import primaryRecoveryPlugin from './plugins/primaryRecovery.js';
import nodeLifecyclePlugin from './plugins/nodeLifecycle.js';
import swarmRecoveryPlugin from './plugins/swarmRecovery.js';
import securityHeadersPlugin from './plugins/securityHeaders.js';
import staticFilesPlugin from './plugins/staticFiles.js';
import traefikPlugin from './plugins/traefik.js';
import { isEmptyUpdate, isNodeUnreachable, networkReason } from './lib/errors.js';
import publicDatabaseAccessPlugin from './plugins/publicDatabaseAccess.js';
import databaseImportsPlugin from './plugins/databaseImports.js';
import serviceMoveRecoveryPlugin from './plugins/serviceMoveRecovery.js';
import terminalsPlugin from './plugins/terminals.js';
import trafficAnalyticsPlugin from './plugins/trafficAnalytics.js';
import nodeDatabasesPlugin from './plugins/nodeDatabases.js';
import workerPlugin from './plugins/worker.js';

/** Translate thrown ZodErrors into a consistent 400 envelope. */
function formatZodError(error: ZodError) {
  return {
    error: {
      code: 'validation_error',
      message: 'Request validation failed',
      details: error.flatten(),
    },
  };
}

/** Build a Fastify instance — exported so tests can spin up an isolated app. */
export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    // The panel always sits behind its own Traefik in production; without
    // trusting that single hop, request.ip (and therefore every rate-limit
    // bucket and audit row) collapses onto the proxy's container IP.
    trustProxy: config.trustProxy,
    // onReady wires the whole plugin graph — including self-migration over a
    // possibly cold disk (restart overlap, container start). The 10s default
    // has flaked under load; startup legitimately takes as long as it takes.
    pluginTimeout: 30_000,
    logger: {
      // Never persist query strings. Current WebSocket clients use an auth
      // subprotocol header, while older clients may still send ?token=.
      serializers: {
        req(req: { method?: string; url: string; remoteAddress?: string; hostname?: string }) {
          const url = req.url.split('?')[0]!;
          return { method: req.method, url, remoteAddress: req.remoteAddress, hostname: req.hostname };
        },
      },
    },
    // Keep the default request budget small. The only legitimate large upload
    // is system import, which declares its own route-level limit below.
    bodyLimit: 1024 * 1024,
  });

  // Kernel, event buses and background libs log through lib/log.ts; from here
  // on their entries go to this pino logger (structured, levelled, drained)
  // instead of the console. Restored on close so a closed app's logger never
  // receives a later instance's entries (tests build many apps per process).
  const previousSink = setLogSink(pinoSink(app.log));
  app.addHook('onClose', async () => {
    setLogSink(previousSink);
  });

  // The live route table for the OpenAPI document (0.15, DESIGN §3.1). The
  // onRoute hook must exist before ANY plugin or module registers a route.
  attachRouteRegistry(app);

  // Restrict CORS to a known allowlist instead of reflecting any origin
  // (`origin: true`); see lib/allowedOrigins.ts.
  const allowedOrigins = panelAllowedOrigins();
  // F1016: a dashboard on another origin (VITE_API_URL) must be able to read
  // the repo-list diagnostic; browsers hide non-safelisted headers otherwise.
  await app.register(cors, { origin: allowedOrigins, credentials: true, exposedHeaders: ['x-nd-source-error'] });
  // D6 (0.15, owner decision O6): 1 MiB frame cap, and a non-credential
  // subprotocol is preferred over `ninedeploy.bearer.*` in the 101 echo.
  await app.register(websocket, { options: websocketServerOptions });
  await app.register(securityHeadersPlugin);
  await app.register(rateLimitPlugin);
  await app.register(rawBodyPlugin);
  await app.register(dbPlugin);
  // O4: the panel IP allow-list. It needs only the db; registered before the
  // kernel and every route so its hook covers all of them.
  await app.register(panelAccessPlugin);
  await app.register(kernelPlugin);
  // Commit statuses / PR comments for opted-in GitHub links (0.13); listens on
  // the kernel bus, so it comes after the kernel.
  await app.register(githubFeedbackPlugin);
  await app.register(authPlugin);

  app.setErrorHandler((err: FastifyError, _req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send(formatZodError(err));
    }
    if (isEmptyUpdate(err)) return reply.status(400).send({ error: { code: 'nothing_to_change', message: 'The request has nothing to change' } });
    if (isNodeUnreachable(err)) {
      app.log.warn({ err }, 'node unreachable');
      return reply.status(502).send({ error: { code: 'node_unreachable', message: `The node could not be reached: ${networkReason(err)}`.slice(0, 500) } });
    }
    const status =
      err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) app.log.error({ err }, 'request error');
    return reply.status(status).send({
      error: {
        code: err.code ?? (status === 429 ? 'rate_limited' : 'internal_error'),
        // An HttpError is written for the person at the screen ("The node could not be
        // reached: …"). Only what nobody expected stays out of a production answer.
        message: status >= 500 && config.isProd && (err as { expose?: boolean }).expose !== true ? 'Internal server error' : err.message,
      },
    });
  });

  // Public
  await app.register(healthRoutes);
  await app.register(eventRoutes);
  // Versioned API
  await app.register(apiRoutes, { prefix: '/v1' });
  // 0.16.8 public status pages (HTML), outside /v1 like the SPA routes it sits beside
  await app.register(publicStatusHtmlRoutes);
  // 0.16.11 scale to zero: the wake endpoint Traefik sends a sleeping service's requests to
  await app.register(wakeRoutes());
  // G2.2: the maintenance and custom error pages Traefik fetches from the panel
  await app.register(maintenancePageRoutes);
  // G2.3: what Traefik's forwardAuth asks for a domain behind panel sign-in
  await app.register(forwardAuthVerifyRoutes);
  // G5.4: Sentry SDKs post to /api/<project>/envelope/ of the DSN's host
  await app.register(errorIngestPublicRoutes);
  // R4: OAuth discovery for remote MCP clients sits at the origin root (RFC 8414, RFC 9728).
  await app.register(mcpOAuthWellKnownRoutes);
  // SCIM 2.0 lives OUTSIDE /v1: IdPs hardcode the RFC path `${base}/scim/v2`.
  await app.register(scimRoutes, { prefix: '/scim/v2' });
  // Background deploy worker
  await app.register(workerPlugin);
  // Traefik reverse proxy + dynamic routing
  await app.register(traefikPlugin);
  // Public database access sidecars: boot reconcile + watchdog (0.14)
  await app.register(publicDatabaseAccessPlugin);
  // Database dump imports: boot recovery + hourly expiry sweep (0.14)
  await app.register(databaseImportsPlugin);
  // N07: a move with data the previous process was running is marked failed at boot
  await app.register(serviceMoveRecoveryPlugin);
  // Terminal sessions: boot recovery + 60s reaper (0.15)
  await app.register(terminalsPlugin);
  // Traffic analytics access-log tailer, idle unless enabled (0.15)
  await app.register(trafficAnalyticsPlugin);
  // Node database status loop (multi-node, mount point M2); after kernelPlugin
  await app.register(nodeDatabasesPlugin);
  // Runtime-state reconciliation (panel status vs live containers/processes)
  await app.register(runtimeStatePlugin);
  await app.register(fanoutRecoveryPlugin);
  await app.register(primaryRecoveryPlugin);
  await app.register(nodeLifecyclePlugin);
  await app.register(swarmRecoveryPlugin);
  // Resource metrics collector
  await app.register(collectorPlugin);
  await app.register(observabilityPlugin);
  // Uptime monitors (0.16.8): idle until an operator creates one
  await app.register(uptimePlugin);
  // Autoscaling (0.16.10): idle until a service has an autoscale configuration
  await app.register(autoscalerPlugin);
  // Scale to zero (0.16.11): idle until a service has sleepAfterMinutes
  await app.register(sleeperPlugin);
  // Scheduled database backups
  await app.register(backupSchedulerPlugin);
  // R3: point-in-time recovery upkeep (idle until a PostgreSQL database turns it on)
  await app.register(pitrSchedulerPlugin);
  // N12: standby replicas of PostgreSQL databases (idle until one is built)
  await app.register(databaseStandbysPlugin);
  // Image auto-update (watchtower-style digest watch, opt-in per service)
  await app.register(autoUpdateSchedulerPlugin);
  // Self-hosted GitHub Actions runners (G4.5): idle until an App turns them on
  await app.register(githubRunnerSchedulerPlugin);
  // R5: CI lease sweep (lost runners requeue their jobs).
  await app.register(ciSchedulerPlugin);
  // G4.3: finish the rekey of cloud nodes (idle without any)
  await app.register(cloudNodeSchedulerPlugin);
  // G5.1: rescan running images on the policy's interval (off by default)
  await app.register(imageScanSchedulerPlugin);
  await app.register(gitopsSchedulerPlugin);
  // G5.7: push renewed panel certificates to node proxies (idle while sharing is off)
  await app.register(sharedCertificateSyncPlugin);
  // G1.3: stop services that keep crashing past their opt-in limit
  await app.register(restartLimiterPlugin);
  // X2: poll the repositories of services that cannot receive webhooks
  await app.register(gitPollerPlugin);
  // Periodic log/audit/notification-log retention (disk-fill prevention)
  await app.register(housekeepingPlugin);
  // Container output → configured log drains (r231: drains had no sender)
  await app.register(logShipperPlugin);
  await app.register(jobSchedulerPlugin);
  // Panel self-backup (off until an operator enables it in settings)
  await app.register(panelBackupSchedulerPlugin);

  // Web dashboard (SPA) — registered LAST so every API/WS route wins over the
  // catch-all; unknown API paths still get JSON 404s via the SPA fallback guard.
  await app.register(staticFilesPlugin);

  // About info
  void ABOUT;

  return app;
}
