# Instance GitOps (G5.3)

One YAML file in a git repository describes the instance:

- its projects,
- their services: identity and source, build settings, the volumes mounted into them, and the environment variables that are secret references,
- their domains,
- their databases, and which service gets which database's connection string,
- their project grants.

The panel compares the file with the instance on a schedule and shows the drift. When the drift changes, it raises an alert. On request it plans the apply (each step, before anything runs) and applies the file through the ordinary API.

It is set up under **Settings → GitOps** by an operator, or through `/v1/gitops`.

## The file

```yaml
version: "1"
projects:
  - slug: shop
    name: Shop
    workspace: main          # workspace slug; optional
    description: The web shop
    databases:
      - slug: orders                 # unique across the instance
        engine: postgres             # postgres | mysql | mariadb | redis | valkey | keydb | dragonfly | mongo | clickhouse | meilisearch | rabbitmq
        version: "17"                # optional: the engine's default release when omitted
        extensions: [pgvector]       # optional
      - slug: sessions
        engine: valkey
        node: edge-1                 # optional: a node by its name; omitted: the panel host
    services:
      - slug: api
        name: api
        type: docker         # docker | compose
        image: ghcr.io/acme/api:1.4.2
        port: 3000
        domains: [api.shop.example.com]
        databases:
          - orders                                   # the connection string in DATABASE_URL (the engine's own variable)
          - { slug: sessions, alias: VALKEY_URL }     # or in one you name
      - slug: web
        repoUrl: https://github.com/acme/web
        branch: main
        volumeMount: /data             # where the service mounts its own data volume (nd-svc-web-data)
        build:                         # the settings that differ from a build that was never set
          buildPack: static            # auto | nixpacks | dockerfile | railpack | static | paketo | heroku
          buildCmd: pnpm build
          outputDir: dist
        secrets:                       # environment variables whose whole value is a secret reference
          STRIPE_KEY: '${{vault:prod/web#stripe}}'
        volumes:
          - { create: uploads, path: /app/uploads }                  # the service's own volume: nd-svc-web-uploads
          - { name: nd-svc-api-data, path: /shared, readOnly: true }  # an existing volume, by its name
        domains: [shop.example.com]
    grants:
      - { email: bob@example.com, role: admin }   # viewer | member | admin
```

**Managed fields**
- A service field you leave out is not managed: the panel keeps whatever it has.
- Domains are hostnames on path `/`.
- Grants are project grants (no environment).
- A database is named by its slug, which is unique across the instance as the panel's own slugs are. `name` is what it is created with when it says more than the slug (`Orders` for `orders`); a database that exists keeps its name. `version`, `node` and `extensions` are compared only when the file names them.
- What a database was made with is not changed by the file. If it names another engine, version, node or extensions for a database that exists, the difference is reported and the step is refused with its reason: an engine or a node means a new database, a version changes by an upgrade.
- A service's `databases` are attachments: the panel injects each database's connection string into the service's environment, in `alias` or else in the engine's own variable (`DATABASE_URL`, `REDIS_URL`, `MONGODB_URI`, `MYSQL_URL`, `CLICKHOUSE_URL`, `MEILISEARCH_URL`, `RABBITMQ_URL`). A database may be attached across projects. The password itself never leaves the panel.
- `volumeMount` is where the service mounts its own data volume (`nd-svc-<slug>-data`). It is set when the service is created, or patched when the file names another path.
- `build` holds the build settings that differ from a build that was never set. A key the file leaves out is not managed; each key it names is compared with what the service holds and patched when it differs. A build change takes effect at the service's next deploy: applying does not deploy.
- `volumes` are more volumes mounted into the service. `create` names a volume of the service's own (`nd-svc-<slug>-<create>`), made when it is attached; `name` names a volume that exists, another service's or a database's, which must be there, as the panel insists when someone attaches one by hand. An attachment that exists keeps its volume: the file changes only its `path` and its `readOnly`.
- `secrets` are environment variables whose whole value is one secret reference (`${{vault:path#field}}`, `${{aws:id}}`, `${{gcp:name}}`, …), resolved at the deploy by the panel's secret providers as before. The file says where a secret is looked up, never a value. A variable that holds anything else (a plain value, a reference inside other text) is not exported and not managed: it stays in the panel. Whether the panel calls a variable a secret is the panel's own, and the file does not change it.

**Not in the file yet**
- Where a service runs (its node), its health check, its resources and replicas, its ports beyond `port`, a Compose stack's YAML, the environment variables of a project, and every environment variable that is not one whole secret reference. They are left as they are in the panel, and an apply into another instance does not carry them.

**Validation**
- The file is limited to 256 KiB and must use the schema exactly; unknown keys are refused.
- Each project slug, service slug, database slug, domain and grant may appear only once, and a database is attached to a service at most once.
- A database's `name` must shorten to its slug, since the panel derives the slug from the name: `Orders` for `orders` is read, `Orders DB` for `orders` is refused.
- A volume is attached to a service at most once, two volumes are never mounted at one path, and none at the service's own `volumeMount`. A volume's `name` must be a managed volume (`nd-svc-*` or `nd-db-*`), and its label is lowercase letters, digits and dashes.
- Every value under `secrets` must be one whole secret reference, of a provider the panel knows. A value that is not (a pasted secret, text around a reference) is refused, and the error does not repeat it.
- The secret scanner of the service manifest runs over the file. Secrets and environment values stay in the panel.

