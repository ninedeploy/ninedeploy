# Workspaces & Role-Based Access Control (RBAC)

NineDeploy provides multi-tenant Workspaces, allowing engineering organizations to partition services, databases, secrets, and servers into isolated scopes with team access controls.

---

## 🏢 1. Workspace Scoping

Every resource in NineDeploy belongs to a Workspace:
- **Services & Containers**
- **Managed Databases & Volumes**
- **Domains & SSL Certificates**
- **Secrets & Environment Variables**
- **Connected Servers & Remote Agents**

Users can seamlessly switch between Workspaces from the dashboard header or CLI without re-authenticating.

---

## 👥 2. Role Hierarchy & Permission Matrix

NineDeploy has four role levels **within each workspace**, plus one flag that
sits outside the workspace model entirely (see §2.1).

Roles rank `owner > admin > member > viewer`. On a service, your effective role
is the **highest seat you hold across the workspaces that service is tagged
into**; being the service's creator, or an instance operator, counts as `owner`.
From 0.15 a project or environment grant can raise that role, never lower it
(§2.3).

| Permission | Owner | Admin | Member | Viewer |
| :--- | :---: | :---: | :---: | :---: |
| Transfer / delete the workspace | ✅ | ❌ | ❌ | ❌ |
| Workspace settings (name, slug, description) | ✅ | ✅ | ❌ | ❌ |
| Invite, remove and re-role members | ✅ | ✅ | ❌ | ❌ |
| Delete a service · re-tag it into other workspaces | ✅ | ✅ | ❌ | ❌ |
| Create services · edit service & build config · set limits | ✅ | ✅ | ✅ | ❌ |
| Trigger deploys, rollbacks, cancels · start/stop/restart | ✅ | ✅ | ✅ | ❌ |
| Edit environment variables · manage domains | ✅ | ✅ | ✅ | ❌ |
| View the dashboard, services, metrics, deploy logs | ✅ | ✅ | ✅ | ✅ |

Enforcement lives in `assertServiceRole` (`apps/server/src/lib/resourceAccess.ts`)
and is covered by `apps/server/test/workspaceRoleEnforcement.test.ts`.

Managed databases follow the same hierarchy through `assertDatabaseRole`; a
database's workspace is the one its **project** belongs to:

| Permission | Owner | Admin | Member | Viewer |
| :--- | :---: | :---: | :---: | :---: |
| Delete the database · take/restore a backup · reveal credentials | ✅ | ✅ | ❌ | ❌ |
| Start / stop / restart · change CPU & memory limits | ✅ | ✅ | ✅ | ❌ |
| View the database, its size, backups and logs | ✅ | ✅ | ✅ | ✅ |

> **Two deliberate exceptions** stay instance-operator-only whatever your
> workspace role, because they reach past the workspace boundary:
> **database Studio** (it binds a port on the host) and **volume-scope
> backups** (they belong to no database, so there is no workspace to derive a
> role from).

> **Still panel/operator-only:** log drains and instance settings. Tracked in
> ARCHITECTURE.md §16.4.

### 2.1 Instance operator — not a workspace role

A separate flag, `users.is_instance_operator`, controls everything that is not
scoped to a workspace:

- managing users, SSO/OIDC providers and instance settings
- system export/import, the self-updater, host firewall rules
- the container file browser, `docker exec`, volume deletion
- setting a workspace's limits (§2.4); every member reads them
- **host-privileged deploys**: PM2 services, Compose stacks, deploy lifecycle
  hooks and Docker-socket templates all execute code on the host itself

Rules:

1. The **first** account on a fresh instance receives it (`/setup`, the first
   `/auth/register`, or the first SSO auto-enrolment).
2. Everyone else must be granted it by an existing operator — Settings → Users →
   *Make operator*, or `PATCH /v1/users/:id/operator`; both ask for your own password, and a code with 2FA on.
3. **Creating a workspace does not confer it.** Before 0.3.5 the flag was
   inferred from holding `owner`/`admin` in any workspace, and since any user
   can create a workspace they own, any user could self-promote to full instance
   control — including host code execution. Migration `0038` moved the flag onto
   the user row to close that path.
4. The last remaining operator cannot be demoted or deleted.

On upgrade, the flag is backfilled to the bootstrap user and to the
owners/admins of the **oldest** workspace only. If someone legitimately needs it
and was missed, an existing operator re-grants it from Settings → Users.

### 2.2 API tokens

API tokens carry scopes, enforced on every request:

| Scope | Effect |
| :--- | :--- |
| `read` | safe methods only (`GET`/`HEAD`/`OPTIONS`) |
| `write` | any method, but the request always runs as a **non-operator** |
| `operator` | no extra restriction beyond the owner's own authority |

