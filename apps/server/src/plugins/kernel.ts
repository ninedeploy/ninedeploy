import fp from 'fastify-plugin';
import { config } from '../config.js';
import { LocalDockerDriver } from '../kernel/drivers/docker.js';
import { TraefikProxyDriver } from '../kernel/drivers/traefik.js';
import { CloudflareZoneProvider } from '../kernel/drivers/cloudflareZone.js';
import { DnsimpleProvider } from '../kernel/drivers/dnsimple.js';
import { NamecheapProvider } from '../kernel/drivers/namecheapProvider.js';
import { HetznerDnsProvider } from '../kernel/drivers/hetznerDns.js';
import { OvhProvider } from '../kernel/drivers/ovh.js';
import { PorkbunProvider } from '../kernel/drivers/porkbun.js';
import { Route53Provider } from '../kernel/drivers/route53.js';
import { getDnsCredentials } from '../lib/dnsProviderCredentials.js';
import { InlineBuildCache } from '../kernel/drivers/inlineBuildCache.js';
import { RegistryBuildCache } from '../kernel/drivers/registryBuildCache.js';
import { S3BuildCache } from '../kernel/drivers/s3BuildCache.js';
import { LocalOrchestrator } from '../kernel/drivers/localOrchestrator.js';
import { SwarmOrchestrator, sweepSwarmEnvFiles } from '../kernel/drivers/swarmOrchestrator.js';
import { IptablesEgressDriver } from '../kernel/drivers/iptablesEgressDriver.js';
import { NineDeployKernel } from '../kernel/kernel.js';
import { bridgeAuditEvents } from '../kernel/auditBridge.js';
import { eventBus } from '../lib/events.js';
import { projectBridgeCidrs } from '../lib/serviceBridge.js';
import { getDnsRecordsConfig } from '../lib/cloudflare.js';
import { getDnsimpleConfig } from '../lib/dnsimple.js';
import { getNamecheapConfig } from '../lib/namecheap.js';
import { loadInstalledPlugins } from '../kernel/pluginLoader.js';
import { CloudflareTunnelsPlugin } from '../kernel/plugins/cloudflareTunnels.js';
import { BuildCachePlugin } from '../kernel/plugins/buildCachePlugin.js';
import { ConfigPresetsPlugin } from '../kernel/plugins/configPresets.js';
import { DomainPresetsPlugin } from '../kernel/plugins/domainPresets.js';
import { ManifestGeneratorPlugin } from '../kernel/plugins/manifestGenerator.js';
import { MetricHistoryPlugin } from '../kernel/plugins/metricHistory.js';
import { NotificationsDispatcherPlugin } from '../kernel/plugins/notifications.js';
import { StickySessionPlugin } from '../kernel/plugins/stickySession.js';
import { StickyIpPlugin } from '../kernel/plugins/stickyIpPlugin.js';
import { TemplateBundlesPlugin } from '../kernel/plugins/templateBundles.js';
import { TelemetryStreamerPlugin } from '../kernel/plugins/telemetry.js';
import { WebhookOutPlugin } from '../kernel/plugins/webhookOut.js';

// Augment the Fastify types so `fastify.kernel` and `req.kernel` are typed everywhere.
declare module 'fastify' {
  interface FastifyInstance {
    kernel: NineDeployKernel;
  }
  interface FastifyRequest {
    kernel: NineDeployKernel;
  }
}

/** How long the start of the panel waits for installed plugins. */
export const PLUGIN_RESTORE_BUDGET_MS = 8000;