**Reading the file**
- The panel reads the file from a shallow checkout of the configured branch, with the same egress rules as a deploy checkout.
- For a private repository, pick a git source; its credential is used for the checkout.
- A path that resolves outside the checkout, for example through a symlink, is refused.

## Drift

Each difference is one of three kinds:

| Change | Meaning |
| :--- | :--- |
| `missing` | In the file, not in the instance. |
| `extra` | In the instance, not in the file. Covers projects the file does not name, and services, domains, grants, databases, attachments, volumes and secret references of the projects it does name. |
| `changed` | In both, with different fields. Each changed field shows the value in the instance and the value in the file. |

**When the panel checks**
- Every *interval* minutes while scheduled checks are on.
- Whenever someone presses **Check now** (`POST /v1/gitops/check`).

**Alerts**
- A drift that differs from the previous check is audited as `alert.gitops_drift`.
- A file that cannot be read is audited as `alert.gitops_failed`. It is raised once, until a read succeeds again.
- Both reach the channels that receive alerts, including PagerDuty and Opsgenie as warnings.

## Planning

**Plan the apply** (`POST /v1/gitops/plan`) reads the file again and answers the steps applying would run, in order, without running any of them:

```json
{
  "steps": [
    { "item": "create project shop", "kind": "project", "action": "create", "change": { "name": "Shop", "description": null, "workspace": "main" } },
    { "item": "create database shop/orders", "kind": "database", "action": "create", "change": { "engine": "postgres", "version": "17" } },
    { "item": "create database shop/cache", "kind": "database", "action": "create", "change": { "engine": "redis", "node": "edge-9" },
      "refusal": "No node is named edge-9" },
    { "item": "attach orders to shop/api as DATABASE_URL", "kind": "attachment", "action": "attach", "change": { "database": "orders", "alias": "DATABASE_URL" } },
    { "item": "update build of shop/web", "kind": "service", "action": "update", "change": { "build": { "buildPack": "static", "outputDir": "dist" } } },
    { "item": "add secret STRIPE_KEY on shop/web", "kind": "secret", "action": "create", "change": { "name": "STRIPE_KEY", "reference": "${{vault:prod/web#stripe}}" } },
    { "item": "attach volume uploads to shop/web at /app/uploads", "kind": "volume", "action": "attach", "change": { "volume": "uploads", "path": "/app/uploads" } }
  ],
  "check": { "at": "…", "commit": "…", "error": null, "drift": [ … ] }
}
```

- `change` is what the step writes. The file holds no secret value, so neither does a step: a secret is named by its reference. The reference a variable holds in the panel is never said back; in the drift a changed one is reported as `another reference`.
- A step that cannot be had however the routes answer carries its `refusal`: a workspace or a node that does not exist, two nodes with the name the file uses, a slug that belongs to a service or a database outside the file, a database field that was set when the database was made, an attachment to a database that is in neither the instance nor the file, a volume where the service mounts its own data volume or at a path another of its volumes uses, or anything asked of a service whose creation is refused.
- Steps the routes may still refuse (image policy, domain ownership, grant caps, a node that is offline, a volume named by its name that is not on the host, or a label that spells another service's data volume or a volume another service has attached) are planned without a refusal; applying reports what the route answered.
- `extra` items get no step. Audited as `gitops.plan`.

## Applying

**Apply the file** (`POST /v1/gitops/apply`) reads the file again and calls the ordinary routes with the operator's own credentials, in this order:

1. Projects are created or updated: name, description and workspace.
2. Services are created in their project, with where they mount their own data volume and their build settings (all but the single-page fallback, which the create route does not take), or their managed fields are patched.
3. Domains are added.
4. Project grants are created, or their role is changed.
5. Databases are created in their project with the engine, version, node and extensions the file names. Creating a database starts it, as the panel does.
6. Databases are attached to services, in the alias the file names or the engine's own.
7. Build settings are patched: each key the file names and the service does not hold. Nothing deploys: the change takes effect at the service's next deploy.
8. Secret references are written to the services' environment, as the env route takes them.
9. Volumes are attached, moved, or set read-only or read-write. Attaching one is what the panel does when someone adds a volume: a volume named by its label is made, and the service is told to deploy again. That is why volumes come last, with the rest of the file already in place.

The steps are the plan's, in the plan's order, each answering with what happened to it; a step the plan refuses in advance is among them with its reason and is not attempted.

Every check those routes make still applies: slug rules, image policy, domain ownership and grant caps. A refused step is reported with its reason, and the other steps still run.

Applying never deletes. `extra` items stay until someone removes them in the panel. The one thing it replaces is an attachment whose alias the file changes: the database is detached from the service and attached again under the new alias, and the service gets the variable at its next deploy.

A service whose slug belongs to a service outside the project is reported and left alone.

## Write-back

To bring edits made in the panel back to the repository:

1. Export the panel as the file: **Export the panel as the file**, or `GET /v1/gitops/export` (YAML; `?format=json` answers `{ file }`). Projects, services, domains, grants, databases, attachments and volume attachments are written. A service is written with where it mounts its own data volume, the build settings that differ from an unset build, the variables that are whole secret references (sorted by name) and its volumes: a volume of the service's own by its label, any other by its name. A preview's copy of a database (made and removed with its preview) is not written.
2. Commit the result.

An instance built through the API, exported and applied from that file into an empty one is the same instance again, and a second apply has nothing left to do (`test/instanceGitopsRoundTrip.test.ts`, through the ordinary routes).

The panel does not push to the repository itself. It holds no write credential for it.

## Storage

The configuration and the last check are settings rows (`instance_gitops`, `instance_gitops_check`). There is no migration.