A scope can only ever narrow what the owning account can do — asking for
`operator` as a non-operator is refused at creation. Tokens created before 0.3.5
have an empty scope list, which still means *unrestricted*; `ninedeploy token
list` labels those, and re-issuing them with an explicit scope is recommended
(a `write`-scoped CI token cannot reach the host-privileged deploy paths).

### 2.3 Project and environment access grants (0.15)

A grant gives one user a role on part of a workspace: a project, an
environment, or both. Grants are **raise-only**:

```text
effective role on a resource = max(seat role in the resource's workspace(s),
                                   highest role of the user's matching grants)
```

- A grant never lowers a role. To keep a seat admin to `viewer` on
  production, give the seat `viewer` and grant `member` or `admin` on the
  other environments.
- `owner` is never grantable. Operators stay `owner` everywhere.
- With no grants, every permission is exactly what it was in 0.14 (proven
  over 4839 access decisions by `test/accessGrantsEquivalence.test.ts`). A
  grant only ever adds access, for its one user.

**What a grant covers**

| Grant | Covers |
| :--- | :--- |
| Project P | The project itself, the databases in P, and the services linked to P |
| Environment E | The services whose environment is E |
| Project P + environment E | The services linked to P **and** in E. Not the project row, and not P's databases |

Databases have no environment, so an environment grant never covers one.
Every grant also requires the service to be **tagged into the grant's
workspace**: a project link alone never reaches another workspace's service,
even when someone linked that service to this workspace's project. A grant's
project and environment must belong to the grant's workspace; a project moved
to another workspace stops matching its old grants at once, and the move
deletes them.

**Guests.** A user with grants in a workspace but no seat there is a guest. A
guest sees only the granted projects, environments and the resources they
cover, and works on them within the granted role. A guest gets no
workspace-level right: member lists, invitations, labels, email templates,
creating projects and workspace settings all stay refused, as for any
non-member, and probing a resource that is not granted answers 404. In 0.15
guests cannot create services or databases, because new resources are tagged
by seat. `GET /v1/access/me` (`ninedeploy access me`) lists a user's own
grants and the workspaces they reach only through grants (`guestWorkspaces`);
the workspace list (`GET /v1/workspaces`) is unchanged and shows seats only.

**Who can grant**

- Workspace `admin`s and `owner`s, up to their own role capped at `admin`, and
  instance operators (up to `admin`). A grant above your cap answers 403
  `grant_exceeds_role`.
- An admin can grant only to an account they already share a workspace with,
  or that already holds a grant in this workspace. Any other email answers the
  same 404 as an unknown one, so the route cannot be used to find out which
  emails have accounts. Operators can grant to any account.
- One grant per user and target (a duplicate is 409); change its role instead.

Manage grants in Workspaces → Access grants, with `ninedeploy access grants
list|add|update|remove`, or `GET/POST /v1/workspaces/:wid/access-grants` and
`PATCH/DELETE /v1/workspaces/:wid/access-grants/:grantId`. `GET
/v1/projects/:id/access` (project admin) lists everyone who reaches a project
and how (`operator`, `seat`, `grant`). The grant routes have no fine-grained
token scope; the read-only MCP tools `list_access_grants` and `my_access` need
a coarse token. Every write is audited as `workspace.access_grant.create`,
`.update`, `.delete`, `.suspend` or `.reinstate`.

**Suspending a grant.** `PATCH …/access-grants/:grantId {"suspended": true}`
(CLI `--suspend`) keeps the grant listed but stops it counting on the next
request; `{"suspended": false}` (`--reinstate`) makes it count again. The
workspace admin's hold and the identity provider's hold are kept separately,
and a grant is suspended while either exists.

**Lifecycle with seats and SCIM**

- Removing a member from a workspace deletes their grants there, so they do
  not stay behind as a guest.
- SCIM deactivation in a workspace puts an IdP hold on the user's grants
  there; SCIM re-activation lifts it (a grant an admin also suspended stays
  suspended). Only SCIM lifts an IdP hold: an admin reinstate answers 409
  `grant_suspended_by_idp` while it stands or while the user is SCIM-suspended
  in the workspace, and a new grant for such a user answers 409
  `user_suspended_by_idp`. A SCIM delete removes the user's grants.
- Deleting the user, the workspace, the project or the environment deletes the
  grant. A deactivated account reaches nothing.

**Rolling back to 0.14** ignores the `access_grants` table, so every effect is
a loss of access: guests lose everything and elevated roles fall back to the
seat role. Tell guests before you roll back. See [ROLLBACK.md](./ROLLBACK.md).

### 2.4 Workspace limits