export default fp(
  async (fastify) => {
    if (!fastify.kernel) {
      const kernel = new NineDeployKernel(fastify.db, config);

      // Register default core drivers
      kernel.registry.registerCompute(new LocalDockerDriver());
      kernel.registry.registerProxy(new TraefikProxyDriver(fastify.db));
      // Default domain provider — reads the same global DNS settings the
      // legacy `lib/cloudflare.ts` callers already use, so a token saved via
      // Settings → DNS works here too. Gaps in configuration surface as a
      // null token, and every method on the driver will then fail with a
      // descriptive error instead of crashing the kernel.
      kernel.registry.registerDomainProvider(
        new CloudflareZoneProvider(async () => {
          try {
            const cfg = await getDnsRecordsConfig(fastify.db);
            return cfg.enabled && cfg.token ? cfg.token : null;
          } catch {
            return null;
          }
        }),
      );
      // Build caches. All three backends are registered unconditionally so
      // `plugin:build-cache:cache_name` can name any of them; each one reads
      // its own connection settings lazily on every call (the same
      // credentials-supplier shape the domain providers use), so an operator
      // can point the panel at a registry or bucket without restarting.
      // A backend with no settings saved is simply a cold cache: it misses.
      //
      // Registering them here is load-bearing. The registry and S3 drivers
      // shipped fully implemented but unregistered, so an operator who set
      // `cache_name=s3` silently got the in-memory LRU instead — the
      // written-but-never-wired failure this codebase keeps repeating.
      kernel.registry.registerBuildCache(new InlineBuildCache());
      if (fastify.db) {
        const cfg = kernel.configCenter;
        kernel.registry.registerBuildCache(
          new RegistryBuildCache({
            db: fastify.db,
            credentials: async () => {
              const url = await cfg.get<string>('plugin:build-cache:registry_url', '');
              if (!url) return null;
              return {
                url,
                repo: await cfg.get<string>('plugin:build-cache:registry_repo', 'ninedeploy/build-cache'),
                username: (await cfg.get<string>('plugin:build-cache:registry_username', '')) || undefined,
                password: (await cfg.getSecret('plugin:build-cache:registry_password')) ?? undefined,
              };
            },
          }),
        );
        kernel.registry.registerBuildCache(
          new S3BuildCache({
            config: async () => {
              const [endpoint, bucket] = await Promise.all([
                cfg.get<string>('plugin:build-cache:s3_endpoint', ''),
                cfg.get<string>('plugin:build-cache:s3_bucket', ''),
              ]);
              if (!endpoint || !bucket) return null;
              return {
                endpoint,
                bucket,
                region: await cfg.get<string>('plugin:build-cache:s3_region', 'us-east-1'),
                accessKeyId: await cfg.get<string>('plugin:build-cache:s3_access_key_id', ''),
                secretAccessKey: (await cfg.getSecret('plugin:build-cache:s3_secret_access_key')) ?? '',
                prefix: await cfg.get<string>('plugin:build-cache:s3_prefix', 'build-cache/'),
              };
            },
          }),
        );
      }
      // Default orchestrator — the local Docker driver that wraps the
      // existing `IComputeDriver` flow behind the new `IOrchestrator`
      // contract. The Swarm driver is also registered but stays
      // opt-in: an operator must explicitly switch to it because the
      // local driver is the only one that works on a single-host
      // install.
      kernel.registry.registerOrchestrator(new LocalOrchestrator());
      if (fastify.db) {
        kernel.registry.registerOrchestrator(new SwarmOrchestrator(fastify.db));
      }
      // 0.16 T7 (security review L2): Swarm env files and per-deploy client
      // configs a crashed apply left under <dataDir>/swarm go at boot.
      try {
        sweepSwarmEnvFiles();
      } catch {
        /* best effort: nothing there, or not readable */
      }
      // Default egress IP driver — iptables. Reused by the
      // StickyIpPlugin when a project has a `sticky_ip.ip` config
      // entry. Sprint 6 will add cloud-specific drivers.
      // r240: the source networks are the project's `nd-svc-<slug>` bridges,
      // and persisted rules are re-added after a reboot flushed iptables.
      const egress = new IptablesEgressDriver(
        fastify.db ? { resolveCidrs: (projectId) => projectBridgeCidrs(fastify.db, projectId) } : {},
      );
      kernel.registry.registerEgressIpDriver(egress);
      void egress
        .reapply()
        .then(({ restored, failed }) => {
          if (restored || failed) fastify.log.info({ restored, failed }, 'egress SNAT rules re-applied');
        })
        .catch(() => undefined);
      // Sibling driver for DNSimple. Mirrors the Cloudflare wiring — the
      // credentials supplier is a closure over `fastify.db`, and a missing
      // setting surfaces as `null`, so the driver fails with a descriptive
      // error rather than crashing the boot. Operators pick which driver
      // a service uses via `dns_records_provider=cloudflare|dnsimple`.
      kernel.registry.registerDomainProvider(
        new DnsimpleProvider(async () => {
          try {
            const cfg = await getDnsimpleConfig(fastify.db);
            return cfg.enabled && cfg.token && cfg.accountId
              ? { token: cfg.token, accountId: cfg.accountId }
              : null;
          } catch {
            return null;
          }
        }),
      );
      // Third sibling: Namecheap. The shape is identical to the other
      // two — a credentials supplier, a friendly error when nothing is
      // configured, and registration on the `IDomainProvider` registry
      // so the panel can pick it via `dns_records_provider=namecheap`.
      if (fastify.db) {
        kernel.registry.registerDomainProvider(
          new NamecheapProvider(async () => {
            try {
              return await getNamecheapConfig(fastify.db);
            } catch {
              return null;
            }
          }),
        );
        // G3.5: Route 53, OVH, Porkbun and Hetzner DNS. Their credentials live
        // in one encrypted setting (lib/dnsProviderCredentials.ts) and resolve
        // only for the active `dns_records_provider`, so the domain-presets
        // plugin drives them like DNSimple and Namecheap.
        const db = fastify.db;
        const creds =
          <P extends 'route53' | 'ovh' | 'porkbun' | 'hetzner'>(provider: P) =>
          () =>
            getDnsCredentials(db, provider).catch(() => null);
        kernel.registry.registerDomainProvider(new Route53Provider(creds('route53')));
        kernel.registry.registerDomainProvider(new OvhProvider(creds('ovh')));
        kernel.registry.registerDomainProvider(new PorkbunProvider(creds('porkbun')));
        kernel.registry.registerDomainProvider(new HetznerDnsProvider(creds('hetzner')));
      }

      // Register official built-in plugins
      await kernel.registerPlugin(new NotificationsDispatcherPlugin());
      await kernel.registerPlugin(new CloudflareTunnelsPlugin());
      await kernel.registerPlugin(new TelemetryStreamerPlugin());
      await kernel.registerPlugin(new TemplateBundlesPlugin());
      await kernel.registerPlugin(new ManifestGeneratorPlugin());
      await kernel.registerPlugin(new WebhookOutPlugin());
      await kernel.registerPlugin(new DomainPresetsPlugin());
      await kernel.registerPlugin(new ConfigPresetsPlugin());
      await kernel.registerPlugin(new StickySessionPlugin());
      await kernel.registerPlugin(new MetricHistoryPlugin());
      await kernel.registerPlugin(new BuildCachePlugin());
      await kernel.registerPlugin(new StickyIpPlugin());

      fastify.decorate('kernel', kernel);
      fastify.decorateRequest('kernel', {
        getter() {
          return fastify.kernel;
        },
      });

      // Feed the kernel bus from the real application event stream. Without
      // this the bus is inert: the built-in plugins subscribe to event names
      // that no code ever emitted, so they ran on every install and did
      // nothing. `audit()` is the one choke point every state change already
      // passes through — see kernel/auditBridge.ts.
      let detachAuditBridge: (() => void) | undefined;

      fastify.addHook('onReady', async () => {
        // F264: restoring operator-installed plugins is best effort. Its own
        // read failing (DB busy/locked at boot) used to abort this whole hook,
        // so boot() and the audit bridge were skipped and every built-in plugin
        // stayed deaf until a restart.
        const restoring = loadInstalledPlugins(fastify.db, kernel).catch((err: unknown) => {
          fastify.log.error({ err }, 'Failed to restore installed plugins; booting the built-ins without them');
        });
        // A plugin that never answers takes 10 s, one after the other, and
        // Fastify gives up on a start after 30 s: three such plugins kept the
        // panel from ever starting, the page to remove them included. The
        // healthy case ends long before this and nothing changes for it.
        let timer: NodeJS.Timeout | undefined;
        const late = await Promise.race([
          restoring.then(() => false),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), PLUGIN_RESTORE_BUDGET_MS);
          }),
        ]);
        clearTimeout(timer);
        if (late) fastify.log.warn('Some installed plugins are slow to start; the panel starts now and they follow');
        try {
          await kernel.boot();
          detachAuditBridge = bridgeAuditEvents((cb) => eventBus.subscribe(cb), kernel.events);
          fastify.log.info({ state: kernel.state }, 'NineDeploy microkernel booted successfully');
        } catch (err) {
          fastify.log.error({ err }, 'Failed to boot NineDeploy microkernel');
        }
      });

      fastify.addHook('onClose', async () => {
        try {
          detachAuditBridge?.();
          await kernel.shutdown();
          fastify.log.info('NineDeploy microkernel gracefully terminated');
        } catch (err) {
          fastify.log.error({ err }, 'Error shutting down NineDeploy microkernel');
        }
      });
    }
  },
  {
    name: 'ninedeploy-kernel',
  },
);