An instance operator may give a workspace limits (**Workspaces →
Workspace limits** on the page, or `ninedeploy workspaces limits <id>`): the
**services** it holds, the **databases** in its projects, how many of its
**deploys** run at once, and the **CPU** and **memory** its Docker services
may hold. A limit of `0` — the default — means none, so an upgrade changes
nothing until an operator sets one.

- The limits hold for everyone, operators included. A workspace never holds
  more than its limit, unless an operator lowers a limit under what it already
  holds: then nothing new is admitted there until it is under the limit again.
- What is counted is what the workspace can see: the services tagged into it,
  the databases in its projects, and the `building` and `deploying` deploys of
  its services. An ephemeral pull-request preview, and the database copies
  made for one, are copies of resources already counted: they are neither
  counted nor refused.
- A service joining a full workspace, or a database filed in one of its
  projects, is refused with 409 `workspace_limit_reached` before anything is
  written. The rule is enforced where the row is written
  (`apps/server/src/lib/workspaceLimits.ts`), so the panel, the CLI, the API
  and the MCP server answer the same.
- A deploy over the limit is not refused: it waits in the queue, oldest first,
  its log says why, and it starts when one of the workspace's deploys finishes.
- Only an operator changes a limit (`PATCH /v1/workspaces/:id/limits`); every
  member reads the limits and what the workspace holds
  (`GET /v1/workspaces/:id/limits`). Each change is audited as
  `workspace.limits.set`.
- A member who reached a limit could once make a new workspace and start
  over. An instance operator now sets the limits every workspace made
  afterwards starts with (**Workspaces → New workspaces**, or
  `ninedeploy workspaces default-limits`; `PATCH /v1/workspaces/default-limits`,
  audited as `workspace.default_limits.set`). They are `0` — none — until
  set. Both makers of a workspace give the row these limits: the one a
  member creates and the personal one a first sign-in makes. Anyone signed
  in reads the default (`GET /v1/workspaces/default-limits`); a workspace
  that exists keeps its own limits.
- A resource in no workspace was charged to none — a service tagged into
  none, a database with no project — and the panel's own wizard made such
  services: it named a project, and a create with an explicit tag set got only
  the workspaces it named, none. A service whose `tagWorkspaceIds` is left out
  now takes every workspace the caller holds a seat in, a project named or
  not. And an operator can require that no resource be made outside every
  workspace at all (**Workspaces → New workspaces → Require a workspace**, or
  `ninedeploy workspaces default-limits --require-workspace`; `requireWorkspace`
  on the same `PATCH /v1/workspaces/default-limits`, off by default). While it
  is on, a caller who is not an operator gets 403 `workspace_required` for a
  service named into no workspace (`tagWorkspaceIds: []`), a clone of a
  service that is in none, a change that would leave a service in none, and a
  database with no project — the panel's **New database** then asks for one.
  Operators are not bound. A template's database is made at the deploy and
  filed in the service's first project, so a member installs a template that
  makes one (WordPress, Ghost, Directus…) with a project named; the Hub's
  wizard asks for it, and `ninedeploy templates deploy <id> --project <id>`
  takes it.

**CPU and memory budgets** are two more limits of the same kind, in cores and
megabytes on the page and the CLI (`--cpu <cores>`, `--memory <mb>`), in
milli-CPU and MB in the API (`maxCpuMilli`, `maxMemoryMb`). What a workspace
holds against one is what each Docker service tagged into it declares — its
limit — times the most containers it can run at once (its replicas, and the
autoscaler's ceiling).

- A service joins a workspace that has a budget only while it fits, and a
  change that raises what a service holds — a limit, its replicas, its
  autoscale ceiling — only while there is room: 409 `workspace_limit_reached`
  before anything is written, with the figures in the message. A change that
  lowers or keeps a charge is never refused.
- A service with no limit declared could take anything. It does not join a
  workspace that has a budget for it, and a limit is not cleared in one.
  Declaring a limit where there was none is never refused: it only lowers
  what the service could take.
- An operator may set a budget on a workspace whose services declare none.
  The card then counts them ("2 services declare no limit"), and nothing joins
  or grows in that budget until they declare limits that fit.
- Not counted: ephemeral pull-request previews, compose stacks and PM2
  services (the panel cannot read their limits). The card says so. Databases
  ARE counted: what each declares (`cpu_limit_milli`, `mem_limit_mb`, one
  container) is charged to the budgets of its project's workspace, and the
  card counts the ones that declare none beside the services that do.
- A database declares its limits at creation (`POST /v1/databases`, the
  **New database** wizard's CPU and memory fields,
  `ninedeploy databases create --cpu <cores> --memory <mb>`) and changes
  them with `PATCH /v1/databases/:id/limits`. A direct create is judged in
  full: one that declares no limit is refused in a budgeted workspace, one
  whose limits have no room is refused with the figures, and the rule rides
  inside the INSERT. A change is judged only on what it raises. The database
  a template deploy makes, and a PITR recovery, are never refused on a budget
  — their caller cannot declare limits through them — but they are counted,
  and one that declares nothing keeps the budget closed until its limits are
  set.

**The backup storage budget** is one more limit of the same kind, in
megabytes on the page and the CLI (`--backup-storage <mb>`) and in MB in the
API (`maxBackupStorageMb`; `0` is none, the default). What a workspace holds
against it is the completed size of every backup of its databases — their
dumps, and the backups of their volumes (a database's main volume, its WAL
archive, an upgrade's or a standby's copy; a preview copy's backups are not
counted).

- A backup is refused before it is taken: the scheduled job answers the budget
  before the dump (its estimate is the database's newest completed backup),
  and the refusal lands where any failed backup lands — a `failed` row with
  the reason in the backups list, and `backup.schedule_failed` through the
  notification channels. A manual backup is refused with 409
  `workspace_limit_reached` and the figures; a backup of a database's volume
  through the volume routes is judged by the same rule, on the panel host and
  on a node.
- A backup already taken is never deleted, and one taken while the workspace
  was under the budget stays even when the data grows past it: the next one is
  refused with the new total. Delete a backup, shorten its retention, or raise
  the budget.
- The safety copies an upgrade or an import takes are never refused — blocking
  a safety copy on a budget would block the change itself — and a service
  volume's backups are charged to no workspace: the volume routes are
  instance-level, and an attached volume may serve several workspaces.

**The volume storage budget** is the soft one, in megabytes on the page and
the CLI (`--volume-storage <mb>`) and in MB in the API
(`maxVolumeStorageMb`; `0` is none, the default). What a workspace holds
against it is the newest hourly disk sample of each of its services' volumes
within 25 hours; a sampled service whose sample is older or missing is named
as unknown beside the meter. Nothing is refused on it — a volume's size is
only an hourly sample — and the Doctor reports a workspace over it
(`workspace_volume_budget`) with the figures; the operator trims or raises
the budget.

**A workspace's usage** (**Workspaces → Usage** on the page, or `ninedeploy
workspaces usage <id>`; `GET /v1/workspaces/:id/usage?days=N`) is what the
services tagged into the workspace used in the window — CPU in core-hours,
memory and disk in GB-hours, egress, requests, and the deploys each service
started — with the workspace's total. It is read by every member, and by an
instance operator who is not one; anyone else gets a 404. The figures are the
ones of the operator's Usage page for that workspace, so the two agree. The
cost is the instance's, not the workspace's: only an instance operator gets
`cost` and `currency`, and only the operator's CSV
(`GET /v1/workspaces/:id/usage/download`, the page's **Export CSV**, the CLI's
`--csv`) carries a `cost` column.

Not covered: the database a template makes for a service that already existed
when the requirement was turned on, or on a retry of an interrupted install —
filed where the service's first project is, in none when the service has none
— databases in the CPU and memory budgets, and a budget on what services'
volumes occupy (a volume's size is only an hourly sample; the usage card's
disk figures are the way to watch it). These are the remaining slices of N17
in [the November work plan](plans/PROJECT_REVIEW_2026-11-16.md).

---

## ✉️ 3. Team Invitations & Member Management

1. **Invite Links**: Admins generate time-limited invitation tokens or send direct email invites.
2. **Role Assignment**: Assign appropriate roles upon invitation or update existing member privileges.
3. **Revocation**: Removing a member immediately revokes their workspace tokens and active sessions.

### 3.1 Email templates

A workspace admin can replace the subject and text of the emails the workspace sends, under **Workspaces → Email templates** (web UI since G1.5), with `ninedeploy email-templates`, or with `GET /v1/workspaces/:wid/email-templates` to list them and `PUT` or `DELETE /v1/workspaces/:wid/email-templates/:name` to replace or reset one. **Preview** renders what would be sent; **Reset to built-in** deletes the override.

- Variables such as `{{workspaceName}}` are filled in when the email is sent. A template whose email carries a link must keep it: an invitation override without `{{acceptUrl}}` is refused.
- The password reset is about the user's account, not one workspace, so it is always sent with the built-in text and cannot be overridden.
- Custom emails are sent from the instance's own mail server, so overrides can only be saved for workspaces an instance operator owns; elsewhere saving is refused and the built-in text is used.
- A template marked *not sent yet* is stored, but nothing sends that email yet.
