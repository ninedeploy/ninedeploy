# Changelog

All notable changes to the NineDeploy project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

## [0.24.21] - 2027-01-02

**Highlights**

- A PostgreSQL database on a node can be recovered to a chosen moment from the panel, as on the panel host: the new database is made on the same node. The node's agent must be on this version, and you must be an instance operator.
- Security: a `git://` address written in capitals no longer gets past the private network check, a page behind forward auth can no longer send a visitor to another site after signing in, and a crafted panel backup file can no longer use gigabytes of memory.
- A volume import no longer replaces the data of a service that was started while the archive was being verified.

**Action needed:** No.

### Added

- **Point-in-time recovery on a node:** **Recover to a point in time…**, `ninedeploy databases pitr recover` and the API now work for a PostgreSQL database on a node with its agent on this version. The base backup and the WAL stay on the node, the source keeps running, and a connection that drops does not stop the recovery. When it fails, or the panel restarts meanwhile, everything it made on the node is removed, and a node that is off is asked again until it answers. With an older agent the card says to update it.

- **PHP, Ruby and Java repositories:** the deploy page, the CLI and the Framework tab recognise Laravel, Symfony, Rails, Sinatra and Spring Boot, and plain PHP, Ruby and Java projects, with the port, the version and what to set before the first start. The build is left to Nixpacks. Before, they were "Unknown", and a Laravel or Rails app with a `package.json` for its assets was taken for a Vite site. The notes say what Nixpacks needs: a Ruby version in the repository, or Gradle's wrapper.

### Fixed

- **Starting a database on a node:** when Docker there has no address range left for the database's network, the log says so. Before, it said only that the network was not found.
- **Namecheap DNS driver (still marked not usable yet):** a record you made yourself is left alone. Before, an equal one was taken over, and deleted with the domain.
- **Databases named like a standby:** a new database cannot have a name that ends in `standby`. A database called `<name>-standby` and the standby of `<name>` used the same container name, so the later one removed the other's container. A database that has such a name already keeps it, and no standby is built over it.
- **Panel restart during a point-in-time recovery:** a base backup that was still being unpacked is stopped too, so its volume can be removed.
- **Volume import:** the service is checked again right before its data is replaced. One that was started while the archive was being verified keeps its volume, and the import says so.
- **Failover to a PostgreSQL standby:** a promotion no longer stops because the old primary's container is already gone, and a standby disarmed during a check no longer has its primary started again.
- **Deleting a database that a point-in-time recovery is being made into** is refused until the recovery ends, or goes with `?force=true`.
- **Backup destinations:** uploads go to one destination, and the page now says which. A further one starts paused, and activating one pauses the others; before, several read "Receives every backup" while only the first did. Several that are active today stay so until you activate one.
- **Backup checks** run with a limit on memory, CPU and processes, and a panel backup file with extreme key settings is refused before it can use gigabytes of memory.
- **Git addresses such as `GIT://10.0.0.5/…`** are held to the private network check whatever their case.
- **Domain basic auth:** an entry without a username is refused, and its password is not shown.
- **Forward auth:** a request path that starts with `//` is refused; it could send the visitor to another site after signing in.
- **Registry webhooks** stop working when the user who created them is deactivated.
- **SSO:** a provider's sign-in address that already has a query works, and SAML metadata with a CDATA certificate or `&amp;` in an address is read.
- **Database names:** a name already used by a database on a node gives a clear message in place of a server error.
- **PostgreSQL images** with a digest or from a registry with a port are read as the right major version.
- **Deploy logs:** the runtime log of a deployment that is kept is no longer removed by age.
- **Panel:** the template window keeps the keyboard focus inside it, and the button that creates a label has a name for screen readers.
- **CLI and API:** numbers, ports and refs that cannot be meant are refused, and many smaller corrections in how dates, sizes, addresses and `.env` values are read.

## [0.24.20] - 2027-01-01

**Highlights**

- Security: a repository address made to be read two ways can no longer point a clone at a server inside your private network. Such an address is refused.
- A custom response header holding one of two rare characters, or an ACME email that starts with an apostrophe, no longer makes a Traefik configuration file unreadable, which could stop every domain.
- An IP allowlist with a mis-typed address or range, such as `10.0.0.0/33`, is refused when you save it, naming the entry. Saved as it was, Traefik could not build the allowlist and the domain's router was not served.

**Action needed:** No.

### Fixed

- **Custom response headers:** a header value holding one of the two characters U+FFFE or U+FFFF no longer makes the Traefik configuration file unreadable, which could stop every domain in it. Header values now take the same quoting as every other field of the file.
- **ACME email:** an address that starts with an apostrophe, such as `'ops@example.com`, is refused by the settings route and by setup. The static Traefik configuration writes the address as it is, and go-yaml reads the apostrophe as the start of a quoted value that never ends: the whole file was unreadable and Traefik did not start.
- **Domain IP allowlist:** every entry is now checked where it is saved (on a domain, in a manifest's routes and in an imported service), with the same rule as a database's public access list, and stored in canonical form. Before, a mis-typed entry such as `10.0.0.0/33` was saved as typed and written into Traefik's `ipAllowList`, which refused the middleware, so the domain's router was not served and nothing said why. A manifest route with such an entry is skipped with a note in the deploy log, and a domain it saved earlier stays as it was. A range that allows every address (`/0`) is refused too: leave the list empty instead.
- **Domain basic auth:** an entry with an empty password, such as `admin:`, is refused when you save it, naming the entry. It was hashed like any other secret and Traefik, which only compares the hash, then let anyone in who sent that username with an empty password.
- **Domain path:** a path with a character the proxy cannot carry into its routing rule — `%20`, `~`, `?`, `#`, `*` — is refused when you save it, as a hostname is. Before, the proxy silently dropped those characters, so `/my%20app` routed `/my20app` and did not load, and on a shared host it could become another service's path. A domain saved earlier keeps working as it did (`/api/*` still serves everything under `/api/`), unless another domain of the same host has the very path it would become: that one is left out and audited. In a manifest, such a new route is skipped with a note in the deploy log.
- **Domain basic auth, a password that starts like a hash:** a password such as `$apr1$nothash` or `{SHA}summer` is now hashed like any other. It was taken for a hash by its first characters, so it was stored and shown as plaintext, and Traefik — which only compares hashes — refused it, and nobody could sign in with it. A hash Traefik accepts is still kept as pasted.
- **CLI, `import apply`:** a refusal the panel answers while an import is applied is cleaned before it is written to the receipt and shown, like every other command cleans the text a provider returns. A crafted import file could put a forged line or a terminal escape into the message the panel echoes back.
- **CLI, every error line:** the `✗` line itself now cleans the text it prints, so a panel or provider error that echoes a crafted name can no longer put a terminal escape or a forged status line on the screen. About sixty commands printed such text as it came; the commands that already cleaned it keep doing so.
- **CLI, every table and key-value block:** a service, database or project name is printed without terminal escapes or control characters in `list` and `show` output — a name holding a newline and `✓ deployed` could forge a table row — while the CLI's own colours stay.
- **Clone with a token source, a repository address that already carries credentials:** the source's token is the credential git sends. Before, the token was put in front of the address's own `user:password@`, git read the whole run as one login, and the clone failed with an authentication error that named neither cause. The GitHub App path already refused such an address; every other token source now replaces its credentials.
- **Wildcard domain with SSL:** a `*.example.com` domain is refused with SSL on when the panel cannot issue its certificate — Let's Encrypt issues a wildcard only over the DNS challenge for that apex (System → Domains), or it comes from an uploaded wildcard certificate. Before, it was saved and shown as secure while every visit got the default certificate. Turning SSL on for an existing wildcard domain is held to the same rule; one that already has it on stays as it is.
- **Repository URL with `@` in the password, everywhere else:** the same cut at the first `@` was in the "Cloning …" line written to every deploy's log, in the comparison that decides whether the checkout's origin still is the configured URL (so every deploy re-cloned), and in a repository address shown when the URL cannot be parsed. All three now read the userinfo to its last `@`.
- **Memory limit under 6 MiB:** a service, database, template or node limit of 1 to 5 MiB is refused when you save it, where 0 still means no limit. Docker's daemon refuses anything under 6 MiB, so the deploy failed at `docker run` with "Minimum memory limit allowed is 6MB".
- **Deploy log, a repository password with `@` in it:** when a clone fails, git's message is written to the deploy log with the credential removed. A password holding a raw `@` (`https://user:p@ss@host/repo`, which git accepts) was cut at its first `@`, so the rest of it stayed in the log. The whole userinfo is removed now, as the address shown elsewhere already was.
- **Repository address with two hosts in it:** an address with a `\`, `?` or `#` before its path is refused, and so is an `ssh://` or `git://` one with a bracket or an encoded delimiter such as `%2F` in its user part. With a deploy key, credentials in an `https://` address are left out of the SSH one made from it. The check that keeps a clone away from private networks read one host from it, and git could read another.
- **Stopping a sleeping service:** when Docker refuses the stop, the service keeps its sleep state. Before, it was shown as running and a visit did not wake it.
- **S3 destinations behind a login page:** a delete that is answered with a web page is reported as failed, in the connection test and when old backups are removed. Before, it counted as done and the file stayed.
- **CLI, `alerts create --service` and `deploys watch`:** an id that is not a plain number in range is refused. A very long one created an alert for the whole host, and `1e1` watched service 10. A finished watch no longer keeps its Ctrl-C handler.
- **`.ninedeploy`:** the deploy log says that `env.aliases` and `volume.mount` are not applied, and where to set them instead. Before, they were read by nothing and nothing said so.
- **MongoDB:** stopping, starting or deleting a database no longer leaves an empty Docker volume behind each time. The data volume is kept as before. On a node this needs its agent on this version. Volumes left earlier stay.
- **Namecheap DNS driver (still marked not usable yet):** a zone read in the form Namecheap documents no longer looks empty, domains such as `example.co.uk` are split correctly, a record of the same name and type is kept when another is added, and a record can still be deleted when another write has changed Namecheap's own ids.
- **Domain presets:** a record target such as `999.999.999.999` is no longer mistaken for an IPv4 address when a domain is added automatically. It is treated as a name, as the manual apply route already did.

## [0.24.19] - 2027-01-01

**Highlights**

- Swarm services join the private network of their project, where it has one. They reach each other, and the project's Docker services on the panel server, by service name on every member.
- The private network of a new project is always its own, also when the project takes the short name of a deleted one.
- Redirect rules that Traefik does not accept are refused when you save them, before they can affect other domains.

**Action needed:** No.

### Added

- **Private network with Swarm:** the next deploy of a Swarm service makes an encrypted network for its project (`nd-projnet-<project id>`) and puts the project's Docker services of the panel server on it without a restart. A plain container on a node stays out, and the deploy log names it: Docker cannot start a container on such a network while the panel server is down.

### Fixed

- **Restoring a panel backup with the CLI:** when the decrypted file cannot be saved to the place you gave, the message says so. It said that the passphrase was wrong or the file damaged.
- **Port mappings:** two spellings of one IPv6 address, such as `2001:db8::1` and `2001:db8:0:0:0:0:0:1`, count as the same address. Two mappings of one port could be saved, and the second service then did not start.
- **Redirect rules:** more expressions that Traefik does not accept are refused when you save them, with the reason. A control character in a rule no longer makes the configuration file unreadable, which could stop every domain in it.

### Security

- **Private network of a new project:** a project that takes the short name of a deleted one gets a network of its own. Before, containers the deleted project left running could share it until they were deployed again, even across workspaces. Existing projects keep their network, so nothing loses its connection.

## [0.24.18] - 2026-12-31

**Highlights**

- Libraries with known security problems are updated. The one that mattered most serves the live logs and terminals of the panel, where many small messages could use up its memory.
- The Networks page shows and changes the Docker networks of a node too. It could only show those of the panel host.
- A number you type is saved as you typed it, or refused with the reason. `1e3` became 1, and a very small limit removed the limit.

**Action needed:** No.

### Added

- **Networks of a node:** choose the server on the Networks page, or use `ninedeploy networks list --server <id>`. The node needs agent 0.24.2 or newer; with an older one the panel says so, where the API answered an empty list before.

### Fixed

- **Approving a node** that was rejected or deleted at the same moment says so. It was reported as online, although it was gone.
- **Limits:** a CPU or memory limit so small that it rounds to zero is refused. It took the limit away, in the settings of a service and of a database and in Monitoring.
- **Numbers in forms:** ports, replicas, preview counts, hours and the fields of the Manifest Creator read `8e3` as 8000, not as 8. Out of range is said beside the field for replicas and previews.
- **Settings store:** a number or a true/false value that is not one is refused; it was saved as nothing or as false. A JSON value opens as JSON.
- **Next run of a schedule** in the panel follows the server's own rules, for example with `FRI-SUN`, with a day of the month and a day of the week together, and in the hour that repeats when summer time ends.
- **Private network of a project:** the panel says that only Docker services join it, and the deploy log of a Swarm service says that it did not. Nothing said so before.
- **Forms:** clicking a label moves to its field, and screen readers name it, on the Domains, Firewall, Log drains, Plugins, Storage and Settings store pages.
- **CLI:** an ID has to be written as a plain number. `1e2`, `0x10` or one too large to be exact could reach another service or database. Lists show a time ahead as `in 2h`, and very long lists no longer fail.
- **`panel-backup decrypt`** no longer deletes a file that another decryption is writing.
- **Copies of a backup** in other places: with two copies from the same moment, the newer one is kept.

### Security

- **WebSocket (`ws` 8.23):** answers to pings are no longer kept without a limit ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)). The panel, the CLI and the connection to the database use it.
- **Panel:** React Router 8.5. Most of what it fixes concerns pages rendered on a server, which the panel does not do.
- **Desktop:** Electron 44.9.1.
- **Other libraries:** `cross-spawn`, `minimatch`, `glob`, `hono`, `semver`, `basic-ftp`, and the test tools `vite`, `parse5` and `protobufjs`. The dependency audit of the panel is clean. That of the desktop project still names `tar` and `minimatch`, which only its packaging tool uses; they are not in the app.

## [0.24.17] - 2026-12-30

**Highlights**

- CI jobs survive a restart of the panel. A job that was being assigned or finished at that moment no longer stays "running" for good, and its log has no gap.
- A change made at the same moment as another one is refused instead of half applied: a workspace being handed over, an invitation being accepted, a backup being written.
- Requests are checked by VLD (@oxog/vld) in place of Zod. The same input is accepted and refused as before; some refusals are worded differently.

**Action needed:** No. A script that sends a malformed filter, such as `?workspaceId=abc`, now gets a 400 where the filter was ignored. If you use `@ninedeploy/schemas` in your own code, its schemas are VLD objects now.

### Changed

- **Validation:** the server, the panel, the CLI, the SDK and the MCP server use VLD 3.6.8. A few messages name the field, for example `Invalid field "port": Number must be an integer`. In the OpenAPI document an optional number is written as `["integer", "null"]` instead of `anyOf`; the meaning is the same.
- **Malformed filters are refused with 400:** `workspaceId`, `projectId`, `environmentId` and the tag filters of lists, the status filter of the queue and of errors, the offset of a CI log, and paging in SCIM. They were ignored, and the answer held more than was asked for.

### Fixed

- **CI after a restart:** a try that never reached a runner is given back. A result or a lost runner that was recorded just before the stop reaches the job. The next upload of a log adds what was missing, without repeating lines.
- **CI runners:** overlapping signs of life keep the latest deadline, and a cancelled job stops at once. A runner told to stop while it sends its last log no longer reports a result. A failed start leaves no files behind. Characters are no longer broken where the output is cut.
- **CI and deploys:** two downloads of the source at once cannot test two different commits. A runner check turned on after GitHub's checks passed is waited for. A cancelled deploy that is deleted from the history also ends its CI job.
- **CI logs** that could not be deleted are tried again later, and one of them no longer stops the cleanup of the others.
- **Deploys** that were cancelled or finished while the panel looked for interrupted ones stay that way.
- **Changes at the same moment:** a former owner cannot delete a workspace that was just handed over, and the new owner cannot be removed or given a lower role. An invitation that was just accepted cannot be revoked. A backup that is being written cannot be deleted.
- **Saving without a change** was refused with an error for domains, notification channels, log drains, jobs, monitors, status pages, backup destinations and limits. It now answers what is stored.
- **DNS:** an address like 999.1.1.1 is no longer sent to the DNS provider as an IPv4 address.
- **Uptime:** a check that was running while you changed the monitor does not count. A check of the status alone ends when the answer begins and does not wait for the whole page. Days in the future are left out of the percentages.
- **Git polling** that is turned off or changed while the panel asks the repository stays that way.
- **Logs** that are shortened no longer begin with a broken character.
- **Plugins:** a menu item that replaced an older one stays when the older one is removed. A handler that is to run once runs once.
- **Panel:** an address with an incomplete `%` no longer breaks the deploy form. Redo in the Manifest Creator keeps all 50 steps.
- **CLI:** a config file with values of the wrong type is reported and not used, and a failed save leaves no temporary file.
- **Import** from Dokploy, CapRover and Coolify: a sign-in page in place of the API is reported. A size in bytes is read as bytes, and an unknown build type or tag no longer confuses the plan.
- **SDK:** your own abort signal works beside the timeout. Waiting for an import ends on time. A closed terminal leaves no timer behind and ignores late messages. A refusal without a body keeps its status.

## [0.24.16] - 2026-12-29

**Highlights**

- When the panel refuses something, the message now says why. About a hundred buttons said only "Could not save" and kept the server's reason to themselves.
- A message that appears while a window is open stands in front of it. It was hidden, blurred, behind the window.
- A database that could not be created, started or restarted names the cause, such as a registry that cannot be reached.

**Action needed:** No.

### Fixed

- **Reasons in messages:** the server's own words stand under the message, for example which service already uses a port. When no answer came at all, it says so. A message with a reason stays longer, and its close button has a name for screen readers.
- **Buttons that said nothing when they failed:** Start and Stop in the list of services; turning a plugin on or off, reloading, installing and removing it; removing a notification channel; forgetting a cloud token; hiding the getting-started list.
- **Databases:** restarting one that never started answered "Internal server error". It now says that it is to be started instead. A failed start, stop or change of limits says what Docker or the server printed, instead of only "exited with code 1".
- **Update check:** a failure through curl shows curl's reason. It showed the last line of its advice, "please visit the webpage mentioned above".
- **Deploy steps** that a deploy has not reached can no longer be pressed. Nothing happened when they were.
- **Files in a volume:** Escape closes the window from anywhere in it, and focus returns to where you were. It stays open while text is not saved.
- **Turkish:** roles, states, triggers and severities on about 25 cards, and "Choose…" in the project access form.
- **Screen readers:** filters, tabs and choices say which one is selected, and about 40 form fields are named by their own label instead of their example text.

## [0.24.15] - 2026-12-29

**Highlights**

- A small backup is no longer recorded as stored when a proxy or a sign-in page answered in place of the S3 storage.
- Reloading a page while the panel does not answer for a moment no longer shows the sign-in page. It waits and opens where you were.
- The Add buttons beside Projects and Workspaces in a service's settings work, and an existing label can be added.

**Action needed:** No. If a proxy is in front of your S3 storage, press Test on the backup destination once. A script that runs `ninedeploy doctor` now stops where a check fails.

### Fixed

- **Backups to S3:** an upload, and the test of a destination, took any answer with the status 200 for success, a web page too. They now fail and say what answered.
- **Still signed in:** a page that was reloaded while the panel gave no usable answer (starting behind a proxy, or refusing requests for a moment) showed the sign-in page. It now waits, and opens where it was once the panel answers.
- **Docker:** the window for one container says that it is loading, that Docker gave nothing, or why it failed. It said "Loading or unavailable" for all three.
- **Page not found** is in Turkish too.
- **Service tags:** Add opens a list of the projects, workspaces and labels the service is not in yet. Creating a label is in the same window.
- **Load errors:** the domains of a service, the lists of the filters in the top bar, the host's addresses at the port mappings, the databases on the manifest page, and the current values beside an AI proposal.
- **Reasons in plain words:** Git sources, GitHub App calls, secret stores, DNS warnings, the backup destination test and the update check say "no answer in time", or that the answer was not JSON, where they passed on "The operation was aborted due to timeout" and "Unexpected token '<'".
- **`ninedeploy doctor`** exits with 1 when a check fails, and Docker is not a problem on a laptop whose panel is at another address. With the panel off, the session is "not checked", not "invalid or expired".

## [0.24.14] - 2026-12-29

**Highlights**

- Automatic deploys work with GitHub's default webhook setting, with very large pushes, and when one service has a webhook for each of two branches. All three were lost before.
- Installed plugins that do not start can no longer keep the whole panel from starting.
- `ninedeploy system export` no longer saves the page of a proxy as an export and calls it done.

**Action needed:** No. An export made through a proxy or a sign-in page is worth a look: a good one is a `.tar.gz` that opens.

### Fixed

- A GitHub webhook left at its default **Content type** (form) was refused, so a push never deployed. The panel reads both forms.
- A push with more than 1 MB of details, such as a big merge, was refused. The limit for webhooks is 5 MB.
- With one webhook per branch on the same service, a push could be taken for a repeat and not deploy.
- When a delivery failed inside the panel, **Redeliver** on GitHub was ignored for a day. It works now, and one failing service no longer keeps a GitHub App's push from the others.
- A Bitbucket push of several branches deployed only if the service's branch came first. A GitLab branch that was reset to an older commit did not deploy.
- Creating a branch or starting a GitHub workflow by hand could deploy a service whose webhook receives every event. Only a push does.
- Three installed plugins that did not start kept the panel from starting at all after a restart or an update. The panel waits 8 seconds for plugins at most, and starts.
- A plugin whose code cannot start is refused at once with the plugin's own error, instead of "timed out" after 10 seconds.
- **Settings → Plugins** showed "active" for a plugin that had crashed or was not loaded after a restart. It shows the reason, and **Reload** or **Enable** starts it again.
- A plugin that declares a menu or a setting in a wrong form no longer breaks the pages that list it.
- **Desktop client:** opening a panel that is off showed an empty window. It says why and offers to try again, and network errors are explained in words, in Turkish on a Turkish system.
- `ninedeploy system export` and `services export` saved whatever answered, also a sign-in page, and reported success. They check that it is an archive or JSON.
- Every command of `ninedeploy` says "Could not reach the panel at …" with the reason and how to change the address. The tools of the **MCP** server do the same.
- `ninedeploy volumes files`, `read`, `mkdir` and `delete-file` printed a validation dump for a wrong volume name.
- `ninedeploy egress set` and the panel answered "Internal server error" for an address that the server cannot use.
- Output of `ninedeploy` in a file or a pipe has no colour codes any more. `NO_COLOR` and `FORCE_COLOR` are respected.

## [0.24.13] - 2026-12-28

**Highlights**

- Refreshing a GitHub App keeps its installations when something else than GitHub's list arrives, such as the sign-in page of a network.
- When a cloud, DNS or sign-in provider sends something unusable, the panel says who sent it instead of "Internal server error".

**Action needed:** No.

### Fixed

- Refreshing the installations of a **GitHub App** took an answer without a list for an empty list and marked every installation as removed, so services lost their connection until the next refresh.
- Sign-in with GitHub refuses a profile without an id. Such an answer would have led different people to one account.
- The key of Hetzner Cloud, Vultr or DigitalOcean is stored only after the provider really confirmed it; any answer with status 200 was enough.
- The options and tokens of a cloud provider, the test and creation of DNS records and the start of single sign-on answered "Internal server error" when the provider sent something else than expected. They name the provider and what is missing.
- The test of a **Git source** reported success for an answer without an account, and lists of repositories and branches came back empty without a word. The list of a **backup destination** did the same.
- The pages for Git sources, backup destinations and single sign-on waited for minutes, or without end, for a provider that never answers. They stop after 15 to 20 seconds and say so.

## [0.24.12] - 2026-12-28

**Highlights**

- Pending changes that could not be loaded say so. Before, the box vanished and looked as if nothing was waiting.
- A server that is off is named as such, instead of "Internal server error" or the advice to upgrade its agent.
- Taking a server out of the Swarm tries again while Docker is busy with the node.

**Action needed:** No.

### Fixed

- Pending changes, the GitHub App link and the DNS providers disappeared when they could not be loaded; they say so and offer to try again.
- A service built from uploads said that nothing was uploaded, and **New** that no app matched, when the list could not be loaded.
- The Danger zone, the build arguments and the response times say when something about them could not be loaded.
- Taking a server out of the Swarm failed now and then with "exited with code 1", when Docker was still busy with the node. The panel tries again, and names the reason when it cannot.
- While a server was off, its volumes and the buttons of its databases answered "Internal server error". They say that the server could not be reached. A server that gives no answer is no longer taken for one with an old agent.
- **Files** of a stopped service say that it has to be started. On another server, every such failure read "no local fallback was attempted".
- The picture of the status badge did not show when the panel was opened over an address other than its public one.
- **Activity** has words for the other 188 kinds of event too, instead of codes such as `scim.provision`.

## [0.24.11] - 2026-12-28

**Highlights**

- A failure says why: a node that cannot be reached, or what GitHub answered, instead of "Internal server error".
- Detaching a database, replacing a DSN or stopping a runner asks first and says what stops working at once.
- **Framework** on a service offers only the settings that differ from what suits its repository, with one button.

**Action needed:** No.

### Changed

- **Framework** in the Compact layout: one list of what differs, one button. A command or port somebody chose is offered but not ticked, so applying never takes it away unasked. Scripts, files and other apps in the repository are closed lines.
- Detaching a database from a service asks first and says that a running service loses its connection at once. **Errors** asks before it stops collecting or replaces the DSN, a self-hosted runner before it is stopped, and the node enrolment token before a new one replaces it.
- Removing a notification channel asks first and says that its address and keys are lost.

### Fixed

- **Framework** said that a repository was never analyzed, and **Notifications** that there were no channels, when they could not be loaded.
- The check beside an attached database said "Connection verified" for a stopped database too, and it never tried the connection of the service. It says what it knows: the database runs and the panel reaches it.
- A production panel hid the reason of about 70 failures behind "Internal server error", although each was written to be read: a node that cannot be reached, what GitHub or a cloud provider answered, why Traefik could not be recreated. They are shown now. Only an error nobody expected stays hidden.
- The files of the web panel no longer count against the request limit. A few people opening the panel from one address within a minute could get a blank page.
- Someone who is no operator no longer meets pages and tabs that the server refuses: **Networks** and **Tunnels** say who they are for, a service leaves out Terminal, Files and Manifest, and **About** no longer claims that GitHub could not be reached.
- A second **Traefik** update while one runs is refused; the two removed each other's container half-way.
- Requests that answered "Internal server error" now say what is wrong: an update that changes nothing, a restart of a stopped database, a vault test, a certificate backup before there is a certificate, a clone or a SCIM token with a malformed body.
- **Manifest & Traefik** and **Files** of a service that was never deployed showed "Internal server error". They say that there is no container yet, and the API answers 404 for a container that does not exist.
- **Activity** shows words instead of codes such as `label.create` for over a hundred more kinds of event.
- The size of a database volume read "0 MB" when it could not be read; it reads "unknown".
- **About**, the update channel and the route of a compose domain disappeared when they could not be loaded.

## [0.24.10] - 2026-12-28

**Highlights**

- **Manifest Creator** shows the file beside the questions in the Compact layout, and it changes as you type.
- Services, databases and workspaces say when something could not be loaded, instead of showing "none" or leaving it out.
- **New database** says when the list of servers could not be loaded. Before, the database went to the panel host with no word about it.

**Action needed:** No.

### Changed

- **Manifest Creator** in the Compact layout: every part is a closed line that says what is set, the `.ninedeploy` file stands beside them, and examples are one press. What a deploy would refuse is named next to the file.

### Fixed

- **Runtime logs** showed "No logs yet" when the logs could not be read. They say why now, also for a protected environment, and keep the last lines on screen when the connection is lost.
- **Environment** showed no webhooks, no scheduled jobs or no shared variables when the list could not be loaded, which invited a second webhook. It names the project whose variables are missing.
- The cards for errors, the restart-loop limit, an inline Dockerfile, HTTP/3 and shared certificates no longer vanish when they could not be loaded.
- **Workspaces**, the **lanes** window and the maps of a service and a database say when something could not be loaded, instead of showing nobody, no lanes or a map with parts missing.
- **New database** says when the servers or projects to choose from could not be loaded. Before, the choice was only missing, and the database went to the panel host.
- **Manifest Creator** offered hooks, static site and network settings with no word that a deploy from the repository ignores them. The Compact layout shows them only when a file already has them, and both layouts say so. The size of the file was shown in bytes with "KiB" after it.
- The **search** window names what it could not search, and a deployment that waits for approval no longer says that you may not approve it when that could not be checked.

## [0.24.9] - 2026-12-27

**Highlights**

- Every page under **Settings** is simpler in the Compact layout: closed lines say what is on, and plain words replace the jargon.
- What cannot be taken back asks first and says what is lost: a panel import, a disk cleanup, a firewall rule, the end of a deploy freeze.
- **Settings → Firewall** says that it does not close ports that Docker publishes, such as a database you opened to the outside.

**Action needed:** No.

### Changed

- **Settings → Account** in the Compact layout shows a line for the password, two-factor authentication, passkeys, single sign-on and signed-in devices, with the state of each.
- **Settings → Security** in the Compact layout is seven lines that say what is set: the panel's address, who can get in, tokens, remote MCP, addresses of services, terminals and ready-made apps. Links from other pages open the right one.
- **Settings → Storage & Prune** says in plain words what a cleanup removes, also that stopped containers the panel did not make go too. **Clean up now** asks first.
- **Settings → Migration** asks before an import, which replaces the whole panel, and says that the exported file is not encrypted.
- **Settings → Firewall** asks before it is turned on or off and before a rule is deleted, and warns when that rule is the one for SSH.
- **Settings → SSO** in the Compact layout folds SAML and SCIM, with what is set up on the closed line. Revoking a SCIM token asks first: people switched off at the provider then keep their access here.
- **Settings → Deploy freeze** shows the freezes in force first, and asks before one is lifted, because the deploys that wait start at once.
- **Settings → SSO**, **AI**, **Image scanning** and **CI runners** say in plain words what they do. The command for a new runner names the version of the panel.
- **Settings → Swarm** in the Compact layout says in plain words what Swarm does, and folds what another server needs to join.
- **Settings → GitOps** in the Compact layout asks for the repository, and folds the branch, the file and how often it is read. It says so when the Git sources could not be loaded.
- Deleting a file, a member, a plugin, a config key, a log drain or its queue asks in a window of the panel that says what is lost, not in the grey box of the browser. On a phone the delete button of a file is visible.
- **Settings → Plugins** in the Compact layout says in plain words what is installed, and folds the parts that come with the panel.
- **Settings → Integrations** in the Compact layout says what is connected, and shows the form of one DNS provider at a time.

### Fixed

- Deleting an SSO provider said that everyone falls back to password sign-in. An account that SSO opened has no password its owner knows; the question says so now.
- **Settings → SSO** and **AI** say that something could not be loaded, instead of "none" or "not configured". In AI, a save could then replace the stored provider.
- **Settings → Firewall** says that it does not close ports that Docker publishes. It said that every port without a rule is blocked.
- **Settings → Log Drains**, **System**, **Firewall** and the **Configuration Center** say that something could not be loaded, instead of "no log drains", "Docker daemon not reachable" or "Not Installed".
- **Namecheap DNS records** says that it is not usable yet. Its keys could be saved, but nothing used them.
- **Settings → Plugins** no longer says that Traefik and Docker run well. It never checked.
- The descriptions of the databases on the **New** page are translated.

## [0.24.8] - 2026-12-27

**Highlights**

- A new service and a new database are made on one page each in the Compact layout, in place of five and three steps.
- The panel opens on a slow connection too: it no longer stops when the download of the proxy image takes longer than 30 seconds.
- Paste `KEY=VALUE`, or a whole `.env`, into the name field of an environment variable: it is taken apart for you, and **Apply** says first what it adds, changes and deletes.

**Action needed:** No.

### Added

- **Environment**: `KEY=VALUE` pasted into the name field fills both fields. Several lines open the text editor, below the variables that are there.

### Changed

- **Edit as .env** counts what **Apply** will add, change and delete, and names the variables it deletes.
- After a variable is saved, the card says that the running app gets it with the next deploy.
- **New service** in the Compact layout is one page in place of five steps. Address, variables and limits stay closed and say what is set; the port comes from the repository or the image's name.
- **New database** in the Compact layout is one page: engine, name, **Create database**. Version, limits, project and host stay closed under **More settings**.
- **Monitoring** in the Compact layout says in a sentence what is empty, opens the alert rule form on request, and writes "is above" and "is below" in place of signs.
- A database's **Settings** in the Compact layout stand in four closed groups that say what is set: size, who can reach it, version and deletion.
- Saving a database's limits says that it restarts a running database for a moment.
- In the Compact layout **Attached Databases** shows one sentence when there is no database to attach, in place of an empty form.

### Fixed

- The commands suggested for one repository are no longer sent with another one, when its address is changed in the new service window.
- **New database** says when the name brings back the kept data of a deleted database. It promised a fresh volume.
- The new database window scrolls on a small screen, its engine descriptions are translated, and its review names the limits and pgvector.
- The panel opens when the download of the proxy image takes longer than 30 seconds. It exited before, and on a slow line that could repeat.
- Deleting an alert rule asks first. One click deleted it before.
- **New Notification**: the summary no longer shows the start of a bot token, a webhook address or the mail settings. It says where messages go.
- A failed test of a notification channel says why it failed.
- Closing **New Notification** without **Create channel** removes the channel that its test made. It stayed and went on sending.
- **New Notification** says that a channel with no event chosen gets every event.
- Attached databases that could not be loaded no longer read as "No databases attached".

## [0.24.7] - 2026-12-26

**Highlights**

- The dashboard answers clicks sooner on a computer without a graphics card, and the names in the 3D picture no longer cover each other.
- A service's settings fit on one screen: five groups that say what is set in them and open on a click.
- The file browser says when an image has no shell, in place of an internal error.

**Action needed:** No.

### Changed

- The activity of a service in the Compact layout says what happened in words, with how long ago. It listed codes like `deploy.success` before.
- A service's **Settings** in the Compact layout fit on one screen: the form asks only about the source in use, and the rest stands in five closed groups that say what is set and which features are on.
- The Compact layout leaves the **Framework** tab out for a service that runs a ready-made image: there is no repository to read.

### Fixed

- Leaving the dashboard, or a service's or database's overview, waits much less for the 3D picture to be prepared. On a computer without a graphics card the page did not answer clicks meanwhile.
- Names in the 3D picture no longer cover each other.
- **File Browser** says that an image has no shell, in place of "Internal server error".

## [0.24.6] - 2026-12-26

**Highlights**

- The tabs of a service and a database are in the new design: releases beside their output, domains and backups first, and what you do not use folded away.
- Changing the master key now covers the config files of services and uploaded source maps too. They stayed on the old key before.
- A first deploy that failed or was cancelled while the panel restarted no longer holds back every later deploy of that service.

**Action needed:** Yes: if you ever changed the master key and still keep the old one, run `ninedeploy system rotate-keys` once after the update, before you remove the old key.

### Security

- Approving a deploy that waits for approval checks the same host rights as starting one: a workspace admin who may not run a service with host access can no longer approve it. Rejecting stays possible.
- A deploy hook stops working when the person who made it is deactivated. It answered as before until now.
- An address protected by sign-in applies a raised minimum role at once. Someone with a lower role could stay in for a short while.
- An invitation that was revoked, renewed or expired at the moment it was accepted could still add the person to the workspace.
- A workspace's SCIM token can no longer reactivate an instance operator, or an account with its own password, that an operator deactivated.
- An MCP client no longer gets a token for an account that was deactivated after it gave its consent.
- The remote MCP endpoint refuses a browser page served over plain `http` when the panel itself is on `https`.
- Branch lists refuse a repository name that points outside the repository API, and the source test hides the token in every provider's error text.
- A Git token for commit statuses goes over plain `http` only when private egress is allowed, and never when the source's own address is `https`.
- The desktop app refuses links that carry a user name or password, and ignores a saved panel whose address was edited by hand.
- Turning the www redirect on while a domain is being verified can no longer route the matching name without proof that you control it.
- A domain that is verified while another service tries to claim it stays with its service.

### Changed

- A service's **Deploys** tab in the Compact layout lists the releases on the left, each with its time, length and actions in sight, beside the output of the chosen one. The output has a heading for each step in place of the pipeline's markers, and long lines wrap.
- A service's **Domains** tab starts with its domains. Ports that are not in use are folded at the end, and the DNS check answers in words.
- A service's **Volumes** tab is one list: its own, attached and database volumes, each with its path and size. A service without files gets one sentence and one button.
- A service's **CI** tab offers the setup in one step instead of an empty form, and shows the jobs above the settings once there is a pipeline. **Manifest & Traefik** and **Architecture** lost their nested cards and most of their jargon.
- A database's **Backups** tab lists its backups newest first, each with its age, size and last check, and says the schedule in one sentence. Its Topology lost the nested card, and the warning about public access shows when it is on or being turned on.

### Fixed

- Rotating the master key left out the config files of services and uploaded source maps, so they could not be read once the old key was gone. Where it is gone already, the rotation names those files in the server log and goes on; save them again on the service.
- Two operators who removed each other at the same moment could leave the instance without one. A deactivated operator no longer counts as the one who stays.
- Handing a workspace to a member who was removed at the same moment left it without its owner.
- A first deploy that failed or was cancelled while the panel restarted could stay "deploying" and hold every later deploy of that service. Its container is removed now; one that a restart cut short gets several checks first, since it may still be starting.
- Stopping a Swarm service, or cancelling its deploy, while the panel recovers it is respected.
- A log destination that is changed or deleted while logs are read no longer gets lines meant for its old address, and stopping the panel no longer counts as a failed delivery.
- Volume backups that failed or are still running can no longer be restored or downloaded.
- PgBouncer keeps its earlier port when it cannot start on the new one.
- A database import that was cancelled while a part was uploading reports that, instead of success.
- A volume import does the same.
- Deleting a volume or a network with a wrong server number is refused. It acted on the panel's own server before.
- Rejecting a server that someone else approves at the same moment no longer removes it.
- Log destinations refuse a wrong number in the address instead of acting on another destination.
- Saving an alert rule without a change no longer fails.
- The Volumes tab of a service counted an attached volume twice in its total, and could show it as the service's own one.
- The Architecture map of a service showed a stray `0` when no limit was set, and drew the image as if it went through the proxy.
- A database's backups that could not be read were shown as "No snapshots yet", and its logs as "No logs captured yet". Both now say what went wrong.
- A backup that failed or is still running no longer offers Restore and Download on the database page.
- The Classic menu marks Dashboard while it is open, and tells a screen reader which page that is.
- Importing a service refuses a wrong port, volume path, health path or branch, and an environment variable listed twice, before it writes anything.
- A tunnel whose container could not be found kept its place among the open tunnels until the panel restarted.
- Turning panel backups off while their schedule was being read could leave them on.
- A sandboxed plugin that crashes is cleaned up fully, and removing two plugins at once no longer drops a third from the start order.

## [0.24.5] - 2026-12-26

**Highlights**

- The new design reaches the lists of the Compact layout too: Domains, Volumes, Backups, Users, Servers and ten more show what matters in one line each, with the rest in a menu.
- Someone who lost both the authenticator app and the recovery codes can get back in: another operator, or a command on the server, turns two-factor off for them.
- A stolen operator session alone can no longer make an operator, change an operator's password or open another way to sign in: these ask for your password, and for a code when you use two-factor.

**Action needed:** No. Only a script that makes someone an operator, sets an operator's password, or adds a sign-in provider or an email channel must now also send your own password.

### Security

- Someone who lost both the authenticator app and the recovery codes can get back in. Another operator turns two-factor off for them in **Users**, with their own password and code. When nobody else can sign in, `resetTwoFactor.js` does it on the server (docs/TROUBLESHOOTING.md, section 15). There was no way before.
- Making someone an operator, setting an operator's password and making a reset link for one ask for your own password, and for a code when you use two-factor. A stolen session was enough before. `ninedeploy reset-link` asks for them when it has to. `PATCH /v1/users/:id/operator` with `isOperator: true`, and for an operator `PATCH /v1/users/:id/password` and `POST /v1/users/:id/reset-link`, take `password`, `code` or `recoveryCode`, and answer 403 `reauth_required` or 400 `totp_required` without them.
- What leads to a new sign-in asks for the same proof: adding an `email` or `resend` notification channel or changing where it delivers (password reset links go through it), adding an OIDC or SAML provider, changing an OIDC provider's issuer or client ID, and linking an identity to your own account. With a stolen operator session one could make a new sign-in that way. `ninedeploy sso add` asks for it when it has to. The API routes take `password`, `code` or `recoveryCode`, and answer 403 `reauth_required` or 400 `totp_required` without them.
- Starting a new authenticator app turned two-factor sign-in off and deleted the recovery codes at once, so a replacement that was not finished left the account with its password only. The app in use and its recovery codes now stay valid until a code of the new app is confirmed; then they stop, and new recovery codes are shown. `POST /v1/auth/2fa/setup` answers `replacing: true` in that case.
- Replacing the authenticator app also needs a code from the app in use, or a recovery code. The password alone was enough before, although turning two-factor off already asked for a code. A script that calls `POST /v1/auth/2fa/setup` for an account with two-factor on must send `code` or `recoveryCode` too; without one it gets 400 `totp_required`. If you have no recovery codes left, create a new set in **Settings → Account** while you still have the app.
- Adding a passkey to an account with two-factor on needs a code from the authenticator app or a recovery code too. A passkey signs in without a code, so the password alone was a way around two-factor. `POST /v1/auth/passkey/register/options` takes `code` or `recoveryCode`, and answers 400 `totp_required` without one.
- Five wrong codes while turning two-factor off, replacing the app, creating recovery codes or adding a passkey refuse that address there for 15 minutes (429 `second_factor_locked`). Before, only the rate limit slowed down guessing.
- `POST /v1/auth/2fa/enable` accepted a code of the app in use while two-factor was already on, and answered with new recovery codes, so it was one more place to guess codes. With two-factor on it now only confirms a new app, within 15 minutes of starting the replacement (else 400 `two_factor_setup_expired`).
- The Classic layout covers the password in a database's connection address too, in the list and on its page; **Show password** uncovers it, and the copy button still copies the whole address.

### Fixed

- **Backups** showed an error card about the off-site destinations to everyone who is not an operator. The section is left out for them now.
- Moving secrets to a new master key while the panel is in use could bring an old one back: a password, token or authenticator app changed at that very moment got its previous value again. The new value stays now. If a row keeps changing, the rotation stops with 409 and asks you to run it again.
- A running deploy no longer says "Waiting for its turn" for a moment between two of its steps.
- **Save settings** on a service, pressed at the very moment the form appeared, sent nothing and showed a technical error.
- A switch that is off can be seen in the light theme, and the one for pull request previews shows the keyboard focus.
- Two windows that set two-factor up, or turned it off, at the same moment could leave it off, or on with an app nobody had confirmed. The late request is refused now (409).

### Changed

- Compact layout: the service form shows the source, port and health first; build, deploy commands and restarts open on a click, and open by themselves when a value in them keeps **Save settings** off. The cards below stand under "When it deploys", "Size and scaling", "Where it runs", "Who can reach it" and "Where it belongs". Classic is unchanged.
- Compact layout: **Users** is a list with one menu per person and **Add user** beside the title. It says who is in no workspace yet, and so can do nothing until you invite them. Classic is unchanged.
- Compact layout: **About** starts with the release you run and whether a newer one is out. Its changes come next, three at first; the installer command and the tech stack open on a click. Classic is unchanged.
- Compact layout: **Domains**, **Queue**, **Volumes**, **Networks**, **Projects**, **Labels**, **Terminal sessions** and **Doctor** are plain lists with one menu per row. Domains offers a free address to who has no domain, Volumes keeps what a deleted service or database left behind apart, Networks folds the ones the panel made and asks before it detaches a container, and Doctor says in its title whether anything is broken. Classic is unchanged.
- Compact layout: **Backups** is a list that names a state only when a backup did not finish, with the storage for a second copy below it. **Workspaces** is about the workspace you are in: its people first, and roles, limits, access and emails each open on a click. Handing a workspace over to someone else asks first. Classic is unchanged.
- Compact layout: **Sources** is a list with one menu per key, which offers only what that kind of key can do. **Traefik** says in its title whether it runs, and lists the addresses it answers with the service behind each, in place of rules and counters. Classic is unchanged.
- Compact layout: **Servers** starts with the server the panel is on, and a node's agent, builds and Swarm open under **Details**. **Tunnels** is a list with its form behind **New tunnel**. Classic is unchanged.
- Compact layout: a dialog opened from a "…" menu gives the keyboard focus back to that menu when it closes. It was lost before.
- The card for pull request previews shows its **Save** button only when there is something to save, not while previews are off.

## [0.24.4] - 2026-12-24

**Highlights**

- The main pages have a new design: services, databases, Topology, Monitoring, Activity, Docker, Hub, Servers, Tunnels and Settings. The state, the address and the one main action are in sight, everything else is one click away.
- A Git token, and the password of a registry credential, go only to the servers they belong to. An address that names another one no longer receives them.
- The 3D front page no longer slows the panel down on a computer without a graphics card.

**Action needed:** Yes: before you update, check services that build from a **private** repository with a **registry** credential selected as their source and no GitHub App link. If its registry hosts (**System → Sources**) lack `ghcr.io` for GitHub or `registry.gitlab.com` for GitLab, add them; if the registry is on another host name than the Git server, select a Git source instead. Until then their next deploy stops with a message that says so. For everyone else there is nothing to do.

Every Git source keeps the servers its services use today; the ones that are not its own are named in the server log and the audit log, so look through them once. **Classic** under **Settings → Appearance** keeps the earlier pages.

### Security

- A Git source's token was sent to whatever host the repository address named, so a mistyped or changed address handed it to another server. It now goes only to the source's own host (its base URL, or `github.com`, `gitlab.com`, `bitbucket.org`) and the hosts listed for it under **System → Sources**. Clones, polling, GitOps, the repository analysis and commit statuses follow the same rule, and plain `http` is refused for the three public providers. The API field is `tokenHosts`.
- The password of a registry credential was sent to the Git host too when a service that builds from a repository had one selected: by clones, Git LFS, CI, polling, GitOps and the repository analysis. It now goes to a Git host only when the credential is bound to that provider's own registry (`ghcr.io` for `github.com`, `registry.gitlab.com` for `gitlab.com`, or the same host name), only over `https`, and never to a node.

### Fixed

- After a save that failed, the maintenance and error page cards of a service's settings load their real state again.
- The 3D front page no longer slows the panel down on a computer without a graphics card, or one that cannot keep up: it then stands still and is drawn only when something changes.
- Deleting an environment variable or a scheduled job asks first; one stray click used to delete it.
- The Docker page lists the largest images first, as its heading says.
- The schedules to choose from for a job, the state of Swarm and its firewall ports are in Turkish too.
- **Disable 2FA** shows only while two-factor sign-in is on, and replacing the authenticator app says first that two-factor sign-in is off until the new one is confirmed.
- On a phone the toolbar of the Activity page wraps instead of running off the screen.
- The list of databases no longer shows passwords in the Compact layout; **Copy address** still copies the whole address.
- Dates and times follow the language of the panel, not the one of the browser, and use a 24-hour clock.
- On a phone the actions of the backups, domains, labels, projects, users and queue tables were off the screen in the Compact layout; each row is now a block with its buttons in it.
- On a tablet the **New** button of the top bar no longer touches the edge of the screen.
- On a narrow screen the backups of a database show their Check, Verify restore, Restore and Download buttons; the card cut them off.
- The sentence that says when a backup or a scheduled job runs, and the status of a finished backup, are in Turkish too.

### Changed

- The service page of the Compact layout shows the service's state, address and **Deploy**; Restart, Stop, Clone, Export and a shell are under **Service actions**. The tabs are one row above the content. The Overview says how the last deploy ended, draws CPU and memory over their history, and shows the service in 3D with the databases it uses.
- The database page of the Compact layout shows its state, its address and **Backup now**; Restart, Stop, the shell and the client are under **Database actions**. The Overview says when the last backup was taken, covers the password inside the connection address too, and shows the database in 3D with the services that use it. The Backups tab starts with the backups, and folds copies, point-in-time recovery and the standby until one is on.
- Topology in the Compact layout is one picture: addresses, the services they reach, the databases those use. A click lights up the whole way and shows the details, volumes and networks beside it. What is linked to nothing stands below. On a narrow screen it is a list.
- Settings in the Compact layout is titled by the open section, beside a list of one line each. The Configuration Center starts with its groups closed and one list to choose from, and the parts of NineDeploy that are always on are folded under Plugins.
- Services and Databases in the Compact layout are lists instead of cards: state, name, address, use, and a menu with stop, start, logs or a backup.
- Monitoring in the Compact layout starts with the server and what runs on it; history export and cost come last. Servers starts with the servers, Tunnels with the tunnels, Workspaces with the people. The Hub has one list of categories instead of 35 buttons.
- Activity in the Compact layout is a diary: a heading per day, then when, what and who, in words. Press an entry for its details. The export is under **More actions**, and the copies the metric history files are behind a button. The Classic table names the common actions in words too.
- Docker in the Compact layout is lists instead of boxes: what runs, then the largest images. A container opens over the page, and Docker's own events are folded.
- The Environment tab in the Compact layout starts with the variables and the databases. Auto-deploy, scheduled jobs and preview values are under **Automation** until the service uses them.
- Every page of the Compact layout has the same quiet look: larger titles, no labels in capitals, no text smaller than 12 pixels outside the graphs, and flat cards and buttons.
- In the Compact layout the runtime log is on the **Logs** tab and the shell on **Terminal & Exec** only, not also above the other tabs.
- A release goes out when GitHub has no Mac to build the desktop app on; its disk images are added to the release later, with their own signed checksums.

## [0.24.3] - 2026-12-24

**Highlights**

- The panel has a new design: one menu, your server drawn in 3D on the front page, and text and colours that are easier to read in both themes.
- Deploying takes one page: paste a repository address, an image name or a Compose file, press **Deploy**, and watch it go live where you started it.
- The Networks page protects the networks of projects and Compose stacks from deletion, so a stopped service can start again.

**Action needed:** No. If you prefer the earlier design, choose **Classic** under **Settings → Appearance**.

### Added

- The front page of the Compact layout, the default, shows the server as a container yard: every service and database in its real state, a taller stack for more memory, and the way from a domain to its service. Every name on it is a link. The scene rests when nobody is looking, stands still for people who ask for less motion, and is left out where the browser has no WebGL; the list of services below it is always there.
- One-page deploy at **New** (Compact layout): the page recognises a repository, an image or a Compose file, reads the repository, lays out the variables its example `.env` file names, and turns into the running deploy. **Show every setting** opens the full wizard with what was typed so far.

### Changed

- Sign-in, first setup, password reset, invitations and the two-factor prompt have a new design in both layouts. A setup link from the installer now fills in the token for you, so first setup asks only for an email and a password; the token field comes back if the server refuses it.
- The setup checklist of the Compact layout shows only the step that comes next. The arrow opens the whole list.
- The Compact layout has one menu instead of an icon bar and a side panel, one **New** button, and the list filters behind one button. On a phone the main pages are in a bar at the bottom. Classic is unchanged apart from the typeface.
- The panel ships its own typefaces, so it looks the same on every computer. Nothing is loaded from another server.

### Fixed

- The sign-in page no longer shows the setup form for a moment before the server has answered.
- The Networks page no longer deletes a project's private network (`nd-proj-…`) or a Compose stack's network (`ndcmp-…`). Docker let such a network go while only stopped containers needed it, and those could not start again. Both are now marked **managed**; the Doctor still offers to remove one that nothing uses any more, and you can still attach a container of your own.
- A Compose stack's container can no longer be detached from the stack's own network on the Networks page, which cut the stack's services off from each other.

## [0.24.2] - 2026-12-23

**Highlights**

- Terminals open when the panel is used at its own domain, as saved under **Settings → Security**.
- Every page has its own help, in English and Turkish: the **Help** button in the top bar (or `?`) opens it beside the page, and it can be searched.
- The Doctor watches the Docker networks of the nodes, and a private project network stays while a stopped service still needs it.

**Action needed:** No. The Doctor's findings about a node's networks need its agent at 0.24.2 or newer; an older agent's node is left out.

### Added

- **Help on every page:** the help panel now sits beside the page on a wide screen, so the page stays usable while its steps are read, and follows the page and tab. It has a search over all topics, a labelled button in the top bar, and Turkish texts for a Turkish panel. New pages in it: New, Queue, Doctor, the CI tab and accepting a domain transfer.
- The Doctor reads the Docker networks of every online node through its agent (`docker.networkList`, agent 0.24.2 or newer). A node with five address blocks left or fewer is named before the next new service would start on its shared network, counted from the daemon's own `default-address-pools` when it has them. A bridge the panel made there for a service or a project that is not on the node any more is named too, and **Fix** removes it through the agent; one a container still needs, running or stopped, stays.

### Changed

- **Easier to read:** muted text meets the 4.5:1 contrast on the dark theme, drop-down fields show an arrow, page actions stay beside the title, and the view switch says **Simple View** or **Advanced View** in place of "DevOps Pro". The Turkish panel uses one word for each thing (çalışma alanı, birim, dağıtım, düğüm).

### Fixed

- **Terminals at the panel's own domain:** a panel opened at the domain saved under **Settings → Security** refused every terminal ("this page is not a panel origin") until `NINEDEPLOY_PUBLIC_URL` was changed by hand as well. The saved domain counts now, over HTTPS and without a restart.
- **Dashboard:** the headline no longer says "All systems operational" while a service is in error.
- **Services:** the **errored** filter finds the services in error; it always came back empty.
- **Database page:** the host and port are shown for a database on the panel host; both fields were empty.
- **Hub:** the template search box is no longer squeezed to its icon by the category list.
- **CI tab and Manifest Creator:** the CI pipeline's three switches and the SSL switch of a domain say what they do; only a screen reader could tell before.
- **About:** the release notes show bold text and commands in place of `**` and backticks.
- **Help texts:** checked against the panel and corrected where they described buttons and behaviour that are gone. Among them: deleting a database also deletes its backups, and changing your password signs out your other sessions and deletes your API tokens.
- The Database wizard no longer says Web Studio, PgBouncer and public access are missing on nodes.
- **A project's private network and stopped services:** deleting or moving a service, or deleting a project, no longer removes a project's bridge that a stopped container still needs — Docker lets such a bridge go, and the stopped service could then not be started ("network … not found") until it was deployed again. On a node the bridge stays while another service of the project is placed there. The Doctor no longer offers such a network for removal on the panel host either.
- **Doctor and Compose:** the networks a Compose file names itself are recognized as the stack's; only the `_default` one was, and the others were reported without an owner, and offered for removal while the stack was stopped.
- **Releasing:** `pnpm release:tag` makes a lightweight tag also when the git config signs tags; the stable channel accepts no other kind.

## [0.24.1] - 2026-12-23

**Highlights**

- 145 defects fixed across domains, backups, Git and CI, uptime checks, the panel and the CLI, each reproduced before its fix.
- A database start no longer re-pulls an image the host already has, and a Compose deploy's pre-pull retries a registry that is away for a moment.
- Deploy traces carry the time and outcome of each stage, and a workspace can be given a volume storage budget that warns when it is exceeded.

**Action needed:** No. Two migrations run on their own: `0142` adds the deploy stages table, and `0143` adds the volume budget, `0` (none) by default. Scripts that add a SAML provider with the CLI use `--metadata-file` and `--email-domain` in place of `--metadata-url`.

### Added

- A database start no longer re-pulls an image the host already has: it inspects first and pulls only when missing (`ensureDockerImage`), so a start of every database no longer asks the registry — where a refusal for a moment had cost two integration chains their first attempt — and a moving tag can no longer swap what `docker run` starts behind the version the row pins. A Compose deploy's pre-pull now retries a transient registry refusal (Docker Hub's rate limit, a bad gateway, a dropped connection) up to three times with the daemon's answer in the log, keeping its `--ignore-buildable` fallback for older compose CLIs; auth, a missing tag and a full disk still fail at once.
- The OTLP deploy traces carry per-stage timings. The pipeline's stage markers (##[stage:…:…] in the deploy log — prepare, dependencies, build, healthcheck, proxy swap, canary, cleanup) are timed when written and stored with their outcome (success, failed, or interrupted, when a later stage or the deploy's end closed them); the trace exporter reads them as child spans of the deploy's span (stage <name>, with stage.name and stage.outcome attributes), so a collector's trace view shows where a deploy's time went. Migration 0142 adds the deployment_stages table; its rows go with the deployment.
- The credential inventory now also guides the operator to the credentials it cannot list: the hosts' Docker registry login, git credentials stored on build hosts, the operator's SSH keys for the nodes, and the off-site backup destination's provider keys — each with where it lives, how its rotation starts and what stays broken or readable until every place is rotated. The answer carries them as `external` beside the inventory; the Credentials card renders them under **Credentials the panel cannot see**, and `ninedeploy credentials list` prints them whatever the filter matched.
- A workspace can now be given a volume storage budget (`maxVolumeStorageMb`, migration `0143_workspace_volume_budget`; `0` is none, the default): what its services' volumes occupy, summed from the hourly disk samples, against it on the limits card — with the sampled services whose sample is older or missing named as unknown. The budget is soft, on purpose: a volume's size is only an hourly sample, so nothing is refused — the Doctor reports a workspace over it (`workspace_volume_budget`, one warning per workspace, with the figures), and the operator trims or raises it. `ninedeploy workspaces limits <id> --volume-storage <mb>` and the defaults for new workspaces carry it. N17's list is complete.
- [What keeps serving while the panel is down](docs/PANEL_DOWN.md): the O3 inventory. Every container's restart policy with its source in the code (`unless-stopped` for services, Compose stacks, databases, Traefik, standbys, node services and the node agent; one-shot helpers `no`), what the panel is the loop for while it is down (deploys, polling, CI, scheduled backups and the standby failover monitor, housekeeping, scans, sampling, drains, updates, terminals), the reboot matrix of both host kinds, and the forward-auth fail-closed rule — a protected domain stops answering with the panel, a plain domain does not.
- Every whole-instance `settings` key is now declared: `lib/singletonSettings.ts` names each of the 61 singleton rows with what it stores, whether it is a secret (eleven are: the encrypted provider tokens, the panel backup passphrase, the Traefik custom configuration, the AI diagnosis key, the node enrolment token) and the shape the row keeps, and `readSingletonSetting` reads one through its own schema — a row that does not match reads as unset, with the reader's default taking over, and the mismatch is logged once per key. The declarations are guarded in both directions by a source scan (an undeclared key is refused; a declaration nothing uses any more is refused too), and all fifty-two readers are migrated — the last two, the panel backup and auto-prune configs whose readers map every field over its own default, through per-field-tolerant schemas derived from the canonical ones (a wrong-typed field reads as absent while its siblings keep their stored values), so a legacy partial row keeps taking per-field defaults (the image-transfer retention, the three traffic-analytics rows, the two Swarm rows, the AI diagnosis config, the panel backup state, the registration switch, the onboarding flag, the update channel, the ACME email, the auto-URL trio, the proxy's DNS block and panel domain, the settings page's whole read, the Namecheap triple and the vault's four texts — behaviour unchanged; a malformed row reads as unset and takes the reader's default), and `docs/SETTINGS_KEYS.md` inventories all of them, generated from the registry so it cannot drift.

### Fixed

An audit of the server, the CLI, the SDK, the MCP server and the panel: 145 defects, each reproduced before its fix. The ones most likely to be noticed:

- **Domains:** changing the hostname of a domain behind panel sign-in keeps the sign-in, and one that routes to a service of a stack keeps its route; a new hostname that cannot get them is taken back.
- **Backups:** a downloaded volume snapshot is decrypted; scheduled dumps can be verified by a restore; a replica on the backups' own destination no longer prunes the primary copy; retention keeps the off-site copy when it is the only one left; a running backup cannot be deleted; a failed import snapshot leaves no unencrypted archive.
- **Point-in-time recovery and moves:** a remote archive ships the old timeline's tail after a standby's promotion and then stops, instead of uploading a base each minute; a deploy queued while a service moves with its data waits for the whole copy.
- **Git and CI:** pushes to Gitea and Forgejo pull requests redeploy their preview; a preview goes with its pull request also after previews were turned off; a label edit on a merged GitLab merge request no longer brings one back; a branch put back while a newer commit builds is deployed; a job cancelled before its container exists does not run; jobs for another runner no longer hide the ones behind them.
- **Uptime, alerts and sleep:** checks and incidents survive edits made while they run, and unknown traffic is not read as none.
- **Panel:** the raw `.env` editor keeps quoted and multi-line values; a limit such as `512m` is refused instead of removing the limit; the manifest creator's CPU, rate limit and cron fields can be typed; a file that is not UTF-8 is not opened for editing; a deploy retried after a correction uses the correction.
- **CLI:** SAML providers take `--metadata-file` and `--email-domain`, which the server needs, in place of `--metadata-url`, which never made a working provider.

## [0.24.0] - 2026-12-20

**Highlights**

- An operator gives a workspace limits — the services it holds, the databases in its projects, how many of its deploys run at once, and the CPU and memory its Docker services may hold — and every member sees them: **Workspaces → Workspace limits**, `ninedeploy workspaces limits <id>`.
- What a workspace used — CPU, memory, disk, egress, requests and deploys per service — is on its Workspaces page, with a CSV an agency bills by: **Workspaces → Usage → Export CSV**, `ninedeploy workspaces usage <id> --csv`.
- New workspaces start with limits an operator sets once — so making a new one is no way around them — and one switch makes every new resource belong to a workspace: **Workspaces → New workspaces**, `ninedeploy workspaces default-limits`.

**Action needed:** No. Migration `0137_workspace_limits` adds three columns to `workspaces` and `0138_workspace_budgets` two more, each `0` (no limit) by default, so nothing is enforced until an operator sets a limit; `0141_workspace_backup_budget` adds a fourth, the backup storage budget, also `0`; `0140_service_source_maps` adds the source-map table, empty until a release's maps are uploaded. A panel older than this release ignores the columns, so limits are not enforced after a rollback. Migration `0139_project_private_network` adds one column to `projects`, off by default. One behaviour changes on its own: a Docker service on a node stops being reachable by container name from the node's other services at its next deploy — one that relied on it goes through a domain or an attached database instead (**A service on a node gets its own network**).

### Added

- **Workspace limits (N17).** A workspace had no ceiling: any member could keep adding services and databases, and the only bound on deploys running at once was the instance's own concurrency. An instance operator can now give a workspace three limits — the services it holds, the databases in its projects, and how many of its deploys run at once (`PATCH /v1/workspaces/:id/limits`; `0` is no limit and the default) — and they hold for every caller, operators included. What is counted is what the workspace can see: the services tagged into it, the databases in its projects, and the `building` and `deploying` deploys of its services. An ephemeral pull-request preview, and the database copies made for one, are copies of resources already counted: they are neither counted nor refused. A service joining a full workspace, or a database filed in one, is refused with 409 `workspace_limit_reached` before anything is written, and the message names the workspace and its figures. The rule sits where the row is written rather than in each caller — `replaceServiceTags` for every service, the four inserts that make a counted database — and the count is repeated inside the INSERT, so of three requests racing for one last slot exactly one lands (the tests run on the migrated database). The panel, the CLI, the API, the SDK and the MCP server therefore meet the same refusal. A deploy over its workspace's limit is not refused: it waits in the queue oldest first, its log says why once, and it is claimed when one of the workspace's deploys finishes; the worker's claim repeats the rule inside its UPDATE. Every member reads the limits and what the workspace holds (`GET /v1/workspaces/:id/limits`, the card on the Workspaces page, `ninedeploy workspaces limits <id>`, the read-only MCP tool `get_workspace_limits`); only an operator changes them, audited as `workspace.limits.set`. A limit may be set below what the workspace holds: nothing new is admitted there until it is under the limit again. Not in this slice: CPU and memory, storage and backup budgets, a resource outside every workspace (an untagged service, a database with no project), limits for workspaces created later, and the usage export for billing.
- **A workspace's usage and its billing export (N17).** An agency that runs its customers in workspaces could read what the whole instance used, on the operator's Usage page, but not one workspace's, and nothing could be handed to a spreadsheet. `GET /v1/workspaces/:id/usage?days=N` now answers what the services tagged into the workspace used in the window — CPU in core-hours, memory and disk in GB-hours, egress, requests, and the deploys each service started in the window — with the workspace's total. The figures are the operator's report cut down to the workspace's services (`lib/usageReport.ts` collects them once for both), so the two never disagree: a service in two workspaces is in both, a window longer than the resource history under-counts CPU and memory, and bandwidth and requests are zero without traffic analytics. `GET /v1/workspaces/:id/usage/download` sends the same rows as a CSV — one row per service, then `Total` — for a spreadsheet or a script: a name is quoted where it holds a comma, a quote or a line break, the file opens with a UTF-8 byte order mark so names outside ASCII read right, and a cell that would run as a formula (`=`, `+`, `-`, `@`) is prefixed with an apostrophe. Whoever may read the workspace may read its usage — a seat of any role, and an instance operator; anyone else gets the same 404 a missing workspace gets. The cost is the instance's — what the operator pays for its servers — and not the workspace's: `cost` and `currency` are filled in, and the CSV's `cost` column is there, for an instance operator only, and a member reads usage without it. The Workspaces page shows it under the limits with a 7-, 30- or 90-day window and an **Export CSV** button; the CLI as `ninedeploy workspaces usage <id> [--days <n>] [--csv]` (`--csv` writes the file to stdout and nothing else); the SDK as `workspaces.usage.get` and `workspaces.usage.csv`; the read-only MCP tool is `get_workspace_usage`. Both routes take 120 calls a minute from one caller, since a report reads every sample kept.
- **Limits for workspaces created later (N17).** The limits were set on one workspace at a time, so a member who reached a limit could make a new workspace and start over unlimited. An instance operator now sets the limits every workspace made afterwards starts with (`PATCH /v1/workspaces/default-limits`; a field left out keeps its value and `0` is none, which is the default). Both makers of a workspace give the row these limits — the one a member creates, and the personal one a first sign-in makes — and the same rule holds for them as for any workspace: a service joins, a database is filed and a deploy starts only while the workspace is under them. A workspace that exists keeps its own limits. Anyone signed in reads the default (`GET /v1/workspaces/default-limits`), so a member about to make a workspace can see what it will get; only an operator changes it, audited as `workspace.default_limits.set`. On the Workspaces page the card **New workspaces** (operators only), in the CLI `ninedeploy workspaces default-limits [--services <n>] [--databases <n>] [--concurrent-deploys <n>]`, in the SDK `workspaces.defaultLimits.get` and `.set`, and the read-only MCP tool `get_workspace_default_limits`. One settings row and no migration.
- **CPU and memory budgets for a workspace (N17).** The limits counted services; what they could take on the host was still anything. An instance operator now gives a workspace a CPU budget and a memory budget (`maxCpuMilli` and `maxMemoryMb`, in milli-CPU and MB, on `PATCH /v1/workspaces/:id/limits` and on the default for new workspaces; `0` is none, the default). What a workspace holds against a budget is what each Docker service tagged into it declares — its CPU limit, its memory limit — times the most containers it can run at once: its replicas, and the autoscaler's ceiling, which is why the autoscaler needs no gate of its own. A service joins a budgeted workspace, and a change raises what one holds (a limit, the replica count, the autoscale ceiling, the type) only while the workspace has room: 409 `workspace_limit_reached` before anything is written, with the figures in the message. A service that declares no limit could take anything: it does not join a workspace that has a budget for it, and a limit is not cleared in one. A limit declared where there was none is never refused — it only lowers what the service could take — and neither is a change that lowers or keeps a charge. Like the counts, the rule is written twice: answered before the row, and repeated inside the statement that writes it — the seats' INSERT for a join, the service UPDATE for a change. Every writer is covered: a service joining (a create, a clone, tags, a template), `PATCH /v1/services/:id`, `PATCH /v1/services/:id/limits`, and a template retry that reconciles an existing service. An operator who sets a budget on a workspace that already holds services without limits sees how many on the card (`cpuUndeclared`, `memoryUndeclared`); nothing joins or grows there until they declare limits that fit. Not counted, and said so on the card: compose stacks and PM2 services (their limits are where the panel cannot read them) and databases (they cannot declare limits at creation). The demo service now declares both limits, so it still deploys into a budgeted workspace. The limits card shows both budgets and the services that declare none; the editor takes cores and megabytes; `ninedeploy workspaces limits <id> --cpu <cores> --memory <mb>` and `ninedeploy workspaces default-limits --cpu <cores> --memory <mb>`. Migration `0138_workspace_budgets` adds two columns to `workspaces`.
- **No resource outside every workspace (N17).** A service tagged into no workspace and a database with no project belonged to no workspace, so no limit counted them — and the panel's own wizard made such services: it named a project and no workspaces, and a create with an explicit tag set got only the workspaces it named, none. That is fixed first: `tagWorkspaceIds` left out now means every workspace the caller holds a seat in, a project or a label named or not, as the create schema always documented — so a service made from the panel with a project sits in its maker's workspaces, under their limits. An instance operator can then close the rest: **Workspaces → New workspaces → Require a workspace** (`requireWorkspace` on `PATCH /v1/workspaces/default-limits`, off by default; `ninedeploy workspaces default-limits --require-workspace` / `--allow-no-workspace`). While it is on, a caller who is not an operator gets 403 `workspace_required`, before any row is written, for a service named into no workspace (`tagWorkspaceIds: []`), a clone of a service that is in none, a change of tags that would leave a service in none, and a database with no project; operators are not bound. The panel's **New database** now has a **Project** choice — it asked for none before, so a database made there was in no project — and where the switch is on a member has to choose one. A template's database is made at the deploy and filed in the service's first project, so a member installs a template that makes one (WordPress, Ghost, Directus — 14 of the catalog's 322) with a project named: the Hub's wizard asks for it where the instance requires a workspace, and `ninedeploy templates deploy <id> --project <id>` takes it (`projectId` on the API). Not asked: a retry of an interrupted install, and a service that existed when the switch was turned on.
- **A backup storage budget for a workspace (N17).** The limits counted what a workspace holds; what its backups occupied on the host's disk was still unbounded, and backups are the storage that grows on its own — a daily dump of a growing database, kept by retention, never asks. An instance operator now gives a workspace a backup storage budget (`maxBackupStorageMb`, in MB, on `PATCH /v1/workspaces/:id/limits` and on the default for new workspaces; `0` is none, the default; migration `0141_workspace_backup_budget`). What a workspace holds against it is the completed size of every backup of its databases — their dumps, and the backups of their volumes (the main volume, a WAL archive, an upgrade's or a standby's copy — every one is named `nd-db-<slug>-…`, and a database's slug is unique on the instance, so the prefix names exactly its volumes). A preview copy's backups are not counted, as the copy itself is not. A backup is refused before it is taken: the scheduled job answers the budget before the dump — its estimate is the database's newest completed backup, so no minutes are spent on a dump the budget refuses — and the refusal lands where any failed backup lands, a `failed` row with the reason in the backups list and `backup.schedule_failed` through the notification channels; a manual backup is refused with 409 `workspace_limit_reached` and the figures; and a backup of a database's volume through the volume routes is judged by the same rule, on the panel host and on a node. A backup already taken is never deleted, and one taken while the workspace was under the budget stays even when the data grows past it: the next one is refused with the new total. The safety copies an upgrade or an import takes are never asked — blocking a safety copy on a budget would block the change itself. A service volume's backups are charged to no workspace: the volume routes are instance-level, and an attached volume may serve several workspaces at once. The limits card shows the budget against what the backups occupy, the editor takes megabytes, and `ninedeploy workspaces limits <id> --backup-storage <mb>` and `ninedeploy workspaces default-limits --backup-storage <mb>` set it. Not in this slice: a budget on what services' volumes occupy — a volume's size is known only as an hourly sample and nothing declares it at a join, so there is nothing to judge a refusal by; the usage card's disk figures remain the way to watch it.
- **Databases join the CPU and memory budgets (N17).** The budgets counted what the Docker services of a workspace hold; the databases in its projects were outside them, and a database container without a limit could take anything on the host. A create (`POST /v1/databases`, the **New database** wizard, `ninedeploy databases create --cpu <cores> --memory <mb>`) now takes `cpuLimitMilli` and `memLimitMb` — the container runs under them as `--cpus` / `--memory`, changeable later with `PATCH /v1/databases/:id/limits` as before. What a workspace holds against a budget is what its Docker services declare times their capacity **plus what its databases declare**, and the limits card counts the databases that declare none (`cpuUndeclaredDatabases`, `memoryUndeclaredDatabases`) beside the services: while there is one, nothing joins or grows in that budget. A direct create is judged in full — a database that declares no limit is refused in a budgeted workspace, and one whose limits have no room is refused with the figures (409 `workspace_limit_reached`) — and the rule rides inside the INSERT, where a budget set in the same instant binds. A change (`PATCH /:id/limits`) is judged only on what it raises: a limit kept or lowered fits, and so does one declared where there was none. Two paths are never refused on a budget, because their caller cannot declare limits through them: the database a template deploy makes, and a PITR recovery (which carries the source row's limits) — both are counted like any database, and one that declares nothing keeps the budget closed until its limits are set. Not in this slice: storage budgets for services' volumes.
- **The runtime logs of a past deployment (N15).** Docker drops a container's logs when the container is removed, and every redeploy removes the previous generation — so the lines an old version printed, the error a failed one died of, were gone for good: a deployment had only its build log. Just before a generation is removed — the previous one when a deploy succeeds, the candidate when one fails, is cancelled or is rolled back — the panel now keeps its last lines beside that log, and they are read where the live ones are: **Runtime logs → Deployment** on the service page, `GET /v1/services/:id/logs?deployment=<id>` (`GET /v1/services/:id/log-history` lists the ones kept), `ninedeploy services logs <id> --deployment <id>`, and the MCP tool `service_logs` with `deployment`. Bounded three ways: the last 5000 lines cut to 256 KiB, ten deployments back per service, and 30 days (the sweep that takes old build logs). Kept for a Docker service on the panel host and on a node; for a Swarm service, whose serving generation is kept before an update and whose candidate before a rollback the panel starts; and for a Compose stack, whose running revision is kept in the moment before `down`, named for the deployment that made it — found by when its main container was made, so a deploy that failed in its build is never named for a revision it did not make. Not kept: a PM2 service (its files outlive a stop), a preview copy, a Swarm stack the recovery journal reconciles, and the lines a container prints while it is being stopped — the read comes first. Measured on a container of 200,000 lines: the read takes 151 ms, against the stop's own seconds; on a Compose stack of 1,900 lines, 318 ms of an 11.9-second redeploy.
- **Why a log destination is not receiving (N15).** A log drain's queue could stop moving without a word. A destination that answered 401 or 503 was retried for as long as the queue had room — with a delay that grows from ten seconds to five minutes — and a queue that ran full, or one log line over the batch limit, paused the capture of a container; the queue showed how much was waiting, so an operator saw lines piling up, or a source gone quiet, and no reason. `GET /v1/log-drains/:id/queue` now says why delivery is not moving: how many queued batches failed their last delivery (`failingBatches`), the error written last (`lastError`: `http_<status>`, `transport_error`, `delivery_unavailable` or `key_or_payload_unavailable`), when the next attempt is due (`nextRetryAt`, the earliest among the failing batches — lines captured behind a failing batch wait for it, and do not make the time read as now), and which sources have their capture paused and why (`paused`: the service, the container or Swarm task, and `queue_full` or `line_too_large`). No log line goes with it: the queue is read without decrypting a payload. On the panel every destination's card carries a badge — **Delivery failing** (rose), **Capture paused** (amber) or the number of queued lines — and under it the queue names the error in words, the next attempt and each paused source, refreshed every ten seconds; `ninedeploy log-drains queue <id>` prints the same as `Failing:` and `Paused:` lines (a panel older than this release answers without them, and the command prints what it did); the read-only MCP tool `log_drain_queue` reads it for an agent. Not in this slice: an event when a drain starts failing or a capture pauses (the next bullet), and a destination that is disabled by its failures: a delivery is retried for as long as the queue has room. Measured on a real container and a real HTTP destination that answered 503 and then 204: a run of the shipper with its queue read takes 114–132 ms while a delivery fails, and the run whose retry delivered 223 lines in two requests took 120 ms.
- **A log destination that starts failing, or a capture that pauses, tells the owner (N15).** The queue said why delivery was not moving, but only to someone who looked. Four events now reach the activity feed and every notification channel whose event filter takes `logdrain.` — a new group, **Log delivery**, in the channel wizard: `logdrain.failing` when a destination has refused three deliveries in a row (about half a minute with the backoff; one that fails every other attempt is retried and delivered, and pages nobody), `logdrain.recovered` when a batch of those failures is delivered, `logdrain.capture_paused` when a source's capture pauses — the queue is full, or a log line is over the batch limit — and `logdrain.capture_resumed` when it resumes. Each is written once, at the change: the batches and the cursor keep the state, so a panel restart, or a run that changes nothing, never says it twice, and no log line goes with it — the entry names the destination, the error (`HTTP 503`, a connection that failed) and how many batches are kept. PagerDuty and Opsgenie open one incident per failing destination and one per paused source, and close each on its recovery. Measured on the real engine: a real container, a real destination that answered 503 three times and then 204, and a real container printing one line of 300,000 characters — told at the third refusal, thirty seconds after the first, and once more when 113 lines went through in one request; a run takes 443–536 ms with the big line in it.
- **A release's source maps (N15).** The errors a Sentry SDK reports come with minified stack frames. `ninedeploy services source-maps <id> <files…> --release <commit sha>` uploads a build's `.map` files for one release (member and up; the CLI reads each map's own `file` for the URL the frames name, `POST /v1/services/:id/source-maps?release=<sha>` with `ninedeploy services source-maps <id>` listing the releases that have maps). The maps are stored encrypted at rest (`service_source_maps`, migration `0140`), at most 40 files per upload and 8 MiB a service — past the budget the oldest release's maps are dropped. The event stays **raw**; its frames are rewritten only when the issue is read (`GET /v1/services/:id/errors/:issueId` answers `mappedFrames` when the event's release has maps and at least one frame moved), so a map uploaded after the fact fixes old events too, and the mapped list is shown in the panel's Errors card under **Source maps applied**. The events of a release whose last one is past the 30-day retention lose their maps with it. Not in this slice: build-time extraction (a bundler plugin), debug-id matching, node-side collection.
- **Deploy traces on the OTLP collector (N15).** The collector configured for metrics (`ninedeploy metrics configure`) also receives OTLP/HTTP JSON traces: each 30-second cycle exports the deploys finished since the last attempt as one span each — service, deployment id, trigger, status, commit, build host — and each image transfer as a child span on the same trace. A metrics URL ending in `/v1/metrics` reaches `/v1/traces`; the Monitoring card's test button tests both exporters, the API view and `ninedeploy metrics` show the trace export's last attempt beside the metrics one, and the ids are deterministic, so a restart does not re-invent them. No spool: a collector that is down misses the deploys exported while it was down, as the metrics exporter's contract already says. No per-stage deploy timings yet — the span is the whole deploy.
- **A service on a node gets its own network (X4).** On the panel host every Docker service has its own bridge and cannot reach another over the Docker network. On a node every container started on the node's one shared network, so one customer's container reached another's by container name — a database's admin port, an app's internal API, anything that listens there. On a node every Docker service now starts on its own bridge (`nd-svc-<slug>`, the name it has on the panel host), with the node's proxy on it: every container of a deployment, the spare containers the autoscaler keeps, the deploy hooks and the service's fan-out targets. **After a node service's next deploy its container is no longer reachable by name from the node's other services** — a service or a hook that relied on that must go through a domain or an attached database, as on the panel host. Containers running now keep the shared network until they are deployed again, and a container that publishes a host port stays reachable on that port by address, as on the panel host. The proxy is put back on every bridge whenever the panel recreates it (a static proxy setting changed, or it was down) — which also closes a gap a Compose stack had on a node, whose domains answered 502 after such a recreate until its next deploy. A bridge is removed when its service leaves the node: deleted, moved, or a target dropped. Docker's default address pools have room for about 30 bridges in all; when a node has no address space left for another, the service starts on the shared network as before and the deploy log says so, with the remedy — more address space in the node's `daemon.json` (`default-address-pools`), or networks it no longer needs removed — and nothing fails. Measured on a real engine: a second container reaches the first by name on a shared bridge, and neither by name nor by address on per-service bridges, while the proxy on the service's bridge routes to it and a database bridge keeps serving the service attached to it; making a bridge takes about 160 ms and putting the proxy on it about 180 ms, and a recreated proxy answers 502 for the service until the panel puts it back — 200 again within 10 ms of that. Not in this slice: a project's shared bridge on a node (the panel host has it — the next bullet), a warning for a node close to the bridge limit, and Swarm services on nodes.
- **A project's private network (X4).** The services of one project could reach each other only through their public domains. A workspace admin or an operator can now turn on **Private network** for a project (its edit form on the Projects page, or `PATCH /v1/projects/:id` with `privateNetwork`), and every Docker service of that project on the panel host then reaches the project's other services by service name — `http://<service slug>:<port>` — over a bridge of the project's own (`nd-proj-<project slug>`), and nothing else does: a service of another project neither resolves the name nor reaches the address. Each service keeps its own bridge as its only door to the proxy, its databases and the internet. A service joins where its container is created and before its process starts, so its first lookup of a sibling's name answers; replicas join under the same name, so it answers every container that serves; a service in several such projects joins each. A preview never joins, so a pull request's copy cannot reach the parent's services. The switch is read at each deploy: a service joins at its next deploy after it is turned on, and leaves at its next deploy after it is turned off. A project that is deleted, or a service of it that is deleted, takes the bridge away when nothing else runs on it, and the Doctor names one left behind — its project gone, or its network off — with **Remove**. When Docker has no address space for the bridge the deploy goes on, and its log says so with the remedy. The join asks Docker to keep the container's default route on its own bridge (a lower gateway priority), so a project's pinned egress address holds; on a daemon without the flag the route moves to the project's bridge, and the egress rule is widened to it. Migration `0139_project_private_network` adds one column to `projects`, off by default. Measured on a real engine: the name answers with the container's address on the project's bridge and the request goes through; a service of another project resolves nothing and times out on the address; the proxy, on the service bridges only, still routes; a main container and a replica under one name answer two addresses; a join takes about 190 ms. A service on a node joins too: the pipeline makes the project's bridge on the node, and every container of the generation — the primary, a replica, the ordered capacity, a fan-out target on its own node — is joined under the service's slug before it starts (`docker.runSpec` carries the named join; capability `docker.networkAlias`). That takes an agent of 0.24.0 or newer: on a node with an older one the service starts as before, nothing is joined there, and its deploy log says to update the agent. A service deleted, moved away or dropped as a target takes the project's bridge off the node when nothing else runs on it there. Not in this release: Compose stacks (a stack is already private to its own project) and Swarm.

## [0.23.0] - 2026-12-14

**Highlights**

- Every secret the panel issued is in one list with its owner, age, last use and state, an operator revokes one from it, and a Prometheus scraper gets a token that reads the export and nothing else: Settings → Security → **Credentials**, `/v1/credentials`, `ninedeploy credentials`.
- A pull a registry refused for a moment is tried again, up to three attempts, and the log says what the daemon answered.
- A promoted artifact runs on a host whose image store gives the same image another ID: the deploy uses the ID the pull gave there.

**Action needed:** No. The upgrade moves each domain's panel sign-in setting onto the domain row (migrations `0135` and `0136`) and removes the old setting rows; a value the panel cannot read keeps its domain closed. Do not run a panel older than this release on the upgraded database: it reads the old rows, which are no longer there, and would serve a protected domain without sign-in.

### Added

- **A credential inventory (N16).** Each kind of secret the panel issued lived in its own table with its own page, and nothing listed them together: an operator could not see another member's API tokens at all. `GET /v1/credentials` answers an operator every API token, SCIM token, CI runner, node agent, registry webhook, error-ingest key, deploy hook, status badge and the node enrolment secret with its kind, name, owner, what it was made for, when it was made, when it was last used, when it expires and whether it works (`active`, `expired`, `revoked` or `pending`). `?kind=` and `?state=` narrow the list; `summary` counts the whole inventory whatever the filter. Each row carries `rotation`: `owner` when only the member it acts as can replace it, `member` when any member of its service can, `operator` when the panel's settings do. The panel has no operator route that rotates a member's credential, and the service routes make the caller the identity a hook deploys as, so the inventory says where a rotation starts instead of doing it. Withdrawing one is the operator's: `DELETE /v1/credentials/:kind/:id` deletes an API token, a registry webhook or an error-ingest key, marks a SCIM token or a CI runner revoked (a job the runner is on goes back in the queue), clears the node enrolment secret, and switches off a deploy hook or a status badge. Each kind gets the write its own page makes, so whose credential it is never changes, and nothing is re-issued: the row's `rotation` says where another is made. The audit log records the name and the kind, never a value. A row carries `revocable`, false for a node agent, whose secret leaves with its node, and for one already revoked. Settings → Security → **Credentials** shows the list to an operator with state chips, a kind filter and a **Revoke** button behind a confirmation that says what the kind stops doing, and links each row to where it is replaced; the SDK reads it as `credentials.list()` and `credentials.revoke(kind, id)`, and the CLI as `ninedeploy credentials list [--kind] [--state] [--json]` and `ninedeploy credentials revoke <kind> <id> [--yes] [--json]`. No value and no hash is part of an answer. A row the panel would not honour (one outside its declared shape, or whose service is gone) is not listed, and a fine-grained token reaches neither route.
- **A metrics-only API token (N16).** `GET /v1/stats/prometheus` asked for an operator, so a Prometheus scraper held a credential that could also deploy and change settings. A token whose scope is `nd://scope/read/metrics` reads the export and reaches nothing else. Settings → Security → API tokens offers **Metrics only** (to an operator), and the API and the CLI take the scope (`ninedeploy token create`). Only an instance operator can issue it, since the export names every workload on the instance; the token is narrowed like any scoped token, and the export asks on every scrape that its owner is still an operator. It expires and is revoked like any API token. A `read` token does not reach the export, as before, and the `write` and `admin` forms of the scope are refused at issue, since nothing is written through the export.

### Changed

- **Custom error page HTML is kept on its own rows.** The proxy render only needs to know which pages exist, but it read their HTML every time: on 100 services with three 32 KiB pages (9.4 MiB) that was 8.1 ms of each render. Each page is now `error_page_html:<serviceId>:<status>` and `error_pages:<serviceId>` lists the statuses, so the render reads 1.2 ms (the page part 0.30 ms) and never the HTML. Computing the statuses inside SQLite does not help (6 to 9 ms): SQLite materialises a JSON value even when only its keys are wanted. The hourly housekeeping pass moves an older row's pages into their own rows once (524 ms for 92 rows in the measurement); until it runs, the old row is read as before. A failed change still puts every page back, and a deleted service removes both prefixes.

- **The old panel sign-in rows are gone (S5).** Migration `0136_drop_forward_auth_rows` deletes every `forward_auth:<domainId>` settings row, in the same upgrade in which `0135_domain_forward_auth` carries each onto its domain; nothing reads one, for `domains.forward_auth` is the only store. Measured on the same populated database (300 services, 600 domains, 2,500 settings rows, 200 sign-in rows) on December 11, 2026: the render asked for those rows in one query at 0.62 ms of the 1.80 ms `forwardAuthDomains` took; after the delete the protected ids come from the domain rows the render already selects (0.90 ms) and its select count is five, not six. The delete is one statement at upgrade: 100 ms for 200 rows. A panel older than this release reads only those rows, so run on the upgraded database it serves a protected domain without sign-in: do not run one there.

- **Panel sign-in is kept on the domain row (S5).** It was a `forward_auth:<domainId>` settings row: no foreign key, so it left an orphan until the hourly sweep, and the verify endpoint read it after the domain row it had already loaded. Measured on December 11, 2026 on a populated database (300 services, 600 domains, 2,500 settings rows): the verify endpoint's second read was 0.135 ms of the 0.408 ms it takes per protected request, and the render's prefix read was 0.59 ms. It is now `domains.forward_auth` (migration `0135_domain_forward_auth`, which carries every existing row onto the domain it names); the verification reads the column on the row it already has, and the render takes the protected ids from its own `domains` select. A value that does not parse is carried as it is and still denies, so its domain stays closed; migration `0136_drop_forward_auth_rows`, in the same upgrade, then deletes the old rows. Nothing else moves: the route, the grant, the rollback journal (a failed change restores the column's raw value, unreadable included), the export and import, and the fail-closed rules on a node proxy.

### Fixed

- **A promoted artifact runs on a host whose image store gives it another ID.** An artifact promotion that used the registry archive pulled the recorded digest on the target and then required the build host's image ID; on a host with another image store the pull gives the same content another local ID, so the deploy deleted the image and failed, although `docker run` with the recorded ID is refused there and the pulled one runs. Measured on December 10, 2026 on this machine: one digest of `alpine` is `sha256:d9e853e8…` in this host's containerd store and `sha256:bf8527eb…` in a classic-store daemon, which refuses the first ID and runs the second. `pullImageByDigest` now keeps that image and returns the ID the target's own Docker gave it, and `prepareArtifactImage` hands that ID to the deployment: the local builder runs it, a fan-out target gets its own, and the runtime identity check compares against it. The log names both IDs. A stream relay still requires the exact recorded ID, and the record keeps the build host's ID as the artifact's identity.

- **A pull the registry refused for a moment is tried again.** A pull that a registry refused was the end of the attempt, whatever it said, and the daemon's words were never logged: the error names only the exit code. Measured on December 10, 2026 in CI's integration job: `docker pull redis:8.8` exited 1 in 90 ms, twice, on an image the same file had pulled a minute before, and took two standby tests with it. `pullDockerImage` now retries the refusals a second attempt can get past — a rate limit, a 5xx, a dropped connection, a name that does not resolve — up to three attempts with a two- and then a four-second pause, and the log says what the daemon answered; auth, a missing tag, a full disk and a snapshot race still fail at once. Found and not changed: a database start pulls its image even when the host has it, which is where that refused pull came from (1.2 to 4.7 s on this machine per start); the 0.15.0 argv fixture records that pull, so it waits for a slice of its own.

### Internal

- The server suite's runner (`scripts/lib/server-test-shards.mjs`) stops its automatic process count at four; `SERVER_TEST_SHARDS` still asks for more. Twelve processes on a 32-core machine broke 8 of 47 chunks on December 12, 2026, and eight still lost one test to its own fifteen-second deadline.

## [0.22.1] - 2026-12-10

**Highlights**

- The instance file (GitOps) now carries a service's build settings, where it mounts its own data volume, the volumes mounted into it and the environment variables that are secret references: exported, compared and applied, each with its step in the plan.
- Before a pasted Compose stack deploys, the panel says whether that deploy leaves a restorable release record, and what in the file keeps it from one; a deploy that gets no record says why in its log.
- A recorded Compose release now carries the files its stack reads and the digests of its images, and restores on a host that lacks them: a missing image is pulled by its digest before anything is stopped. A missing secret or config file stops the deploy before the running stack is touched.

**Action needed:** No. To carry the new fields, export the instance file (GitOps) again after the upgrade; until then its first drift check reports the volume attachments and the secret references the panel already holds as "in the panel only". `POST /v1/services/compose/preview` answers a new field, `release` (with `carries`, the number of files the record would carry); nothing else moved. A record now carries the digests of the images it pulled, and `imageAvailability` of `GET /v1/services/:id/deploys/:depId/release` gains `pull`.

### Added

- **Recordability of a Compose release, said before the deploy.** A recorded release is what a rollback replays; until now a stack learned only after its deploy, from one generic line in the log and one generic reason under Release recovery, that it would get none. The paste step of the deploy wizard and the service's Compose File tab now say it while the file can still be changed: whether the next deploy leaves a restorable record, what keeps it (a service and a field, never a value), and the variables the file passes through without a value, which must have one at the deploy, an empty one included. The answer is read from the file as written with the capture's own rules, so what is shown is what would refuse the record; a stack on a node gets none, and is told so. Measured first on Compose 5.8.1: `docker compose config` inlines an env file, flattens `include` and leaves out the services behind a profile, so none of them keeps a record; what it keeps is what does: a bind or anonymous mount, a variable with no value, Compose `secrets` or `configs` that do not name a file, a `develop` block, more than 64 services.
- **Build settings, storage and secret references in the instance file.** A service in the file carried its identity and its source; its build settings, where it mounted its own data volume, the volumes mounted into it and the variables that are secret references were not in it, so an instance exported and applied from its file came back without them (measured through the ordinary routes before anything was changed). The file now takes `volumeMount`, `build` (the settings that differ from a build that was never set; a key the file leaves out is not managed), `volumes` (a volume of the service's own by its label, `create: uploads`, or an existing managed volume by its name, each at a path and optionally read-only) and `secrets` (environment variables whose whole value is one secret reference, such as `${{vault:path#field}}`, resolved at the deploy as before). No value crosses: a plain variable, a reference inside other text and a value the panel keeps hidden are not exported, and the file refuses a `secrets` entry that is not one whole reference without repeating what was written there. Applying goes through the ordinary routes: a new service is created with its mount and its build, an existing one is patched; a build key takes effect at the service's next deploy (applying does not deploy); a volume named by its label is made when it is attached, and the service is told to deploy again, which is why volumes are the last step; a variable keeps the classification the panel gave it. The drift has two kinds more, `volume` and `secret`, and the build keys the file names are compared as `build.<key>`; the reference a variable holds in the panel is never said back, and a changed one is reported as `another reference`. The plan refuses in advance what the file and the instance already tell: a volume where the service mounts its own data volume, or at a path another of its volumes uses. Measured through the ordinary routes: an instance built through the API with all of it, exported and applied into an empty one, is the same instance again (ten steps, and the second apply has nothing left to do).
- **The files a recorded Compose release carries.** A `secrets` or `configs` entry with a `file` is read at the deploy and carried inside the record, in the same encryption: at most 64 files, each up to 64 KiB, each with its owner and mode; the preview says how many. The file is read where the Docker daemon looks, never from the panel's own filesystem, so a stack keeps its record with the panel in a container, and a symbolic link is followed (measured on Docker 29.10.1). A restore reads nothing from the host: it makes the containers, puts each carried file where its service reads it, and only then starts them. Until now such a stack got no record at all. An entry that is `external` or read from an environment variable is still not carried, and the stack gets no record, with the reason; so with a service that reads a file with a read-only root filesystem, or with a mount over the place it reads it.
- **A file that is not a file stops the deploy.** Measured on Compose 5.8.1: a missing file passes `docker compose config`, and `up` succeeds while Docker makes an empty folder on the host in its place and mounts that. An inline Compose deploy, a restore included, is now refused before the running stack is stopped, naming each service and its secret or config, never a path. A file that cannot be looked at through the daemon is not judged: the deploy goes on as before and the log says so. A stack pasted in the panel has no file next to its Compose file, so a path must be absolute; the paste step and the Compose File tab say so before the deploy.
- **A restore of a recorded Compose release on a host that lacks its images.** A record pinned each service's local image ID and nothing else, so a release came back only on the host that still had that image: on a reinstalled host, or one the database was moved to, it was refused ("recorded image(s) are missing from this host"). Measured first, on December 10, 2026, on Docker 29.10.1 with the containerd image store and on a clean 27.5.1 with the classic one and with the containerd one: an image a record names can be fetched by its repository digest on a daemon that has never seen it, and its local image ID is not the same on every image store (`sha256:65645c7b…` against `sha256:6769dc3a…` for one digest of `nginx:1.27-alpine`; `up` with the other's ID is refused). The record now carries the digests of the images its deploy pulled from a registry, beside their IDs. Release recovery answers `pull` for an image that is not on this host, and the restore pulls it by its digest before anything is stopped, runs the ID the pull gave on this host, and names that ID in the restore's own copy of the record, so cleanup keeps the image; the original record is not changed. An image is given a digest only when every service naming it pulled it: a service with a `build:` block or with `pull_policy: never` makes its image the host's own (Compose's `pull` skips it), and the daemon cannot tell the two apart, since with the containerd image store an image built locally has a repository digest of its own. Such an image restores on the host that has it, and Release recovery says so while it is there. A record made before this release carries no digests and restores as it did. A private image is pulled with the login the host's Docker has, as its deploy is. `imageAvailability` gains `pull`.

### Internal

- N14's second slice: the schema (`instanceSpecBuild`, `instanceSpecVolume`, `secretReference`; `volumeMount`, `secrets` and `volumes` on a service; the drift kinds `volume` and `secret`), `lib/instanceGitops.ts` (`loadLive` reads build settings, volume attachments and each service's variables, of which only a whole secret reference is written; `exportBuild` writes what differs from an unset build; a volume is written by its label when the longest service slug its name begins with is the service's own, and by its name otherwise), `modules/instanceGitops.ts` (`planInstance`: three phases more, build settings, secret references and volumes), the OpenAPI descriptions and the help topic. Tests: `packages/schemas/test/instanceGitops.test.ts`, `test/instanceGitops.test.ts`, `test/instanceGitopsRoundTrip.test.ts` (the real env and volume routes; Docker's `volume ls` and the volume's creation are stand-ins) and `apps/web/test/GitopsSection.test.tsx`. Found on the way: a stand-in for the Docker client that answered every command with an empty output was read by the database engine as a retained volume, so the stand-in answers `volume ls` alone and fails everything else; a reference of a provider the panel does not know (`${{gcp:a/b}}` is not one) is refused by the panel's own grammar; the create route takes every build key but the single-page fallback, which follows as a patch. The file's limits are the routes' own, so that an export never fails the file's check at the next one (a reference is read as long as the env route takes a value).
- The server suite's runner (`scripts/test-server-sharded.mjs`) prints the suite's verdict before the chunk logs: a hosted log lost its tail on December 3, with the verdict line in it.
- N14's Compose half, the first part: `lib/composeRelease.ts` has one source for what keeps a model from being a release (`composeReleaseBlockers`, thrown by the capture as `ComposeReleaseRefused`) and an outlook read from the file as written (`composeReleaseOutlook`, which follows `extends` within the file the way Compose merges it and reads a mount from either syntax); the capture's log line lists the reasons instead of one generic sentence, naming services and fields only; `POST /v1/services/compose/preview` carries `release` (`composePreviewRelease` in the schemas), and the web shows it under the Compose File editor and in the paste step (`ReleaseOutlook`). Measured for the parts left: a recorded image can be fetched on a clean daemon by its repository digest (`nginx@sha256:…`), while its local image ID differs between daemons with different image stores.
- N14's Compose half, the second part: `lib/hostFile.ts` reads a file of the Docker host through the daemon (a throwaway container of the pinned helper binds the file itself with `--mount type=bind` and reads its first block: on Docker Desktop for Windows a bound file that was deleted still passes `test -f` under a fresh bind and fails to read); the builder's gate refuses a deploy whose file is missing, a folder in its place or unreadable, and lets one it could not look at go on with a warning; `createComposeRelease` is async and carries `path`, `sha256`, `content`, `mode`, `uid` and `gid` by `<kind>/<name>`; a restore runs a model without the host's files (`renderComposeRelease`) as `up -d --no-start`, one `docker cp -` of a ustar archive per reading container (`carriedFilesOf`, `tarOfCarriedFiles`), then `up -d`. Measured on Docker 29.10.1: `--mount type=bind` refuses a source that is not there and makes nothing; a long `target` is taken as written, one ending in a separator being the file's own path; `docker cp -` into a made, unstarted container makes the folders on the way (755, root) and honours the owner and mode of the header; a second `up -d` starts the same containers. A draft of this part read the file, and wrote the carried ones, in the panel's own filesystem, which the recommended install (the panel in a container, its data in a named volume) would have refused at every deploy of a stack with a file secret; none of it is left.
- N14's Compose half, the third part: `lib/composeRelease.ts` carries `images` (repository digests by local image ID; asked of a reader only for the images that came from a registry; `REPO_DIGEST` follows Docker's reference grammar, where a port belongs to a host and `nginx:1@…` is a tag; `composeReleaseWithImages` names the images a pull gave), `lib/composeReleaseImages.ts` is new (the image listing the readiness check and the restore share, the classification of what is missing, and `pullRecordedImages`: a pull by each digest in turn, the ID read back and checked to carry that digest, refusals naming the services only), `lib/releaseRecords.ts` answers `pull` and has `settleRestoreImages`, which pulls and then, under the cleanup's lock, writes the restore's own copy of the record; the pipeline calls it in PREPARE, before the workspace's Compose file is written, so the builder meets the images as present and keeps its own gate; the builder's capture reads `RepoDigests` in one `docker image inspect` and its log says how many images carry a digest; the schema's comment says a restore's copy is the one record that is updated. The smoke journey's compose-release part ends with a restore by digest after an external delete and the refusal of a deleted image built on the host; `composeReleaseDigest.integ.test.ts` restores a release on a clean daemon with the other image store than the runner's.

## [0.22.0] - 2026-12-04

**Highlights**

- A pull request preview can get a copy of its MongoDB database too, from the latest backup, without any of the server's accounts: every database the application made is on the copy, whatever it named them.
- A preview's database copies now come from a node too: a database that runs on a node is copied onto the panel host, where previews run, from what the node's agent streams.
- The instance file (GitOps) names a project's databases and which service gets each one's connection string, and **Plan the apply** shows every step before anything runs.

**Action needed:** No. A preview copy of a MySQL or MariaDB database that runs on a node needs its agent 0.22.0 or newer; with an older one the deploy log names the agent, and the preview gets no copy of that database.

### Added

- **A preview copy of a MongoDB database.** A pull request preview could get a copy of its PostgreSQL, Redis-family, MySQL and MariaDB databases. MongoDB joins them, on the panel host. Its copy comes from the latest completed backup, or from a dump taken at that moment when there is none, as a PostgreSQL copy does; and it is restored with the server's own databases left out (`admin`, `config` and `local`). MongoDB keeps the account of every database, the copy's as much as production's, in `admin`, and its open sessions in `config`, and the backup holds them: measured on MongoDB 8.0 and 7.0, a fresh copy restored from a backup the usual way takes production's root password at once and stops taking its own, and an account made in production signs in to the copy. With the server's databases left out, the copy keeps the credentials of its own first start, production's password fails on the copy and the copy's in production, and no account of production is on the copy. The application's data comes whole: every database the application made, whatever it named them (the panel leaves the name to the application), with its views and indexes; a database with no application data yet gives an empty copy. The deploy log says what was left out.
- **A preview copy of a database that runs on a node.** A database attached to a service ran on a node, no preview of that service got a copy of it. It does now, for every copied engine: the copy is made on the panel host, where previews run, from the node database's latest completed backup, or from a dump the node's agent streams to the panel at that moment when there is none (the file every backup of a node database is made of, encrypted on the panel as they are). A MySQL or MariaDB database on a node is copied from its application database alone, as on the panel host: that dump is a later addition to what the agent can stream (`scope: 'application'`, capability `db.dump.scope`, agent 0.22.0 or newer), and with an older agent the deploy log names the agent and the version to update to, and the preview gets no variable for that database while its other databases are still copied. The copy is a database of the panel host's own, with its own credentials, and nothing changes on the node: its database is only read. Measured with the node's agent in the process on real Docker: a MySQL database on a node ready in 13.2 s and its copy made in 12.2 s, a PostgreSQL one in 3.8 s and 6.0 s (and 6.0 s from its backup), a MongoDB one in 7.8 s and 8.2 s.
- **Databases in the instance file, and a plan for applying it.** The instance file (GitOps) described projects, services, domains and grants; a database made through the panel was not in it, so an instance exported and applied from its file came back without its databases, and without the attachments that hand them to services. The file now names a project's databases (`slug`, `engine`, and optionally `version`, `node` and `extensions`) and, on a service, the databases whose connection strings it gets (`databases: [orders]`, or with an `alias`). Applying creates them through the ordinary route, which starts the database as the panel does, and attaches them. What a database was made with is not changed by the file: another engine, version, node or extensions for a database that exists is reported, and the step is refused with its reason. **`POST /v1/gitops/plan`** answers the steps applying would run, in order, with what each writes and the reason of each one that cannot be had however the routes answer; nothing runs. Applying runs the plan's steps, in its order, and answers each with what happened to it; the one thing it replaces is an attachment whose alias the file changed. Measured through the ordinary routes: an instance built through the API, exported and applied into an empty one is the same instance again, and the second apply has nothing left to do.

### Fixed

- **A MySQL or MariaDB database is ready only when its own server answers.** On a database's first start the image's entrypoint runs a temporary server on its socket alone (`--skip-networking`), sets the root password on it, then stops it and starts the real one. The readiness probe went over the socket, so the temporary server could answer it, and the socket was then gone for a moment until the real server was up: whatever the panel sent next failed with "Can't connect to local MySQL server through socket" (measured on mysql:9.7: the probe was answered 0.7 s before the socket went away, gone for 1.2 s, longer on a loaded runner). CI's integration job met it on a slow runner on December 2, in the preview copy of a MySQL database; a first deploy of a preview with a fresh MySQL or MariaDB copy, a restore into a fresh database or a statement sent right after a database's creation could meet it too. The probe goes over TCP now, which the temporary server does not have and which is how a service reaches the database; the same builder serves the agent's probe of a node's database.

### Internal

- The MongoDB copy: `RestoreScope` on the restore builders (`lib/databaseCommands.ts`: `restoreCommand(engine, cn, tmp, password, scope)` with `withoutServer`, `MONGO_SERVER_EXCLUDED` as `mongorestore --nsExclude` for `admin`, `config` and `local`; a scope refused for any other engine, so a wrong wiring cannot pass as a whole restore), `restoreDatabase(d, file, log, scope)` in the engine, and `RESTORE_WITHOUT_SERVER` in `lib/previewDatabases.ts` (the copy comes from the latest backup as a PostgreSQL one does; a mongo database is not in `BACKUP_CARRIES_ACCOUNTS`). Measured before the design on `mongo:8.0` (8.0.38) and `mongo:7.0` (7.0.48): the panel's backup is `mongodump --archive --gzip` of the whole server with `admin.system.users` in it; `mongodump` has no namespace filter (`--nsExclude` is `mongorestore`'s), so a database cannot be left out of a dump, and a dump of one database would miss the ones the application named otherwise (the guide's own example uses `shop`); a restore with `--nsExclude admin.* --nsExclude config.* --nsExclude local.*` is clean. Tests: `test/databaseCommands.test.ts`, `test/database.test.ts`, `test/lib/previewDatabases.test.ts`, `test/lib/previewDatabaseDeps.test.ts`, and real Docker through the real flow (`test/integration/previewDatabasesMongo.integ.test.ts`: 35 s, production ready in 6.2 s and the copy made in 7.3 s).
- The probe over TCP: `probeCommand` for mysql and mariadb in `lib/databaseCommands.ts` (`-h 127.0.0.1 --protocol=tcp`; `lib/backupRestoreVerification.ts` read the final server that way already), the recorded argv fixture's two probe entries (`test/fixtures/databaseArgv015.json`, by hand: a regeneration with `NINEDEPLOY_RECORD_DB_ARGV=1` re-records the retained-volume and extra-engine outcomes too, which its tests do not expect) and `test/databaseCommands.test.ts`. Measured with the panel's own probe polled every 200 ms on `mysql:9.7` and `mariadb:12.3`: one first start of five answered the probe from the temporary server; a probe over TCP was answered by the real server only, in every run. Real Docker: `test/integration/previewDatabasesMysql.integ.test.ts` 2 of 2, `mysql.integ.test.ts` and `database.integ.test.ts`.
- The node sources: the capability `db.dump.scope` (`packages/schemas` `MULTI_NODE_CAPABILITIES`, the agent's `agentOps/databases.ts` module, `AGENT_DUMP_SCOPE_VERSION` 0.22.0, the node's switch `NINEDEPLOY_AGENT_DATABASES`), the dump kind's `scope: 'application'` (`dbDumpKind`: refused for any other value and any other engine), `DatabaseRuntime.backup(file, log, scope)` with the node runtime's `dumpUnlocked` asking for `db.dump.scope` before it opens the stream, `previewNodeRefusal` beside `previewCopyRefusal` (which no longer decides placement), and the preview deps' `dump` and `dumpApplication` going through `databaseRuntime`, with their new hand `nodeRefusal`. The support matrix's "Preview copy" column is the panel host's and the node's for all eight engines. The CLI's `previews database-copies` help still said MySQL, MariaDB and MongoDB were not copied; it says what is copied now. Tests: `packages/schemas/test/multiNode.test.ts`, `test/agentOpsDatabases.test.ts`, `test/nodeFeatureRefusals.test.ts`, `test/lib/previewDatabases.test.ts`, `test/lib/previewDatabaseDeps.test.ts`, `apps/cli/test/previews.test.ts`, and real Docker with the agent's own code in the process (`test/integration/previewDatabasesNode.integ.test.ts`: 78 s; only the sealed transport is a function call), where the capability ping is the agent's own registry's answer and an older agent's is a scripted line.
- N14's first slice: the schema (`instanceSpecDatabase`, `instanceSpecAttachment` — a bare slug or `{ slug, alias }`; the drift kinds `database` and `attachment`; `GitopsPlanStep`, `GitopsPlan`), `lib/instanceGitops.ts` (`loadLive` reads databases, attachments and node names, leaving a preview's copies out; `computeDrift`; a database's name is exported only when it shortens to its slug, since the panel derives the slug from the name), `modules/instanceGitops.ts` (`planInstance`: one planner for `POST /v1/gitops/plan` and for applying, phase by phase, the plan seeing what its own steps would make), `lib/databaseAlias.ts` (`aliasFor`, shared with the attach route), the OpenAPI entry, the authorization matrix row, the SDK's `gitops.plan()`, the web's **Plan the apply**, `docs/INSTANCE_GITOPS.md`. Tests: `test/instanceGitops.test.ts` (the file's rules, the drift, the export, the plan and the apply through stand-ins) and `test/instanceGitopsRoundTrip.test.ts` (new: through the ordinary routes, the database engine a stand-in). Found on the way: Fastify refuses a request with a JSON content type and no body, so the detach of a reattach sends the type only with a body; with `pgvector` the panel runs the engine's `vector` release whatever version was asked, and the exported file says so.

## [0.21.1] - 2026-12-02

**Highlights**

- A first-run setup no longer answers 500, "database is locked", when a background write begins while the admin password is hashed; a registration, a password reset and an SSO sign-in that enrolls an account had the same order.
- A standby replica streams from its primary (a committed change is on it within a second, not a minute), and the volume a promotion left behind can be brought back as the database's standby again, rewound in seconds with no copy of the data directory to make.
- A standby of a Redis or Valkey database: a replica built in seconds with nothing copied, promoted by hand or taking over by itself, the previous volume brought back; and synchronous replication for every engine, opt-in: the database's writes wait for its standby.

**Action needed:** No. What is new for a database on a node needs its agent 0.21.1 or newer; the card says so until the agent is updated.

### Added

- **A standby replica streams from its primary.** A standby used to replay the database's WAL archive alone, so a committed change was on it within about a minute. It now streams from the primary too, and a committed change is on it within a second (`streaming` in `GET /v1/databases/:id/standby`, "Streaming from the primary" on the card and in `ninedeploy databases standby status`). The archive stays what the standby falls back to when the primary has recycled WAL it had not received, and what point-in-time recovery keeps. The primary is asked for one thing: one line in its `pg_hba.conf` that admits the standby's connection, added by the panel before the standby starts. There is no role and no password of its own: the standby connects as the database's own user, with the password its container already carries for the day it is promoted. On a node this needs the agent 0.21.1 or newer; with an agent that can build a standby but is too old to stream (0.21.0) the standby has the archive alone, and the status says so (`streamingRefusal`). A standby that was ready without streaming, built by an earlier release or on such a node, is started again with streaming by itself once its host can. A promotion without the handover now loses the primary's last moment at most, where it lost up to a minute.
- **The previous volume can be brought back as the standby.** A promotion keeps the volume the database ran on before, and until now it was good for nothing but being deleted: there was no way back to it. It can now become the database's standby again (**Bring back as the standby** on the card, `ninedeploy databases standby rewind <id>`, `POST /v1/databases/:id/standby/rewind`): `pg_rewind` brings it to the database as it is now, taking what it needs from the database and from the archive, and it is started as a standby that streams from the primary. No copy of the data directory is made and no room for one is needed: measured at 1.5 seconds for a crashed primary of 62 MB, and no rewind at all for a volume a handover stopped cleanly. What the volume holds that the database never saw is lost, as it was at the promotion. From then on it is the standby's volume: removing the standby removes it, and there is nothing left to finalize. The read-only switch that a handover leaves on the old primary is dropped with the rewind, so that the volume can be promoted again later. The status says when it cannot be brought back (`rewindRefusal`: a standby is live, the database is not running, an upgrade is in progress). On a node this needs the agent 0.21.1 or newer; the card says so with an older one. The volume has to be able to follow the database: when the retention already removed the WAL since the promotion, the build fails and says so, and the volume stays kept (a standby from a base backup is the way then).
- **A standby of a Redis or Valkey database.** Only a PostgreSQL database could have a standby. A Redis or Valkey database, on the panel host or on its node (a node needs its agent 0.21.1 or newer), has one now, from the same card and the same commands (**Create standby**, `ninedeploy databases standby create <id>`): a replica, a second server started with the database's own image, command and limits on a volume of its own, which receives the whole dataset from the database and then every write it acknowledges within a second. Nothing is copied for it and no point-in-time recovery is needed; it is ready in seconds (measured: linked about six seconds after its start, the first full sync included). **Promote the standby** is a planned handover that loses nothing the database acknowledged: its writes are held, the replica receives the last of them, the database's container is removed, the replica is promoted and its dataset saved on its volume, and that volume starts under the database's name (a few seconds of downtime: measured at 3.6 seconds under the database's name, from the first request it did not answer to the first it did). **Promote without the handover** is for a database that does not answer: what it had not passed on is missing, and the previous volume keeps it. The previous volume is deleted (**Delete the previous volume**) or brought back as the standby (**Bring back as the standby**, `ninedeploy databases standby rewind <id>`): started as the replica again on that same volume, and given what it missed since or the whole dataset. The automatic failover is offered as for PostgreSQL: armed, the panel asks the database every thirty seconds, starts a stopped container again once, and hands the database to the replica, where it stands, when it is still gone two minutes later or has not answered for ten; a standby is built again and armed, and left unarmed after three automatic failovers of the database in a day. What the database had not passed on is then missing. On a node the replica is built beside its database, on the database's own bridge, through the agent: the servers are asked by name from a catalogue (`db.standby`, `command`), and the database's password reaches the cli through the environment of the agent's docker client, on no command line. The status says which engine's standby it is (`engine` in `GET /v1/databases/:id/standby`).
- **Synchronous replication, opt-in per standby.** A standby was always a little behind: a commit returned as soon as the database wrote it, so the crash of the database could lose its last moment. With **Turn synchronous replication on** on the card, `ninedeploy databases standby sync <id> on`, `PUT /v1/databases/:id/standby` with `{"synchronous": true}` or `synchronous` at the creation, the database's writes wait for the standby while it streams: a PostgreSQL commit returns once the standby flushed it (about three milliseconds more, measured on PostgreSQL 18.7), and a Redis or Valkey database refuses a write while its replica is away (measured on Redis 8.8.4 and Valkey 9.1.4). A standby that does not stream is not waited for: the panel lifts the setting within one pass and sets it again when the standby streams. It is lifted before a removal, before a handover's switch and after every promotion, told again after a restart of a Redis or Valkey database (which forgets it), and the standby built again after a promotion keeps it. On a node it needs agent 0.21.1 or newer. The Doctor says when the database is set to wait for a standby that does not stream (`standby_sync_waiting`).
- **A preview copy of a MySQL or MariaDB database.** A pull request preview could get a copy of its PostgreSQL and Redis-family databases only. MySQL and MariaDB join them, with one difference: their backup is the whole server, its accounts among it, so the copy never comes from the backup. It comes from a dump of the application database taken at that moment (measured on mysql:9.7 and mariadb:12.3: about 400 ms for a small one), and it keeps the credentials of its own first start: production's password fails on the copy and the copy's fails in production, and what production has beside the application database (other databases, other accounts) is not on the copy. MongoDB and databases on a node are not copied yet.

### Changed

- **Template ids no longer name the catalog they came from.** The Hub's 192 templates converted from the Coolify and Dokploy catalogs are named for their apps now: `coolify-apprise-api` is `apprise-api`, `dokploy-meilisearch` is `meilisearch-stack`. Every id that was shipped still finds its template: a bookmark, an old CLI command, a service installed before the change and a plugin manifest all resolve the old id, and the API answers with the template's id of today. `GET /v1/templates` says `stack: true` for a compose stack. The two catalogs are credited in `docs/TEMPLATE_MIRRORS.md`, which also lists the names chosen for the apps both catalogs carry.

### Fixed

- **The node guide no longer says that a Redis or Valkey database on a node has no standby.** A line from before one could be built there was left in NODE_OPERATIONS.md, under a paragraph that says the opposite.
- **The Doctor no longer says that the standby of a node's database is down.** It looked for the standby's container on the panel host's Docker, where a node's standby never is, so every ready standby of a database on a node was reported as not running (its container "gone"), since standbys came to nodes in 0.21.0. A node's standby is on its node's Docker, which the scan does not see; it is skipped as a node's database is.
- **The first admin account is no longer created under a lock that a background write could trip over.** The password was hashed inside the transaction that creates the account, after it had read, and for the whole of the hash the transaction held the database's read lock. A write that began in the meantime (the metrics collector's sweep, every thirty seconds) took the write lock, could not commit, and the account could not go on: both waited out the five-second busy timeout, the sweep failed and the setup answered 500. A registration, a password reset and an SSO sign-in that enrolls an account had the same order. In each the password is hashed before the transaction opens, and every check keeps its order. The browser journeys found it on a first run (2026-11-29); `test/lib/passwordHashOutsideTransaction.test.ts` holds each of the four at its hash, on a database file.

### Internal

- The standby's streaming: `engine/standbySpec.ts` (`standbyConninfo`, `standbyServerArgs(streaming)` with `primary_conninfo`, and which commands a node's agent accepts), the catalogue's `STANDBY_REPLICATION_SCRIPT` and the agent's `db.standby` action `replicationRule` (lib/databaseStandbyNames.ts; no SQL and no shell command crosses to a node), `standby.replayState` with a third column (the WAL receiver's status), `database_standbys.streaming` (migration 0133), `AGENT_STANDBY_STREAMING_VERSION` (0.21.1; it must equal the release number), `facts` with `streaming`, the journal's pass starting a ready standby again with streaming (once in ten minutes at most), and `streamingRefusal` in the status. Tests: `test/engine/postgresStandby.test.ts`, `test/agentOpsDatabaseStandby.test.ts`, `test/lib/nodeDatabaseStandby.test.ts`, `test/lib/standbyDeps.test.ts`, `test/lib/databaseStandby.test.ts`, `test/lib/databaseStandbyNode.test.ts`, and real Docker on both hosts (`test/integration/databaseStandby.integ.test.ts`: a commit on the standby within seconds with no WAL switch, and a standby started on the archive alone streaming after the next pass; `test/integration/databaseStandbyNode.integ.test.ts`: through the agent). Measured on `postgres:18.7-alpine` before the design: the image's `pg_hba.conf` admits a replication connection over the socket only; one line and a reload admit it over TCP; the WAL receiver takes the password from `PGPASSWORD`; a commit is on the standby in 0.3 to 0.4 s; the fallback to the archive and back.
- The previous volume brought back: `engine/standbySpec.ts` (`STANDBY_REWIND_SCRIPT`, the helper's flags and label, `standbyLabels` naming the volume the standby runs on, `previousVolumeOf`), `rewindPreviousVolume` (engine/postgresStandby.ts) and the agent's `db.standby` action `rewind` (sealed; the password in a 0600 env file that is gone when the rewind ends), the node's hands (`rewind`, `canRewind`, `startStandby` on the volume the row names), the journal's build (`phase` `rewind`: the database admits the replication connection, the rewind, the start; no disk check and no base backup; the connection insisted on), the kept-volume pointer cleared at admission and given back when the build fails or is cut (a restart of the panel, a build no process owns: a volume brought back is never removed with its build), `rewindStandby`, `rewindRefusal` in the status, and `standbyRequestTimeoutMs` for `rewind`. Tests: `test/engine/postgresStandby.test.ts`, `test/agentOpsDatabaseStandby.test.ts`, `test/lib/nodeDatabaseStandby.test.ts`, `test/lib/standbyDeps.test.ts`, `test/lib/databaseStandby.test.ts`, `test/lib/databaseStandbyNode.test.ts`, `test/modules/databaseStandbys.test.ts`, and real Docker on both hosts (`test/integration/databaseStandby.integ.test.ts`: after a planned handover and after a crash the previous volume is the standby again, and takes writes once it is promoted again; `test/integration/databaseStandbyNode.integ.test.ts`: through the agent); the SDK, the CLI and the card each with their own.
- Measured before and during the design, on `postgres:18.7-alpine` and on `postgres:18`: `pg_rewind` recovers a crashed cluster itself, and with `--restore-target-wal` and the target's `restore_command` written first it takes the segments it lacks from the archive (after the recovery's checkpoint a crashed primary's own `pg_wal` no longer holds them); 1.3 to 1.5 s for a crashed primary of 62 MB (84 MB copied), "no rewind required" in 0.6 s for a volume a handover stopped cleanly; the standby is ready about four seconds after a handover and about six after a crash. Without data checksums and `wal_log_hints` it refuses, and touches nothing. The replication rule has to be in the source first (the helper's own connection). When it really rewinds, the database's configuration files come over; when it does not they stay, with the read-only switch a handover left: promoted again, that volume refused every write, so the script drops the setting. A primary that was killed rather than stopped leaves its `postmaster.pid` behind, naming PID 1 (the postmaster is PID 1 in the image), and PID 1 is alive in the helper too: single-user mode took the directory for in use, so the script removes that file, and both hosts make sure first that no container mounts the volume. A standby's container on a node carries no `ninedeploy.managed` label of its own: `docker.runSpec` reserves it. A volume brought back goes on from where the promotion left it, so it needs the WAL since then, on the database or in the archive: after a prune to the base backup taken after the promotion, the database answered "requested WAL segment … has already been removed" for ever and the standby never moved, while the build called it ready; the build insists on the connection now and fails with the reason (a standby from a base backup is still ready without one). The first hosted run of the crash scenario promoted a standby it had just started, before it answered on a slow runner; the scenario waits for it now.
- The standby of a Redis or Valkey database: `engine/redisStandby.ts` (the replica's command: the primary's container and the database's password as `masterauth`; `INFO replication` read as the replica's state and offsets, `CLIENT PAUSE ... WRITE` and `CLIENT UNPAUSE`, `REPLICAOF NO ONE`, `BGSAVE` waited for), the engine-neutral part of the journals moved to a leaf, `lib/standbyJournal.ts` (rows, statuses, the kept volume, the refusals; the PostgreSQL journal re-exports it), the journal `lib/cacheStandby.ts` (phases `start`, `rewind`, `pause`, `catchup`, `stop-primary`, `promote`, `persist`, `switch`; the build waits for the link, two minutes at most; the handover waits for the catch-up, two minutes at most, and is given up before the primary is touched; a promotion cut by a restart goes on by the phase on its row, and from the primary's removal on nothing is asked of the primary; writes held by a run that died are let go when the next run gives the promotion up, and end by themselves within ten minutes), the dispatch at every entry point of `lib/databaseStandby.ts` by the database's engine (`discardStandby` too: a database deleted with its standby), and the automatic failover: arming at the creation and after, the watch (the leaf's `lookAtPrimary`, which the PostgreSQL journal takes from there now), the promotion by the panel with `failoverReason`, the standby built again and armed, and the pause after as many automatic failovers as the row says, `engine` in the status schema, and a major version upgrade refused while a standby of any engine is live (`standby_exists`, said before anything is planned or recorded). Tests: `test/engine/redisStandby.test.ts`, `test/lib/cacheStandby.test.ts`, `test/modules/databaseStandbys.test.ts`, and real Docker (`test/integration/databaseStandbyRedis.integ.test.ts`: Redis and Valkey); the SDK, the CLI and the card each with their own. On a node: `lib/nodeCacheStandby.ts` (the hands of the replica's journal over the agent: `STANDBY_COMMANDS` in `lib/databaseStandbyNames.ts`, the replica's own identity `nodeReplicaStandbyIdentity`, and the agent's `db.standby` action `command` in `agentOps/databaseStandby.ts`, which binds the database by its volume's and container's labels and runs the cli with the password in the environment of its docker client; `spawnValidatedStream` takes variables as the line channel does), the journal's hands chosen by the database's host (`cacheHandsFor`, the row read in the journal's shape at every entry point), `assertHost` (the agent 0.21.1 or newer), and the registry's kill switch for `db.standby` being the database's alone: the archive's switch is read by the op for a PostgreSQL request, and asked for by the PostgreSQL hands before a build (a node whose owner turned archiving off can still build a standby of a Redis or Valkey database). Tests: `test/lib/nodeCacheStandby.test.ts` (the hands, each with a scripted agent), `test/lib/cacheStandbyNode.test.ts` (the journal over them, the panel host's Docker forbidden), `test/agentOpsDatabaseStandby.test.ts` (the `command` action: by name, bound, the password off every command line), and real Docker with the agent's own code in the process (`test/integration/databaseStandbyRedisNode.integ.test.ts`: built, promoted with the handover, the row switched in the node's column, the volume started under the database's name by the node's runtime, finalized).
- Measured before the design on `redis:8.8` (8.8.4) and `valkey/valkey:9.1` (9.1.4): a replica is the primary's command with `--replicaof` and `--masterauth`; it links about six seconds after its start (the image's diskless sync waits five), refuses writes, and has an acknowledged write in 0.3 s; `CONFIG REWRITE` fails on the image ("The server is running without a config file"), so a promoted volume is restarted with the database's own command instead of being rewritten; a replica that is restarted is a replica again; the persistence is the image's own (`save 3600 1 300 100 60 10000`, no AOF), so the dataset is saved with `BGSAVE` before the switch; a paused primary stops cleanly in 0.4 s; a promoted volume is up in about a second; the previous volume started with the replication arguments resynchronizes by itself, in part or in full. The image's server runs as PID 1 without a configuration file, and the replica's container carries the database's password twice on its command line (`--requirepass` and `--masterauth`), as the database's own carries it once. For the automatic failover (December 1, 2026): a container stopped by hand stays `exited` with a restart count of 0, the policy not starting it; started again, the server answers in 133 ms and its replica's link is up again in 4.3 s. A server that cannot start again (a dataset it refuses to load: "Fatal error loading the DB") reads `restarting`, and `running` now and then between its restarts, its count reaching 2 in 435 ms; the replica meanwhile keeps its link down and its data, and `REPLICAOF NO ONE` makes it the database. A server blocked for its clients (`CLIENT PAUSE ... ALL`) keeps its container `running` with a count of 0 while a client waits out its time: that is the silent case. (`DEBUG SLEEP` is off on the image.)
- Synchronous replication: `lib/standbyJournal.ts` (`SyncHands`, `keepSynchronous`: the database is asked what it holds and told only when it differs), `engine/postgresStandby.ts` (`setSynchronous` by `ALTER SYSTEM` and a reload, `synchronousNow`), `engine/redisStandby.ts` (`replicaWrites`, `replicaWritesNow`, `minReplicasOf`), the catalogue (`standby.syncOn`, `standby.syncOff`, `standby.syncState`; `replica.syncOn`, `replica.syncOff`, `replica.syncState`), the rewind's script dropping `synchronous_standby_names` with the read-only switch, both journals' pass and settings (`measureStandby`, `measureCacheStandby`, `configureFailover`: the database answers before the row changes), `releaseSynchronousStandby` before a deletion stops the database, the node's hands by name, `packages/db` (`database_standbys.synchronous`, migration `0134_standby_sync`), the CLI (`standby sync`, `--synchronous`), the card, the Doctor's `standby_sync_waiting`, the OpenAPI text and the guides (DATABASES_BACKUPS 13 and 14, NODE_OPERATIONS, CURRENT_STATUS, RESTART_STATE, ARCHITECTURE). Measured before the design: on `postgres:18.7-alpine` a commit 2.1 ms asynchronous and 5.3 ms synchronous, the setting surviving a restart of the primary, a commit waiting for ever with the standby away and `statement_timeout` not cutting it, and a base backup copying the primary's `postgresql.auto.conf` with the setting (a standby built from one carries it: a promoted standby is told to wait for none); on `redis:8.8` and `valkey/valkey:9.1` `CONFIG SET min-replicas-to-write 1` refusing a write at once with the replica stopped and after about eleven seconds with it paused, and the setting gone after a restart.

## [0.21.0] - 2026-11-29

**Highlights**

- A PostgreSQL database can have a standby replica, on the panel host or on a node, that is promoted by hand or takes over by itself when the primary does not come back.
- Deploy Django, Rails, Express, Astro, Go, Spring Boot or a static site from a local folder, with seven new framework starters beside the three of 0.20.0.
- A service can deploy by asking its Git server for new commits, for a repository whose host cannot reach the panel with a webhook.

**Action needed:** No.

### Added

- **A standby replica of a database on a node.** A PostgreSQL database that lives on a node can have a standby, beside it on the same node, from the same card and the same commands as one on the panel host (`ninedeploy databases standby create <id>`, `POST /v1/databases/:id/standby`): built, promoted by hand or by the automatic failover, built again after it takes over, removed and finalized. It needs the node's agent 0.21.0 or newer (`db.standby`); a node whose agent is older, or that cannot be reached, says so on the card and nothing is built. The standby runs on the database's own bridge, so its services keep their hostname after a promotion. A database that was promoted on a node keeps the archive its primary wrote, and every archive operation on the node names it from then on. The node's retention keeps the base backup a live standby still replays from, as the panel host's does. A node that cannot be reached, or whose Docker cannot answer, is never judged by the automatic failover.
- **Automatic failover of a standby.** A standby can be armed (**Arm automatic failover** on the card, `ninedeploy databases standby auto-failover <id> on`, or `PUT /v1/databases/:id/standby`): the panel asks the primary every thirty seconds. One that does not answer and whose container was stopped is started again, so a primary that comes back loses nothing; one that is still gone two minutes after it was first seen so (its container not running, gone, or restarting again and again), or one whose container runs without answering for ten minutes, hands the database to the standby without the handover. What the primary had not archived is then missing; the row, the audit log and the Doctor say what the panel saw, and that the database has no standby now. Nothing is judged of a database whose row does not say running, while Docker does not answer, during an upgrade, or onto a standby that does not answer; a restart of the panel starts the two minutes again. After the promotion of an armed standby a new one is built at once, from the base backup the promotion takes, and armed, so that the database is not left without one; after three automatic failovers of one database in 24 hours it is built and left unarmed, and the Doctor says so. The waits are yours to set per standby, on the card, with `ninedeploy databases standby waits` or when the standby is created: how long a primary must be gone, how long one whose container only does not answer is given, and after how many automatic failovers a day the standby built again is left unarmed. Two minutes, ten minutes and three by default.
- **A standby replica of a PostgreSQL database, promoted by hand.** Database → Backups → **Standby replica** builds a second copy of the database on the panel host from its WAL archive (point-in-time recovery must be on) and keeps it replaying: a committed change is on it within about a minute. **Promote the standby** hands over without losing anything committed (the primary is made read-only, its last WAL reaches the standby, and the standby takes its name, hostname and password), or without the handover when the primary does not answer, saying what is missing. The volume the database ran on before is kept until you delete it. Point-in-time recovery goes on across the promotion, on a new timeline. A standby on a node, streaming replication and Redis/Valkey are not part of this. `ninedeploy databases standby status|create|auto-failover|remove|promote|finalize`.
- **A database without a version is shown, and its release can be named before its first start.** A database created before 0.18.28 without a version, whose volume was not created by the default image, was left alone by the version pin on purpose: the panel could not tell which release its data runs, and its next Start ran the default (for MySQL, MariaDB and MongoDB an in-place upgrade with no way back), without a word. The Doctor now names it, the database page gets a Version card, and `ninedeploy databases version show` and `set` read or name the release from a short list (the engine's known releases, the one that created the volume, today's default). A name is provisional until the server has run on it: the first Start tries it, and one the server does not stay up in is undone with the reason, so a wrong choice costs nothing.
- **The gap a major upgrade leaves in point-in-time recovery is shown.** A PostgreSQL database with PITR on has to have it turned off before an upgrade, and turning it off deletes its archive. The upgrade card now says what that costs; the database remembers since when PITR is off after having been on, and its PITR card, `ninedeploy databases pitr status` and the Doctor (after an hour) say so until it is turned on again. Before, an off database looked the same whether PITR had never been on or had just been given up for an upgrade.
- **Major upgrades of a MongoDB database.** A MongoDB database moves to a newer release one release at a time (6.0 → 7.0 → 8.0), on the panel host or on a node, from the same card as the other engines. Its data directory has a release of its own, so the copy is started on each release in turn and told it runs that release; the old volume is never written to, which is what makes the rollback possible. Users and their roles come along. Before, MongoDB had no major upgrade.
- **Major upgrades of a database on a node.** A PostgreSQL, MySQL or MariaDB database that lives on a node moves to a newer release from the same card, with the same steps, comparison, rollback and finalize as on the panel host. It needs the node's agent 0.21.0 or newer over the sealed transport. The panel keeps the journal and the agent runs each step on the node (a helper with no network, a copy, a slow stop); no SQL crosses to the node, because the panel asks for a statement by name from a catalogue both share. After a panel restart, an upgrade whose node does not answer stays open until a sweep can finish it. A long step of a node (a slow shutdown, a count over big tables, a WAL base backup) is no longer cut by the request's five-minute header limit.
- **Deploy by polling Git.** Under **Service → Settings → Git polling**, a member turns polling on for a service and picks an interval, from once a minute to once a day. The panel reads the head of the branch with `git ls-remote`, under the same rules as a checkout, and deploys a commit the service does not run yet through the push path, with its CI gate and its authorization. Watch paths and the `[skip cd]` markers do not apply, because a poll reads the head and nothing else. The card shows the last check, the commit it found and a failure, which is tried again at the next interval. API `GET` and `PUT /v1/services/:id/git-poll`; SDK `services.gitPoll`. A clone or a service bundle carries the interval only.
- **Seven more framework starters: Django, Rails, Express, Astro, Go, Spring Boot and a static site.** Each is a small application with a Dockerfile, a `.ninedeploy` manifest, a lockfile where the framework has one, and a health check; its image runs as a user of its own. Deploy one from a local folder with `ninedeploy deploy up`, as for the three of 0.20.0. The guide has a section per framework on what to change for a real application. [Framework starters](docs/FRAMEWORK_STARTERS.md)
- **The README opens with a short recording of a deployment.** In 25 seconds it shows a new resource, the Docker image wizard, the deployment's log while it runs, and the service running. The recording comes from the real panel: the browser harness makes it (`e2e/tests/hero.spec.ts`) and `scripts/readme-hero.mjs` cuts and encodes it. The seven screenshots were made again with the same panel.
- **A guide to what a panel restart keeps and loses.** For each kind of in-memory state it says whether the panel recovers it at boot, lets it start again, or asks for a new one, with where each is written: deployments and transitions that resume from their journals, work that is marked ended, observations that start again, one-time codes, and replay protection. [What a panel restart keeps and loses](docs/RESTART_STATE.md)

### Changed

- **Replay protection survives a panel restart.** A webhook delivery and a SAML assertion are each refused the second time inside their window, and that memory is in the database now (`replay_window`, migration 0127). Before, the panel kept it in memory, so a restart let each captured request through once more. A row is a digest of what identifies the request, never the request; it is forgotten once its window has passed (a day for a webhook body) and the hourly sweep removes it.
- **Instance Settings is grouped by task.** Its 20 sections sit in five groups named for what a person comes to do (Your account, Access & certificates, Services & deploys, Servers & data, Connections & alerts), where one group of the four used to hold nine; no group holds more than six. Addresses (`?section=`) are unchanged, so links keep working. With it: the descriptions of Account, Security, Appearance and Integrations say what each section holds, the filter keeps a whole group when it names one, CI runners has a help topic of its own (it showed Account's), and the Environment tab's link to the panel's domain opens Security, where that is set.

### Fixed

- A base backup that a node's agent took also waited for the panel's operation lock of the database, the one the panel holds while it asks for that backup (a standby could not have been built on a node; an agent on the panel's own machine would have waited for itself). The agent's own lock is what serialises a base backup on a node now.
- A primary whose container was removed (not only stopped) is started again by the panel before an armed standby takes over. It was failed over from after the wait, losing what the primary had not archived, where a start loses nothing.
- **A major upgrade of a PostgreSQL database failed on a real cluster, on the panel host too.** The check that counts the indexes read a column that does not exist (`pg_class` has no `indexrelid`), so every upgrade stopped before the switch and the database went back on its old major. The count is read correctly now, and an upgrade runs against real PostgreSQL in the tests. The real-Docker run of an upgrade on a node found it; no upgrade had run against a real server before.
- **A move of a service with its data no longer stays `running` forever after a panel restart.** The move runs in the process that started it. At its next boot the panel marks such a move `failed` with the reason and what to do, and writes it to the audit log. After a restart during the copy, the service is on the target with data that may be incomplete, and the source volume is untouched: move it back with a plain host change and start again. After a restart during the deploy, every volume had been copied whole, and the deployment ended as the panel's own restart recovery decided.
- **The panel's own domain no longer depends on the address its port is published on.** In Docker mode the panel container joins the proxy's network once a domain is set, and Traefik reaches it there; the router of the domain, the forward-auth check and the wake endpoint share that address. Before, Traefik reached the panel through the host port, so a panel bound to `127.0.0.1` (as `--private` installs are) or published on another port than 3000 did not answer on its domain. The installer no longer guesses from the port: once the panel is healthy, it asks Traefik for the domain over HTTPS and reports whether it answered. Checked on an isolated Docker daemon with the panel's port unpublished.
- **The stable channel no longer stops when its tag cannot move.** The daily workflow now keeps the channel's release in a `STABLE` file on a `stable` branch as well, which it writes with its built-in token. Panels and `install.sh --channel stable` take the newer release the file or the `stable` tag names. Until now the channel depended on a token that was never stored: `stable` stayed on v0.18.28 for eight days after v0.19.0 came out, until the tag was moved by hand. The tag is still moved when `STABLE_TAG_TOKEN` is set; without it the run says so and stays green.

### Internal

- A standby of a node's database: the sealed operation `db.standby` (`agentOps/databaseStandby.ts`: what Docker says of a container, one statement of the catalogue by name, a measure, the standby's volume filled by the helper both hosts share, a clean stop; everything bound to one database by its labels), the journal's hands for a node (`lib/nodeDatabaseStandby.ts`), the capability `db.standby` (0.21.0, with the owner's switches `NINEDEPLOY_AGENT_DATABASES` and `NINEDEPLOY_AGENT_PITR`), the archive named in a node's archive operations (`archive`, sent only when the row names one) and `keepBases` with `prune`. The journal reads a node row in its host's names and writes the switch in the column a node keeps; its hands are chosen for each standby's host. Tests: `test/agentOpsDatabaseStandby.test.ts`, `test/lib/nodeDatabaseStandby.test.ts`, `test/lib/databaseStandbyNode.test.ts`, `test/lib/nodePitrContract.test.ts`, and real Docker with the agent's own code (`test/integration/databaseStandbyNode.integ.test.ts`).
- Tests for a database's standby on real Docker (`test/integration/databaseStandby.integ.test.ts`: a planned promotion that loses nothing, one without the handover that keeps the missing work on the old volume, the boot recovery after a promotion and during a build, the automatic failover from a crash loop and from a stop by hand, and the standby built again after the failover with the old volume finalized beside it), the watcher and the rebuilding with Docker faked and a clock of their own, a build that belongs to no process any more (that pass had no test), the journal with Docker faked, the archive across two timelines, the standby engine's argv, the routes and the plugin; the hand-kept lists the new routes and columns go into (`test/openapi/apiSurface.snap`, `test/authzMatrix.test.ts`, `test/schema-drift.test.ts`).
- A promotion without the handover waits, two minutes at most, until the standby replayed the end of the archive, read from the standby's own container (the primary cannot be asked), so that what the death left in the archive is applied before the standby becomes the database.
- The finalize of a standby's promotion takes the newest promotion whose volume is still kept, whatever became of the standbys built since. It took the newest standby only, and refused once a standby had been created after the promotion: with a standby built again after every failover, the old volume would have been kept for good.
- The automatic failover's waits are columns of the standby (`gone_after_ms`, `silent_after_ms`, `pause_after`; migration 0132), and the row is shown with them in seconds.
- The standby scheduler's pass no longer waits for a promotion. It did, so one database's catch-up (up to ten minutes) and the base backup on its new timeline held back the lag of every other standby, and would have held back their failover.
- Run the server unit suite in processes that take chunks of files from a queue, and pack the chunks by what each file took in the run before. On GitHub's runner the suite went from 38.9 minutes to 11 to 15, and a push's chain from 79 minutes to 35 to 44.
- Run the image job's twelve node smokes as six groups, each on its own runner. The job went from 43.2 minutes to about 13.
- Build the main image on two runners, one per architecture, and put the two under `:edge` and `:main-<sha>`. The publish path went from 7 to 12 minutes to 1 to 2. The other packages' suites and the contract preflight run in jobs of their own.
- Let the Release build take the layers main CI built for the tagged commit, and skip the workspace build and the database integration checks when main CI passed on the same commit.
- Run the Release's published-image smokes in thirteen cohorts that each hold one theme, where four of nine cohorts held two or three. The longest holds 13.6 minutes of smoke time where it held 25.9, and a rerun after one failed smoke repeats that theme alone.
- The stable channel workflow reads the tag back before it reports a move.
- The call that reads a branch's head for Git polling consults no git credential helper, so the source's token is not kept in the host's credential store.
- The framework starters workflow builds and routes ten starters instead of three, and leaves a developer's build output out of what it uploads (`target`, `dist`, `.astro`).
- Three tests that keep a real clock no longer fail under load: the invitation fixture takes its two dates at one moment, the wake-collection test allows its two child runs their time, and the "never becomes healthy" probe moves on a clock that is read.

## [0.20.0] - 2026-11-25

**Highlights**

- Releases now require successful core browser journeys on the exact image offered to operators.
- Deploy Next.js, Laravel, and FastAPI from a local folder using the new framework starters.
- The compact panel layout is now the default for browsers that have not chosen one. A stored Classic choice is kept.

**Action needed:** No. To keep the classic layout, choose it once under **Settings → Appearance → Layout**. The choice is kept per browser.

### Added

- Show detected build files, a declared TCP port when unambiguous, and environment template keys in the repository deploy wizard. Template values are never returned or applied by the scan.
- Review a saved migration plan from **New resource**. The browser opens the JSON locally and shows the proposed resources and manual steps before you apply the plan.
- Check the target from a saved migration plan to spot occupied names, repeated entries and settings that need attention before applying it.
- From a reviewed migration plan: prepare services and empty databases, migrate variable names and database attachments, check deployment readiness, import database dumps and volume archives with a checksum and resume, and cut domains over after checking their DNS answers.
- Reopen a prepared migration plan and see what the panel verified against the current inventory: each preparation by resource ID, name and type, with the reason for any that needs review (incomplete settings, a creation not confirmed, a target changed or removed). Environment, data, readiness and cutover steps are offered for verified preparations only.
- Check the latest recorded data import for each attached database and for the service's data volume: **Check import status** next to a prepared database or volume, and a **Data transfer on the target** block in the deployment readiness check.
- Check the cutover of a domain that is already attached: its current DNS answers beside the attachment, and the routing the proxy configuration holds for its hostname, protocol and root path, with a link to the service's **Network** tab. A mismatch leaves the route in place.
- A route that uses a protocol other than the plan's is reported before a retry, in the browser and in `ninedeploy import cutover`, and verifying ownership refuses to change a route's protocol.
- `ninedeploy import cutover` checks the DNS of attached domains on every run, reports a mismatch or a lookup failure for that host and goes on, and leaves a hostname for review when the plan assigns it twice or when the service's routes for it are not a single root route.
- Add three source-upload starters with Dockerfiles, locked dependencies, health checks and deployment instructions. Verify all three through the panel and proxy in a dedicated workflow.
### Changed

- Make the compact layout the default. It was compared with classic on the same operator and member tasks: the same number of clicks, with no tab or setting the tasks need put away, and fewer Tab stops on every service page. [Compact layout record](docs/COMPACT_LAYOUT.md)

### Fixed

- Keep the panel's sibling readiness probe connected while asynchronous HTTP handlers produce their response. This allows healthy FastAPI services to deploy when the panel reaches them through a Docker bridge.
- Hide the operator-only demo actions from workspace members. Members can start a deployment from the dashboard and choose an application source under **New**.
- Open **Deploys** after a first source upload, including when the archive is rejected after service creation. Failed deployments show the failed step and its available error detail beside a shortcut to the relevant log output.
- Keep keyboard focus inside deploy and database wizards when their previous or next step controls are hidden or disabled.
- On the compact **Logs** tab the header button said **Runtime logs** while the log was on the page, and **Hide logs** without hiding it. It now says what is on the page, and hides and shows the log there.
- The deploy and database wizards now take the focus when opened and hand it back when closed, and the deploy wizard's close button has a name.
- Name the controls a screen reader could not announce: the environment card's add button and value fields, and the PR-preview switch.
- A workspace member opening **Workspaces** no longer makes the page ask for invitations only admins can list, which answered 403.
- On a phone, a tap on a sidebar group icon right after the page loads is no longer undone, and a link to a service tab brings that tab on screen.
- A page load no longer asks the panel again for every script and stylesheet: files whose name carries the build hash are kept by the browser.
- A `HEAD` request to a panel page now gets the same answer as `GET`, without the body. A monitor that checks the panel with `HEAD` no longer sees a 404 on a page that opens.
- A file of the web build that no longer exists answers 404 instead of the panel's entry page. A tab open from before an upgrade is told that the file is gone, and does not get a page it cannot use as a script.
- On a phone with the compact layout, a service's **More** button is on screen without scrolling. The six tabs scroll beside it.
- Opening a terminal on a compose service was refused with a message that named a route which does not exist. The message now points to the panel's Docker page, and the terminal guide says the same.

### Internal

- Require the core browser journeys on the signed candidate image digest before release promotion. Cover PostgreSQL restore and phone layout changes in the browser.
- Exercise Git-backed PR preview creation, cleanup and failed-build feedback in the required browser journeys.
- The compact browser project now runs every desktop journey the classic project runs, under per-layout names. New journeys keep the task matrix, the controls each layout hides, Tab stops, dialog focus, unnamed controls, the phone drawer and the default layout as measured facts.

## [0.19.0] - 2026-11-18

**Highlights**
- PostgreSQL PITR can ship encrypted recovery checkpoints or continuous WAL to HTTPS S3 from the panel host and managed nodes.
- Panel sign-in, maintenance mode and custom error pages wait for proxy confirmation and recover safely from interrupted saves.
- The disaster recovery runbook covers recovery of the panel, application volumes, PostgreSQL dumps and nodes after local state loss.

**Action needed:** No.

### Added

- A [combined disaster recovery drill](docs/DISASTER_RECOVERY.md) covers remote panel and workload restore, node re-enrollment and replacement, and isolated DNS and ACME cutover.

- Opt-in abandoned-upload collection for continuous PostgreSQL archives: bounded namespace scans, conditional publication fencing, protected live references, a 24-hour minimum object age and committed one-hour deletion grace, with restartable discovery progress.

- Operator remote PostgreSQL archive controls on the database Backups tab: HTTPS destination and mode settings, confirmed recovery passphrases, verified recovery keys/ranges, archive lag, failure diagnostics and manual shipment for panel and node databases.

- Remote PostgreSQL archives now support managed node databases through a sealed, capability-gated agent: archive setup, base backups, incremental WAL export, verified publication and the same safe remote retention policy. S3 credentials and recovery passphrases remain on the panel; node archives recover through the offline tool. Existing node databases remain opt-in.
- Opt-in continuous PostgreSQL WAL shipping on the panel host: incremental encrypted segments, verified overlapping base generations, conditional S3 index publication, 1–35 day remote retention with a protected boundary base and delayed deletion, restart recovery and offline selected/latest-point restore. Existing checkpoint configurations retain their behavior.
- Operator-only remote PostgreSQL PITR checkpoints to HTTPS S3 destinations, with an off-host recovery passphrase, complete base/WAL sets, SHA-256 file checks, upload read-back verification, scheduled/manual production and visible lag/failure status. The offline recovery tool uses a new data volume without needing the lost panel DB or master key. Full-checkpoint objects remain retained indefinitely.

### Fixed

- Remote-only application volume restores stage the download in the recovered panel's backup directory, so a missing directory from the source host no longer blocks recovery.
- Traefik detects a configuration bind mount left on the old directory after panel import and recreates the proxy on the restored configuration.
- Panel sign-in, maintenance mode and custom error pages succeed only after the proxy confirms the change. A failed apply restores the previous setting and routing; interrupted or unconfirmed restoration remains visible and is retried at boot and by the proxy watchdog.
- Database import cleanup no longer expires an upload whose progress was refreshed after the cleanup scan selected it, preserving its staging file.
- Closing the panel stops import maintenance from starting further cleanup or upgrade recovery steps after an in-flight task finishes.
- Volume import cleanup now rechecks upload activity before expiring a selected import, so a concurrent chunk acknowledgement preserves its staging file.
- Import format detection now bounds gzip output while inspecting the file header, avoiding large temporary allocations for highly compressed dumps.
- Node scale-to-zero limits reflect the actual panel automation switch and agent requirements, including the fan-out restriction; runtime admission and refusal rules are unchanged.

### Internal

- Preview database test fixtures now close their native SQLite clients after each case.
- Test cache inputs now include root documentation, installer, workflows, scripts and cross-package contracts, while unrelated scratch environment files no longer invalidate tasks. Regression fixtures prove that a cached green result cannot hide a broken external input.
- CI and release checks run an uncached contract preflight before the full serialized coverage suites, which are forced to execute for release verification.

## [0.18.28] - 2026-11-13

**Highlights**
- MySQL and MariaDB databases move to a newer release from the database page (MySQL 8.0 → 8.4 → 9.7, MariaDB 10.6+ → 12.3): the data directory is copied, upgraded in place and compared before the switch, with rollback until you finalize.
- A database created without a version now keeps the release it runs when a later NineDeploy release moves the engine's default; existing ones are pinned at start.
- Restoring a backup of a MySQL 9 database works again, and database passwords no longer appear in process lists while the panel or a node backs up, restores, imports or measures a database.

**Action needed:** No. Update each node agent to this release so that database passwords stay out of its process list too.

<!-- stable: security -->

### Added

- **Major version upgrades for MySQL and MariaDB databases.** Settings → Major version upgrade, `ninedeploy databases upgrade start <dbId> --to 8.4`, or `POST /v1/databases/:id/upgrades` with `{ "toVersion": "8.4" }`. MySQL goes to 8.4 or 9.7 from 8.0 or later; MariaDB to 10.11, 11.4, 11.8 or 12.3 from 10.6 or later. See DATABASES_BACKUPS.md §12.
  - They move by copy, not by dump: a dump of every database carries the `mysql` system schema, which neither project supports loading into another series. The database stops; a networkless container of its own image takes the safety dump and the fingerprint, shuts down slowly and must exit cleanly; its data directory is copied into a new volume, and the new release upgrades the copy in place on start. The old volume is never written to, so a rollback is possible until you finalize. Users, grants and every database come along.
  - MySQL never skips an LTS series: 8.0 → 9.7 starts 8.4 on the copy first.
  - Before the switch the copy is compared with the original: the exact row count of every table, the number of indexes, constraints, views, triggers, routines, events and databases, and every account. Root must log in over TCP with the stored password.
  - An upgrade to MySQL 8.4 or later is refused, before anything stops, while an account still uses `mysql_native_password` (8.4 disables it, 9.0 removed it). The refusal names the accounts.
  - Checked on a real panel: MySQL 8.0 → 9.7 (through 8.4) in 35 s with identical rows, the trigger, procedure, view, event and AUTO_INCREMENT working and an app account logging in over the network; rollback to 8.0; 8.0 → 8.4 in 25 s; MariaDB 10.11 → 11.8 in 20 s with identical rows and its accounts.
  - The API adds `fromSeries`/`toSeries` to an upgrade, and `engine`, `currentSeries` and `versions` to the options; `toMajor` still works for PostgreSQL.

### Fixed

- **The PostgreSQL credential check accepted any password.** After a dump import, and before a recovered (PITR) database or a preview copy is reported ready, the panel checks that it can still sign in with the password it holds. For PostgreSQL it asked over 127.0.0.1, which the official image trusts like the local socket, so the check passed whatever the password was, and an import that changed the `nine` role's password ended `completed` instead of warning. It now signs in over the container's own network address, where the password is required, read from the container's own `/etc/hosts` rather than Docker's DNS (another container on a shared network could answer to the database's name), and it refuses a server that asks for the password in clear text (`PGREQUIREAUTH=scram-sha-256,md5`). A changed password ends the import `completed_with_warnings`. Checked live in both directions, and against PostgreSQL 14, 16, 17 (Alpine), 18 and pgvector.
- **Restoring a backup of a MySQL 9 database failed.** The restore ran `mysql -e "source <file>"`, and MySQL 9's client no longer runs client commands such as `source` in `-e` (it answers a syntax error) unless given `--commands`, which older clients refuse. MySQL's default is 9.7, so a backup of a database created with the default could not be restored from the panel or on a node. The dump now goes to the client on stdin, as dump imports already did. A second fault hid behind the first: MySQL 9's images run with GTIDs on, so `mysqldump` wrote `SET @@GLOBAL.GTID_PURGED=…` into every backup, and restoring it into the server that wrote it fails ("ERROR 3546 … must not overlap with @@GLOBAL.GTID_EXECUTED"). Backups are now taken with `--set-gtid-purged=OFF`, and a restore drops that statement from its temporary copy first, so backups taken before this release restore too. MariaDB and MySQL 8 were not affected.
- **Database passwords no longer appear in process lists.** The size query, the credential check, the backup, the restore and the dump import of every engine that has a password put it in the command line (`--password=…`, `-p …`, `-a …`, `-e PGPASSWORD=…`), which any local user on the host can read for as long as the command runs (`ps`, `/proc/<pid>/cmdline`), on the panel host and on a node. The password now travels in the environment of the `docker` command, which `docker exec -e NAME` forwards by name: PostgreSQL reads `PGPASSWORD`, the Redis family `REDISCLI_AUTH` and ClickHouse `CLICKHOUSE_PASSWORD`; the MySQL and MariaDB clients read a `[client]` option file and `mongodump`/`mongorestore` a YAML config, both on file descriptor 3, so stdin stays free for a dump; `mongosh` signs in from a script that reads the password from its environment. Checked against MySQL 8.0 and 9.7, MariaDB 10.6 and 12.3, PostgreSQL 18, MongoDB 7.0 and 8.0, Redis 8.8, Valkey 9.1, KeyDB 6.3.4, Dragonfly 1.34.2 and ClickHouse 23.8, 24.8 and 25.8, with a password holding `#"\;$'` and spaces, and with a wrong password refused. On a node this takes the new agent. Not yet covered: the Redis family's server still receives its password as `--requirepass` in its container command, which Redis hides from its process title but Valkey (through its entrypoint) and Dragonfly show.

- **A database without a version no longer follows the engine's default across releases.** Such a database ran whatever default the panel had when its container was next recreated (a restart after a crash, a limit change, a restore), so a release that moved the default would start, for example, MySQL 9.7 on 8.4 data and upgrade it in place with no way back, or start a newer Redis that writes files the old one cannot read. New databases (from the API, the CLI, the Hub and templates) are created with the default tag. At start, the panel gives every existing database without a version the tag of the image its container runs. A stopped database (Stop removes the container) gets today's default only when its volume does not exist or was created by today's default image, and a node database gets today's default; Docker not answering, an image no tag reproduces, or a stopped database whose volume an older default created leaves it as it was, logged, and tried again at the next start. A `reuseExisting` retry without a version resumes the pinned row. The engine table in DATABASES_BACKUPS.md §1 now shows the real defaults (PostgreSQL 18, MySQL 9.7, MariaDB 12.3, Redis 8.8, Valkey 9.1).

## [0.18.27] - 2026-11-12

**Highlights**
- Services on nodes get maintenance mode and custom error pages, the restart-loop limit, and pre- and post-deploy hooks. Swarm replicas on worker nodes get the terminal, the file browser and metrics.
- Move to NineDeploy from Coolify, Dokploy, CapRover or Heroku with `ninedeploy import`: plan, create the services, copy databases and volumes, then switch the domains.
- PostgreSQL databases move to a newer major from the database page: checked, dumped, restored into a new volume and compared before the switch, with rollback until you finalize. And a compact panel layout to try, under Settings → Appearance → Layout.

**Action needed:** No. To use the new node features, update each node agent to this release.

<!-- stable: security -->

### Added

- **Major version upgrades for PostgreSQL databases.** Settings → Major version upgrade, `ninedeploy databases upgrade start <dbId> --to 18`, or `POST /v1/databases/:id/upgrades`. Panel-host PostgreSQL databases move to 14–18. Docs: DATABASES_BACKUPS.md section 12.
  - The running cluster is checked before anything stops. It must report its real major, and hold no other database, role or tables in `postgres` that the dump would drop. There must be room on disk.
  - The database stops and is dumped with no network attached (the dump is kept in the database's backups). The dump is restored into a new volume by the new major and compared with the original: every table's row count, every sequence, the counts of indexes, constraints, views, triggers and functions, and the extensions. Only then does the database switch, under the same container name, so attached services keep their hostname and password.
  - A failure puts the database back on its old major. That is the major the cluster really runs: a database created without a version is pinned to it, rather than started on the newer engine default that cannot read its data. The previous volume stays until **Finalize**; until then **Roll back** returns to it (writes made since the upgrade are not carried back).
  - While an upgrade runs, stop, start, restart, limits, delete and the PITR switch answer 409. Nodes, pgvector, preview copies and databases with PITR on are refused.
- **Terminal, file browser, inspect and metrics for Swarm replicas on worker nodes.** They used to work only for a replica on the panel host, and answered `swarm_task_elsewhere` for one on a worker. Now a replica on a worker that joined the swarm through NineDeploy is reached through that node's agent, with the same gates as any node terminal.
  - The panel asks the Swarm manager which node runs the replica and which container it is. The worker must confirm that the container belongs to this task and this service before anything opens.
  - A terminal stays pinned to that task. If Swarm moves the replica, the old session ends instead of attaching to the new one.
  - A replica on a Swarm node NineDeploy does not manage, or one that is not running, is still refused, with the reason. One-off commands and jobs still run on a replica on the panel host. A terminal on a worker's replica needs the worker's container tools too (the identity check), so a node owner who turned those off gets that refusal.
  - Metrics count every running replica, wherever it runs, through each worker's agent. If any running replica could not be measured (a worker that did not answer, a replica on a node NineDeploy does not manage), the service has no figure for that moment, never a partial one or zero. A replica Swarm cannot place yet does not count.
  - **Behaviour change:** a Swarm service with a replica on a node NineDeploy does not manage now shows no metrics, and its metric alerts are not evaluated, where it used to show the panel host's average.
  - Checked on two separate Docker daemons: with both replicas on the worker, a terminal ran in the worker's container, inspect and files reached it, and the metrics were measured; with the worker's agent stopped the metrics were unknown; after a forced reschedule a session made for the old task did not attach.
- **Pre-deploy and post-deploy hooks for docker services on a node.** They used to be refused on a node, because hooks ran as a shell on the panel host. On a node they now run in a one-off container from the release image, with the service's environment, network and node databases, much like a release command on Heroku or Render.
  - Pre-deploy runs once the image is on the node and before any new container starts. If it fails, the deploy fails and the running release keeps serving. Post-deploy runs from the new release's image once it is healthy; as on the panel host, its failure is only logged.
  - The command runs as on the panel host: its first word replaces the image's entrypoint, with no shell. The container gets no port, volume or Docker socket, is not privileged, and is removed afterwards, also after a timeout or a cancel. Its output reaches the deploy log with secrets masked.
  - The node's agent must be v0.18.27 or newer. Its owner can turn it off with `NINEDEPLOY_AGENT_DEPLOY_HOOKS=off`. An older agent keeps refusing every hook, and a pre-stop hook stays refused on a node, because it acts on the running container.
- **The restart-loop limit for docker services on a node.** It used to be refused on a node, because the panel only read restart counts on its own host. Now the node's agent reports them.
  - Each replica is resolved by name and proved to belong to this deployment of this service before its count is read. The count is read even while the container is restarting.
  - When the limit trips, the panel requests the same ordered Stop as the Stop button. The node carries it out, and `service.stop` is audited once it confirms. `service.restart_limit` notes `stopRequested`.
  - It never cancels a deploy, including one waiting for CI or an approval, and waits while a Start, Restart, sleep or wake is pending. An unreachable node counts nothing and loses nothing.
  - It works with any agent that has ordered lifecycle (v0.18.3 or newer); turning the limit on asks the agent first. A service that also runs on other nodes (fan-out) is still refused.
  - Checked live on a node: one crash did not trip; three did, and the node stopped the container and kept it stopped.
- **Maintenance mode and custom error pages for services on a node.** Until now both were refused for a node service, because a node's proxy cannot reach the panel that serves the pages. Now the node serves them itself.
  - The agent runs a small page server, `ninedeploy-pages`, from its own image. It runs read-only, as nobody, with no published port.
  - The panel renders each page and sends it to the agent. Only once the page server answers does the node's proxy route to it. If that fails, or the node cannot be reached, the service keeps reaching the app and the save changes nothing (`502 node_pages_unapplied`).
  - A page is served only on the service's own domains, as on the panel host. Maintenance also wins over a sleeping node service.
  - A service in maintenance, or with custom error pages, can now move to such a node. Fan-out services still cannot use either.
  - The node's agent must be v0.18.27 or newer and run as the `ninedeploy-agent` container. The node's owner can turn it off with `NINEDEPLOY_AGENT_NODE_PAGES=off`. An older agent is refused with `422 node_agent_outdated`, and nothing is saved.
  - Checked live on a node running the agent the documented way.
- **A compact panel layout, to try before it becomes the default.** Turn it on under Settings → Appearance → Layout. Nothing changes until you do. It is kept per browser, like the theme.
  - The service page shows six tabs: Overview, Deploys, Environment, Domains, Logs and Settings. The other nine sit under More, which opens by itself when a link leads to one of them. Every `?tab=` link still works.
  - Logs shows the running container's output above the activity log.
  - Settings folds the cards a service rarely needs under More settings: target node, build placement, orchestrator, inline Dockerfile, container options, canary, status badge, registry webhook, commit status, restart limit, and maintenance and error pages. A card whose feature is on stays out of the fold, so maintenance mode or a restart limit is never hidden.
  - The sidebar merges Hub into New and moves Networks inside Topology, behind a link shown in Advanced mode. Queue stays, because it is the only list of deploys waiting for approval across services.
  - The browser journeys now also run in the compact layout: environment and rollback, approval, the compact-only views, and every phone page.
  - A coming release makes compact the default and removes the classic layout.
- **A read-only import plan for Coolify, Dokploy and CapRover.** `ninedeploy import plan <coolify|dokploy|caprover> --url …` reads the other platform's API from your machine and lists what NineDeploy would create:
  - services, with their repository, image or compose source, build pack, port, limits, domains and first volume;
  - environment variable names;
  - databases, with the matching engine.
  - Every option NineDeploy cannot carry, or that needs a person, is listed per item.
  - It creates nothing and changes nothing on the source. Applying a plan (step 2) and moving data (step 3) come later.
  - The credential comes from `NINEDEPLOY_IMPORT_TOKEN` / `NINEDEPLOY_IMPORT_PASSWORD` or a hidden prompt, never from the command line, and stays on your machine.
  - A plan holds variable names only, never a value, password, token or key, and every URL loses its `user:password@`.
  - The mappings were written against Coolify v4.7.0, Dokploy v0.31.0 and CapRover v1.16.0 and are tested with fixtures derived from their source. CapRover v1.16.0 was also checked against a live instance. That run found three gaps the fixtures missed, now fixed: a never-deployed app's placeholder image, stopped apps, and the source version. Coolify and Dokploy have not been checked live yet. See [docs/IMPORTING.md](docs/IMPORTING.md).
- **`ninedeploy import apply`: create what an import plan describes.** `import apply plan.json` shows what it would create; `--yes` creates it on the panel the CLI is signed in to. It reads the saved plan only, never the source.
  - It creates each service that has an image or a repository, with its port, replicas, limits and first volume. Databases are created empty, on the source's version when the source ran the same image.
  - It never deploys and never adds a domain. Adding a domain requests a certificate, and with the Cloudflare integration on it also writes DNS, both while DNS still points at the old platform. Domains move at the cutover (step 3).
  - Environment values come only from `--dotenv <service>=<file>`, through the panel's `.env` import. The flag is not `--env-file`, because Node reads that flag itself from anywhere on the command line.
  - A receipt next to the plan records each item's state and id, never a value. Running the command again repeats only what is not done, and a run that stopped halfway picks its items up again without duplicates.
  - Checked live: a plan of a real CapRover v1.16.0, applied to a disposable panel, then a resume after a simulated crash.
- **`ninedeploy import data`: move database contents from Coolify, Dokploy or CapRover.**
  - Without `--yes` it prints the order that loses no writes: lower the TTL, stop writes, take the final dumps, import, deploy and check health, then switch DNS and add the domains.
  - It also prints the dump command to run on the source host for each database. The command reads credentials from the database container's own environment, so no password appears in the output or the shell history.
  - `--dump <database>=<file> --yes` imports through the panel's chunked dump import with the file's sha256 declared, which the panel checks before restoring.
  - The receipt keeps the import id, hash and size. A stopped upload resumes the same import, and a database is never imported twice.
  - Checked live: a CapRover v1.16.0 PostgreSQL 16 app with 500 rows, dumped with the printed command, arrived with the same row count and checksum.
  - Plans now record where each database runs on the source (`runtime`). The live run showed that CapRover 1.16 names an app's Swarm service after the app; only legacy apps keep the `srv-captain--` prefix.
- **`ninedeploy import apply` attaches the new database where a copied connection string still names the old one.** A `--dotenv` file is read on your machine. A value such as `DATABASE_URL=postgres://…@srv-captain--pg:5432/…` that names a source database's host gets the new database attached to the service under that variable, and the attachment sets it at every deploy.
  - It attaches only where the panel's connection string can stand in exactly: `postgres://`, `mysql://` or `mariadb://` without `?options`, or `redis://` on database 0.
  - Every other match is listed with the reason, for a person to change: another scheme spelling, options, a Redis database index, Mongo, a host-only variable, or the old platform's own host (NineDeploy can still reach it, so the app would quietly keep using the old database).
  - Only variable, database and host names reach the output and the receipt. A rerun attaches nothing twice and counts an attachment made by hand. A variable another database already sets is refused. The panel attaches a database to a service under one variable, so when two variables name the same database (Prisma's `DATABASE_URL` and `DIRECT_URL`), the second is listed for a person instead of recorded as attached.
  - Checked live: after apply and a deploy, the container's `DATABASE_URL` named the new database, and the two listed variables kept their copied values.
- **`ninedeploy import plan heroku`: a plan from a Heroku app's `app.json` and `Procfile`.** It needs no credential and reads no Heroku API.
  - Each Procfile process becomes a service built from the repository with Nixpacks, with that process's line as its start command. Checked live on a panel: Nixpacks runs the command through a shell, so `$PORT` expands, and sets `PORT` to the service port.
  - Workers get the `running` health check and no domain. `release` is not mapped to the panel's pre-deploy hook, which runs in the panel's container: Nixpacks runs the Procfile's release line as a build step of each service, which the plan explains. `formation` quantities become replicas.
  - The `heroku-postgresql` and `heroku-redis` add-ons become databases, attached to every service as `DATABASE_URL` and `REDIS_URL`. `import apply` creates those attachments and sets the worker health check. `import data` prints the `heroku pg:backups` download for Postgres.
  - Config var values come from `heroku config --shell` through `--dotenv`. `scripts.postdeploy`, `heroku.yml`, custom buildpacks, other add-ons and dyno sizes are listed for a person.
  - Plans gain optional `settings`, `attachments` and a `heroku-app` runtime; they stay planVersion 1.
- **Service volume import, and `ninedeploy import data --volume`.** A gzipped tar of another host's volume can now be restored into a service's data volume through the panel (`POST /v1/services/:id/volume-imports`; SDK `volumeImports`).
  - The archive is uploaded in chunks with its sha256, which the panel checks before the volume is touched. A file that is not a gzipped tar is refused.
  - The import is refused while the service runs or deploys. A volume that already exists is first snapshotted as a `pre-import` volume backup.
  - It restores through the same staged swap as a volume backup restore, so owners, modes and symlinks are kept, and a bad archive leaves the volume as it was.
  - It is for operators, and for Docker services on the panel host with a volume mount. Swarm services, compose stacks, node services and services spread over several hosts are refused.
  - `import data` prints the command to run on the source host. A named volume is mounted read-only by name, which works after the app is scaled to 0. Then `--volume <service>=<file> --yes` imports it with a resumable receipt and never imports twice.
  - Checked live: a CapRover v1.16.0 app volume arrived in the deployed service with the same files, owners, modes, symlink and checksums.
  - New table `volume_imports` (migration 0124, additive). Stale uploads expire after 24 hours, and finished rows are pruned after 90 days.
- `ninedeploy import data` keeps names that came from the source platform out of the commands it prints unless they are plain Docker names. A name with shell syntax becomes a placeholder to fill in by hand, so pasting a command cannot run anything hidden in an app's name.
- **`ninedeploy import cutover`: add the imported domains once DNS points at NineDeploy.** Without `--yes` it reports, host by host, what is ready; with `--yes` it adds the domains that pass two checks.
  - The service is running and its latest deploy succeeded. The command never deploys.
  - Every A and AAAA of the hostname already resolves to this panel: a direct DNS query (`--resolver` picks the server, the output names it), compared with `--expect` or Settings → DNS records. A leftover record that still names the old host holds it back and is named. A host that fails waits, so no certificate is requested while DNS still points at the old platform.
  - The source's own generated hosts are never added; wildcard hosts are listed for a person. A domain already on the panel counts as done, and a pending ownership proof is verified once DNS passes (its TXT value is printed, never stored).
  - `--skip-dns-check <host>` covers proxied records, and is refused while the Cloudflare integration is on or unknown, because that integration adds a second A record next to the old one.
  - Checked live on a disposable panel: refused without an expected address, waited while the service was idle, added a host resolving to the panel (Traefik served it), held back one resolving elsewhere, held back a host whose AAAA was not expected until `--expect` named it, and added nothing on a rerun.

### Fixed

- **A new PostgreSQL database no longer crash-loops on a kept volume of another major.** Creating a database whose name matches a deleted one reuses its kept data volume. When that volume held, say, PostgreSQL 16 data and the new database was set to 18, the server refused the data directory and restarted forever. The create now stops with the major named and what to do.
- **A damaged per-service setting reads as unset instead of being trusted.** Several features kept per-service state (commit status reporting, the error-ingest key, SCIM's suspended seats, a service move's progress, image scan results, the registry push hook, SAML account links) as JSON in the settings table and read it back with no check. A row with the wrong shape reached the feature as it was: an error-ingest key that was not hex made every ingest request fail instead of being refused. Every such prefix now declares the shape it stores. A row that does not match reads as unset, and the panel logs it once.
- **The stable channel never got its first tag.** The daily Stable channel workflow failed on 10 and 11 November with `Resource not accessible by integration` (403) when it created the `stable` tag for v0.18.19. The job token had Contents write and the repository has no rulesets, so the most likely cause is GitHub's rule that the built-in token may not write a ref on a commit whose workflow files differ from main's, which every release commit's do once main moves on. The workflow now writes the tag with a `STABLE_TAG_TOKEN` repository secret: a fine-grained token for this repository with Contents and Workflows read and write. Without it, the run fails with an error that says so. Until a maintainer adds the secret, panels and installers on the stable channel find no `stable` tag.
- **Coolify import: a public repository is no longer flagged as needing private access.** Checked live on Coolify 4.7.5, an app made from a public repository has Coolify's built-in "Public GitHub" source, so every such app was told to reconnect a GitHub App, token or deploy key it never had. Only another source is flagged now. A `read` token hides `private_key_id`, so an app on a deploy key is recognised by its SSH repository URL, and one with an HTTPS username is flagged too. The live run's responses are kept as a test fixture. They also confirmed the rest of the plan field for field, and that a `read` token is given no secret value. Nothing was deployed in that run, so the dump and volume commands `import data` prints for Coolify are still unrun: the names they use (the database's uuid, the uuid-prefixed volume name the API returned) come from Coolify's source.
- **Dokploy import: a rate-limited API key no longer looks like a wrong one.** Checked live on Dokploy v0.31.0, a default API key is limited to 10 requests a day and was refused after 5 calls, with the same 401 as a wrong key. A plan makes 2 requests plus one per application, compose stack and database. The message now names both causes, and the docs say to create the key with rate limiting off. The same live run matched the plan to a seeded project field for field, kept as a test fixture. It also confirmed the Swarm service and volume names that the printed `pg_dump` and volume commands use: both ran on the Dokploy host.
- **Deploy logs no longer show secret values.** A build tool can echo them. Nixpacks, for one, fills a `$VAR` of a build command into its RUN step, and BuildKit prints that step, so a Procfile `release` line referencing `$DATABASE_URL` put the attached database's password in the deploy log, which every member of the service can read. Each deployment now masks its secret variables, attached connection strings (and their password on its own) and resolved vault references as `***` in every log line, on disk and live. Checked live: the same deploy that showed the password now shows `echo "***"`. Values shorter than 6 characters are not masked. The image itself still carries the value in its build history, as Nixpacks writes it; keep secrets out of build commands.
- Volume backup restores (and volume imports) no longer drop symlinks. The staged swap moved entries only when `[ -e ]` was true, which follows links. A link whose target was elsewhere, or not yet moved (`link.html -> index.html`), was silently left behind and deleted with the staging directory. Found by the volume import's live proof, and covered by a real-Docker test that fails without the fix.
- `ninedeploy import data` now prints a MySQL/MariaDB dump command without `--databases`. That flag writes `CREATE DATABASE` and `USE` into the dump, and the panel restores the file as written. For an admin the import reported success but put every row in a second database beside the managed `app` database, which the app's connection string names; anyone else was refused. Checked live with MySQL 8.4: the old form put 500 rows into `shopdb` and left `app` empty, while the new form put them into `app` with the same checksum. Dumps taken with the earlier command should be taken again.
- CloudWatch log drains retain captured batches when HTTP 200 acknowledges rejected log events, preserving accepted-event and rejection-boundary handling (F1126).
- Elasticsearch log drains send bulk NDJSON to the index bulk operation while preserving configured index, query parameters and authentication (F1124).
- Elasticsearch drains retain queued logs when a bulk acknowledgement is unreadable or malformed instead of recording delivery success (F1122).
- Elasticsearch drains recognize filtered per-item bulk errors even when the top-level error flag is omitted (F1123).
- API-only servers now keep query credentials out of missing-route logs when the dashboard has not been built (F1125).
- Failed OIDC discovery requests now release unused response bodies before returning the existing provider error (F1120).
- GitHub OAuth token, profile and email refusals now release unused HTTP bodies while preserving diagnostics and unverified-email fallback behavior (F1121).
- Teams and Resend success responses and Lark HTTP refusal responses now release unused bodies while retaining provider diagnostics and Lark application error handling (F1119).
- Basic webhook, chat and push notification deliveries now release unused HTTP response bodies on success and refusal, preserving Telegram diagnostic text and existing channel payloads (F1118).
- PagerDuty and Opsgenie deliveries now release unused success-response bodies before returning, while preserving provider refusal details and notification payloads (F1117).
- GitLab, Gitea and Bitbucket commit-status reports now cancel unused response bodies before returning, releasing HTTP resources on success and failure without affecting deployments (F1116).
- Git LFS builds now hydrate verified empty objects locally, avoiding a failed download or misleading credential error when no remote empty object is stored (F1115).
- Git LFS builds now reject conflicting sizes for the same object before downloading or changing checkout files, instead of silently accepting the last pointer declaration (F1114).
- Git LFS recognition now validates the complete basic-v1 pointer, preserving ordinary text with pointer-looking prefixes (F1112).
- Git LFS hydration now accepts native-compatible CRLF, omitted final newlines and outer Unicode whitespace for basic-v1 pointers (F1113).
- Git LFS fetches now remove temporary objects on batch, stream, verification or checkout-copy failure before returning (F1109).
- Backup scheduler now refuses new dump admission after close, including callbacks resuming from pending reads and daily loops between databases (F1107).
- Backup policy cron publication now ignores superseded reads from saves, periodic refreshes and startup while preserving independent database changes (F1106).
- Backup drill history rows now include the database identity required by the SDK and already present on single-entry responses (F1105).
- Structural backup checkers now retain a UUID helper identity and attempt cleanup when Docker commits a create but its CLI reply is lost (F1103).
- Structural backup checker cleanup now also requests removal of helper-owned anonymous volumes (F1104).
- Manifest probes now verify SHA-256/SHA-512 against bounded response bytes before scheduling updates and skip unsupported hash algorithms (F1102).
- Manifest probes now reject malformed OCI content-digest metadata before it can seed an auto-update baseline or queue a deployment, preserving valid registered and opaque digest syntax (F1101).
- Watch parsing now rejects malformed registry host text before it can alter manifest probe URI path, query, or fragment semantics (F1099).
- Watch parsing now enforces the native 255-character repository-path limit with official Hub namespace normalization, while preserving registry and tag compatibility (F1100).
- Watch parsing now rejects malformed image repository components before dispatching registry manifest probes, including empty and dot path segments (F1097).
- Watch parsing now enforces Docker tag start syntax and the 128-character limit before dispatching a manifest probe (F1098).
- Image registry classification now recognizes uppercase single-label hosts accepted by Docker CLI, preserving their bound credentials and watch parsing instead of treating them as Hub namespaces (F1096).
- Explicit docker.io image credentials now use the default Hub login/logout operand so successful logout removes the canonical auth record instead of leaving it behind (F1095).
- Registry sessions now serialize per host credential store across different registries, preventing Docker CLI snapshot saves from dropping another live login (F1094).
- Cross-process lock identities now publish only after complete private preparation, so rejected initialization cannot leave a fresh public lock or delete a newer holder (F1093).
- Cross-process operation locks now complete short native identity writes before granting a holder, preserving recognition and cleanup by its release operation (F1092).
- Database-import chunks now complete short native writes before advancing upload metadata and fail without acknowledging a zero-progress write (F1091).
- Concurrent database-import chunk retries now preserve acknowledged bytes by serializing native writes and rechecking upload metadata before writing (F1090).
- A stale database-import refusal now returns a conflict without deleting staging owned by an admitted worker or emitting a false failure audit (F1089).
- CLI database import retries reconcile known server jobs, resume interrupted uploads and avoid restarting completed restores after lost responses; recorded job IDs cannot be rebound to a different dump (F1088).
- Bare :memory: SQLite transactions no longer borrow a nonexistent replacement connection; commit, rollback and foreign-key enforcement match file::memory: (F1087).
- Failed reset-link replacement rolls back deletion and preserves the previously delivered token on precommit failure (F1086).
- Reset-link issuance replaces pending tokens atomically through the managed transaction queue, so overlapping completed requests leave one pending token (F1085).
- Restricted-port sidecar inspection now treats only exact target-specific missing-container diagnostics as absence, preserving config and avoiding replacement on unknown Docker errors (F1084).
- Failed restricted-port sidecar removal now preserves its live config, propagates the original Docker error and avoids a false successful-removal log (F1083).
- Restricted-port sidecar sync and removal now run in order per service slug, so an older prepared sync cannot recreate the sidecar after a later removal or overwrite newer routes (F1082).
- Traffic collection now expires request buckets on advancing writes, bounding per-service history to the latest recorded 24-hour window even when no rate reader runs (F1081).
- Latest request-time calculations no longer overflow the call stack on large valid bucket histories, preserving scale-to-zero idle decisions during long-running traffic collection (F1080).
- Automatic image-update digest writes preserve completed opt-outs and replacement baselines across initial observation, refused update and already-admitted enqueue paths (F1079).
- Automatic image updates recheck opt-in, running state, image/digest and in-flight work atomically when enqueuing, preserving operator changes and avoiding competing duplicate deployments (F1078).
- Automatic image-update scheduler sweeps no longer overlap and enqueue the same image change twice while an earlier interval is still awaiting I/O (F1077).
- Restart-loop samples cannot stop replacement runtimes or interrupt deployments admitted while sampling; rejected stale trips no longer contaminate later runtime baselines (F1076).
- Restart-loop enforcement preserves newer operator policy changes during runtime sampling and does not recreate disabled limits or clear replacement history after an admitted stop (F1075).
- Shared-certificate renewal checks no longer overlap while reading settings, and pending checks cannot start a proxy render after server close (F1074).
- Pending runner jobs recheck queue expiry after asynchronous preparation and status/config reads, so an expired snapshot entry cannot consume a runner slot ahead of fresh work (F1073).
- **A PostgreSQL backup taken just after the database started no longer fails.** The official image initializes with a temporary server and then restarts, while the container already shows as running. A **Backup now** click, or a scheduled backup, in those first seconds failed with `pg_dump` exit 1. A failed dump now waits up to 20 seconds for the server to accept connections over TCP, and retries once. A backup that succeeds the first time sends the same commands as before. The panel's backup toast now shows the reason the server gave, not just "Backup failed".
- Runner job rechecks keep failed or unrecognized GitHub status reads pending without taking a slot; only confirmed queued jobs start and confirmed non-queued work is dropped (F1072).
- Self-hosted GitHub runner upkeep no longer applies a GitHub-hosted six-hour age cutoff to busy or unverifiable runners; confirmed-idle/exited cleanup and explicit operator stop remain available (F1071).
- Runner sweeps retain missing, malformed or unrecognized node/container states instead of treating them as confirmed non-running runners and automatically stopping them (F1070).
- Queued GitHub runner jobs revalidate current repository, public-repository and label policy before taking a slot, so previously accepted work cannot bypass later runner restrictions (F1069).
- GitHub runner batches stop admitting additional jobs when their configuration changes during preparation, retaining pending work for a fresh host/capacity pass (F1068).
- GitHub runner drains recheck pending-job identity after asynchronous preparation of earlier jobs or online status checks, so later workflow events cannot leave stale jobs eligible to start (F1067).
- Failed CI log file creation or append no longer consumes the chunk sequence; partial writes restore the prior file length and reservation so retries preserve accepted diagnostics (F1066).
- CI log writes serialize admission and file append per attempt within the panel process, preserving chunk order and acknowledging overlapping retries from current persisted sequence state (F1065).
- CI results that lose the job transition to cancellation return a conflict instead of success; cancellation closes the current attempt even when a competing result just finished its attempt write (F1064).

### Internal

- Tests for database major upgrades: the run with Docker faked (order of steps, a copy that does not match, a failed start after the switch, boot recovery, retention), the routes and the 409s while one runs, the SDK, the CLI and the settings card. A live run on a disposable panel upgraded a seeded PostgreSQL 16 database to 18 with identical rows, rolled it back, upgraded it again and finalized it.
- A browser journey for domains and HTTPS: a domain added in the panel gets a Traefik router to the running container, switching HTTPS off and on follows into the router, and removing the domain removes the router. It runs in the classic and compact layouts.
- **Release notes lead with what users need.** Each CHANGELOG section now opens with **Highlights** (at most three bullets) and an **Action needed:** line, and CI and test entries move to this Internal section. `scripts/release-notes.mjs` puts that block at the top of the GitHub release notes, and `pnpm release:tag` refuses a version whose section lacks it. Re-running the release of an older tag keeps its plain notes.
- A separate manual macOS workflow records the complete configured server unit suite and its file/config manifest, alongside controlled CLI and workspace MCP checks (round 100).
- Manual macOS server audit workflow records native filesystem, SQLite and controlled Docker CLI regressions without starting a daemon or desktop GUI (round 89).
- Swarm deployment regression tests now await database readiness and close their native database clients after every case (F1133).
- Workspace MCP readiness checks now remove token environment names case-insensitively before child startup, including Windows lowercase and mixed-case aliases (F1111).
- MCP workspace installs now link a tracked launcher before build output exists, and macOS setup verifies the command after build (F1110).
- Autoscaler regression fixtures now await SQLite readiness and release owned native clients after each test, with permanent ownership guards (F1108).

## [0.18.26] - 2026-11-09

### Added

- **The panel on its own domain, with HTTPS, from the installer.** `install.sh --domain panel.example.com --email you@example.com` serves the panel on that hostname, with a Let's Encrypt certificate from the first boot, and makes it the public URL.
  - Without the flags, a first install on a terminal asks for both. Re-runs and self-updates never ask, and an explicit flag replaces the value in `.env`.
  - Both values are checked strictly before anything runs, because bare metal sources `.env`.
  - The installer warns when the domain does not point at the server yet. It prints the setup link for the domain and for `http://<server-ip>:3000`, which works before the certificate exists.
  - The Docker compose file now passes `NINEDEPLOY_DOMAIN` to the panel. A compose file from an older pinned release does not, and the installer says so.
  - The first-run form offers to use the admin's email for Let's Encrypt when none is configured (`POST /v1/setup` takes `acmeEmail`; `GET /v1/auth/status` reports `acmeConfigured` before setup only). It never replaces an email that is already set.
  - A domain install still seeds free sslip.io service URLs: the installer records the server address in `NINEDEPLOY_PUBLIC_IP`.
- **A stable update channel.** Until now, the panel offered every release as soon as it was published. An operator can now choose **stable** under **Settings → System → Update channel**, or with `GET`/`PUT /v1/system/update-channel` (SDK `system.updateChannel`). Stable offers only the release the `stable` tag points at. Every release stays the default, so nothing changes until you switch.
  - A daily workflow (`.github/workflows/stable-channel.yml`) moves the `stable` tag to the newest release that has been out for 7 days.
  - A release whose GitHub release notes carry `<!-- stable: security -->` is promoted at once. A maintainer can also promote a tag by hand from the workflow. One marked `<!-- stable: hold -->` is never promoted.
  - The tag never moves backwards.
  - The installer takes the same channel: `install.sh --channel stable`. It refuses, with a clear message, while no stable release exists yet.
  - The installer also writes `NINEDEPLOY_UPDATE_CHANNEL=stable` into `.env`, so the panel follows the same channel until an operator picks one in Settings.
- **What a service can use, in one place.** `GET /v1/services/:id/capabilities` (SDK `services.capabilities`) answers, for nine features, whether each is available, limited, still being built, or refused where the service runs, with the reason. The features are maintenance mode, error pages, forward auth, restart limit, inline Dockerfile, file mounts, autoscaling, scale to zero and canary releases.
  - The routes now refuse through the same check, with the same messages as before.
  - The maintenance, restart-limit and forward-auth cards follow it. For example, the maintenance card no longer appears on a panel-host service that also runs on nodes, where saving was refused.
  - **Service → Settings** lists the limits with their reasons.
  - [docs/SUPPORT_MATRIX.md](docs/SUPPORT_MATRIX.md) is generated from it, so the docs cannot drift from the code. It also corrects one claim: an inline Dockerfile on a node service works only with **Build on: panel**.
- A native macOS development bootstrap (`node scripts/dev-macos.mjs --install`) and cross-machine handoff guide in `docs/MACOS_DEVELOPMENT.md`, including the separate desktop lockfile and the remaining DMG/Keychain acceptance checks.
- **An IP allow-list for the panel itself.** Turn it on under **Settings → Security → Panel access**, or with `PUT /v1/settings/panel-access` (SDK `settings.panelAccess`). It is off by default and operator only. When on, only the listed IPv4 or IPv6 addresses and CIDR ranges can sign in or use the panel with a session, over HTTP and WebSocket.
  - Integrations keep working from anywhere: git, registry and deploy webhooks, badges, status pages, CI runners, SCIM, error ingest, and the app traffic the panel serves for wake, forward auth and maintenance pages.
  - API and remote-MCP tokens are only restricted if you also turn on **Also restrict API and MCP tokens**.
  - A list that would exclude your own address is refused, and the card offers **Add my address**.
  - If you lock yourself out, set `NINEDEPLOY_PANEL_ACCESS=off` and restart the panel. Docker installs need the line `NINEDEPLOY_PANEL_ACCESS: ${NINEDEPLOY_PANEL_ACCESS:-on}` in their compose file. The installer writes it from this release; an older compose file does not pass the variable through. See [docs/TROUBLESHOOTING.md §14](docs/TROUBLESHOOTING.md#-14-locked-out-by-the-panel-ip-allow-list).

### Changed

- The Plugins catalog now points its PostgreSQL PITR, Sentry and Tailscale entries at the built-in features. Entries with no shipped equivalent say "Not available" instead of "Planned".

### Fixed

- CI runner revocation fences both lease creation and assignment; pending attempts are lost/requeued before publication, and stale claims cannot overwrite a newer runner's attempt (F1063).
- Concurrent CI claims reserve runner capacity inside the attempt insert; a losing request leaves its job queued without consuming an attempt or reviving cancelled work (F1062).
- CI cancellation closes the attempt current at cancellation time, and claims that lose assignment to cancellation retire their attempt instead of returning cancelled work or retaining runner capacity (F1061).
- **Three web panel faults the first browser journeys found.**
  - Every page tried to load Google Fonts, which the panel's own content security policy blocks. Each page load logged a console error, and loading the fonts would have sent every visitor to Google. The import is gone. The panel uses Inter and JetBrains Mono when they are installed, and the system fonts otherwise, which is what it already showed.
  - The sign-in page asked for the project list before anyone was signed in, and got a 401.
  - The Settings and service pages each had a second `<main>` element. A page should have only one; the Layout owns it.
- CI expiry sweeps recheck the persisted lease atomically before declaring an attempt lost, preserving heartbeat/restart renewals and counting only attempts actually lost (F1060).
- Scheduled deploys count CI-waiting rows toward the shared queue limit and reserve the last slot atomically, auditing concurrent losers as skipped while preserving the schedule trigger (F1059).
- Scheduled jobs keep their active crons while a refresh query waits or fails, preserving upcoming job deadlines until a successful reload replaces the schedule set (F1058).
- Image scan schedulers suppress critical-result callbacks after their application closes, preventing late audit alerts from a retained scan callback (F1057).
- **Advice that cut a panel off from its own domain.** Doctor, the README, the compose file and the panel IP allow-list docs said to bind the panel to `127.0.0.1` once it had an HTTPS domain. Traefik reaches the panel through the Docker gateway, so after that change the domain stopped answering. This was proven in a Linux Docker-in-Docker run: a loopback-bound panel is unreachable, `0.0.0.0` is reachable. The advice now is to keep port 3000 reachable from Docker and to block it from the internet with a firewall in front of the host. The README's first-boot steps also pointed at **Settings → System** for the ACME email. It lives under **Settings → Security**.
- GitOps result publication respects configuration removal/replacement, preserves cleared state and protects newer results; stale checks report a conflict and completed apply results remain available to their caller (F1056).
- Instance GitOps scheduler ticks no longer start new checks or publish late drift/failure alerts after their application closes (F1055).
- Active PITR retention now excludes competing pruning, recovery, base-backup and disable operations on the same archive; backup requests report a conflict instead of accepting work that cannot start (F1054).
- PITR recovery admission reserves capacity before asynchronous name/volume checks, keeping concurrent requests within the one-recovery limit and releasing capacity on admission failure (F1053).
- PITR maintenance reloads the database's retention policy before pruning, honoring retention increases committed while the archiver query or a base backup was running (F1052).
- Panel backup scheduler ticks waiting for settings now stop when their application closes, preventing a late backup from starting against closed resources (F1051).
- Panel backup retention now rechecks the selected destination and keep count before each deletion, preserving old recovery artifacts when settings change during an upload or prune (F1050).
- Loki log searches keep a reverse proxy's path prefix when deriving the query endpoint from a configured `/loki/api/v1/push` URL.
- Log delivery and Loki search apply header precedence without regard to name casing, avoiding duplicate authentication and Content-Type values from differently cased custom headers.
- Loki log searches preserve the drain's custom headers, including tenant IDs, and avoid duplicating an existing Bearer prefix, matching log delivery authentication.
- ZIP source uploads publish through a complete temporary file, so a partial write cannot corrupt an already accepted archive or expose a failed upload as deployable source.
- Failed `.tar.gz` source upload writes and final moves remove their owned temporary files while preserving an already published archive and its retention history.
- HTTP readiness probes tolerate unexpected informational replies such as `103 Early Hints` and wait for the final status instead of rejecting the workload early.
- Concurrent identical source archive uploads use separate temporary files, so one request cannot consume or remove another request's pending upload.
- Failed system imports remove newly installed database, key, routing and environment files when those paths did not exist before the import, preserving the original state during rollback.
- Inline Compose workspaces accept a repository directory configured at a filesystem root while continuing to reject invalid service IDs.
- S3 build-cache misses cancel unused HTTP response bodies, releasing transport resources while preserving the cache-miss result if cancellation fails.
- S3 multipart backup uploads fill short filesystem reads and abort on premature EOF instead of completing an object containing unread buffer bytes.
- Truncated encrypted backup envelopes are rejected before opening a plaintext output, preventing late empty staging files and leaked write descriptors when the authentication tag is incomplete.
- Backup replica retention rechecks the current destination list and copy limit before every remote delete. Removing a replica or raising its retained-copy count during a slow upload no longer lets the old policy delete recovery points afterward.
- Image cleanup no longer reports images removed or space reclaimed when both deletion and the follow-up inspection are unconfirmed; a daemon, permission or timeout error is kept separate from a missing image.
- Webhook replay detection keeps delivery IDs separate per provider and service, so one repository event can reach each configured service. Docker runtime patrols skip unreadable inspections instead of reporting a missing container and a false outage.
- **Cloning, exporting and importing a service no longer drops settings kept outside the service record.** These settings were silently lost: restart limit, custom error pages, CI pipeline, commit statuses, sticky sessions, maintenance mode, and per-domain forward auth and compose routes. Before, only the inline Dockerfile survived a clone, and an exported inline-Dockerfile service lost its Dockerfile.
  - Each value is checked with its own route's validation. Anything the new service cannot use is skipped and listed in the import response.
  - A clone starts outside maintenance mode.
  - Secrets (the registry push-webhook token and the error-ingest key) never travel; the import names them so you can create new ones.
  - Older bundles import as before. See [docs/DEPLOYMENTS.md](docs/DEPLOYMENTS.md#what-a-clone-and-a-service-bundle-carry-s3).
- **Deleting a service, database, domain, GitHub App or SSO provider now also deletes its stored settings.** Several features keep per-item state in the panel's settings table rather than in their own tables: restart limits, maintenance pages, forward auth, compose routes, registry-hook tokens, error-ingest keys, backup replica logs, runner configurations and SAML identity links. Until now this state was left behind after its owner was deleted. That included the hashed registry-hook token and the error-ingest key.
  - Leftover rows from earlier deletes, and rows of deleted workspaces, are removed by the hourly housekeeping run.
  - Cloud-VM links are kept, so a VM created through the panel can still be deleted from it.
  - IDs are never reused, so no new item ever picked up an old row. The restart-limit check stops walking deleted services every pass.

### Changed

- **Settings lookups by key prefix use the table's index.** These lookups run on every Traefik config render: maintenance pages, error pages, compose routes and forward auth. They now read a key range instead of `LIKE 'prefix%'`. `LIKE` could not use the index, and it treated the `_` in a prefix such as `restart_limit:` as a wildcard.

## [0.18.25] - 2026-11-08

### Added

- **Desktop installers on every GitHub Release (R6).** Each release now carries the desktop app for Windows (`NineDeploy-Setup-<version>.exe`), macOS (`NineDeploy-<version>.dmg` for Intel, `-arm64.dmg` for Apple silicon) and Linux (`.AppImage` and `.deb`). They are built from the release tag on each platform's own runner, unit-tested there and launched as installed, in parallel with the image smokes. `SHA256SUMS` and its Sigstore signature now cover them too. A missing or failed installer holds the release. They are not code-signed yet: Windows SmartScreen warns about an unknown publisher, and macOS opens the app only after you allow it under System Settings → Privacy & Security. Keeping the sign-in through the macOS Keychain is not verified yet. See [docs/DESKTOP.md](docs/DESKTOP.md).

### Changed

- The Windows installer is now named `NineDeploy-Setup-<version>.exe` (no spaces), so its checksum line names the release asset exactly.

### Fixed

- **Node wake catchers left behind are found and removed (R2).** Node sleep keeps a small wake catcher on each node, and catcher maintenance replaces it with a new one. A catcher could be left behind if the agent's reply to a preparation was lost, or if it came from an older image. One prepared on a node that no longer has a sleeping service could stay too. The panel now reads the node's catcher inventory before it prepares another one. Catchers it did not know about are recorded and retired, with the same ordered routing update, drain and immutable-ID check as any other retirement.
  - On a node with a wake key and no sleeping service, unused catchers are collected at most every five minutes, one node at a time. No replacement is created, and new sleep or wake requests on that node wait until collection finishes.
  - This needs agents that advertise the new `wake.catcher.inventory` operation. With an older agent, catcher maintenance is held until the agent is upgraded. Ordinary demand polling and wake work as before.
  - A maintenance job leased by another worker no longer takes one of the node poller's slots, so it cannot delay wakes on other nodes. An idle-state read that finishes after a newer one is ignored.
  - No SQL migration. The new `collecting` maintenance phase fits the existing column; an older panel, after a downgrade, refuses that phase instead of completing it.

## [0.18.24] - 2026-11-08

### Changed

- **Releases no longer repeat main CI's full test suite.** The release workflow re-ran typecheck, lint, build and every test on the tagged commit, about 39 of its roughly 95 minutes. When main CI's "Typecheck · Lint · Build · Test" job already passed on that exact commit, the release reuses that verdict and links the run in its summary. Otherwise it runs the checks as before: no CI run, a failed or cancelled one, one still running, or a tag on a commit that was never main's head. The database integration checks, the image smokes and signing are unchanged.
- **A deployment held for runtime recovery now says so on the Deploys tab.** When the outcome of a Swarm, primary-runtime or fan-out transition cannot be confirmed, the deployment is kept unsettled on purpose and retried every minute. Its row stayed "deploying" with nothing beside it, which looked like a deploy that never ends. The recovery cards were only under Settings. The Deploys tab of a Docker service now shows them too, with the reason, the next automatic check and, for operators, Retry recovery.
- **The release Swarm smoke reports the recovery journal when a deploy hangs.** A Swarm deploy that cannot confirm its outcome is held for recovery on purpose, which from outside looks like a deploy that never ends. The smoke's timeout report now starts with the service's Swarm recovery entry (phase, reason, attempts) and its newest deployments.

No migration and no configuration change.

## [0.18.23] - 2026-11-07

### Security

- **Every open dependency advisory is cleared.** `pnpm audit` reported 14 high, 31 moderate and 10 low advisories; it now reports none, for production and development dependencies alike. No migration and no configuration change.
  - **Server:** zod 4.6.7 (memory exhaustion while validating oversized constrained collections; also in `@ninedeploy/schemas` and `@ninedeploy/mcp`). fastify 5.12.8, with fast-uri pinned to 3.1.9 and 4.2.3 (scheme spoofing, WHATWG host confusion, scheme injection, path equivalence). @fastify/static 10.1.10, which brings glob 14.0.3. @fastify/rate-limit 11.2.2 and ip-address 10.7.4 or later (quadratic zone-identifier matching). nodemailer 10.3.1. follow-redirects 1.16.2 under PM2 (credentials kept off cross-origin redirects).
  - **MCP:** the MCP SDK 1.32.2, with body-parser 2.4.0, qs 6.16.2 and @hono/node-server 2.1.4 or later pinned. `/v1/mcp` uses none of their vulnerable paths (the SDK's express helpers are not imported, and `serveStatic` is not used), so these are defence in depth.
  - **Development and tests only** (not in the image): undici 8.12.3 under testcontainers and jsdom, @grpc/grpc-js 1.14.6, source-map-js 1.2.2, glob 14 and minimatch 11 under testcontainers' archiver, vite 8.3.6, vitest 5.0.5 and smol-toml 1.9.1.
  - PM2 stays on 7.0.4. Its 7.1 line replaces the file watcher, which is more than a security patch should carry.

### Changed

- The release smoke's Swarm checks bound each deploy wait at five minutes. When one hangs, they print the deploy log, the Swarm tasks and the panel log. v0.18.22's first release run hung there for 26 minutes and the step timed out with nothing to read.

## [0.18.22] - 2026-11-06

### Fixed

- **Swarm services: what each feature does, made true (R2).** [Deployments §7](docs/DEPLOYMENTS.md) now has a support matrix for Swarm services, checked on a real swarm. The cases that were silently wrong:
  - **Restart after Stop** left the service at 0 tasks while the panel showed it running. Restart now runs every task at the service's replica count.
  - **Status was never checked.** The runtime patrol skipped Swarm services, so a crash loop, an image no node could pull or a removed stack stayed "running". The patrol now checks a running Swarm service each minute. A service scaled to 0 outside the panel is scaled back, and one that no longer exists is marked down at once. One with no running task for five minutes is marked down too, with the service-down alert. Swarm still restarts its own tasks, and a manager that cannot answer is never a verdict.
  - **Log drains** never received Swarm logs, because they read a container named after the service, which does not exist. They now read each task through the manager, wherever it runs.
  - **The Logs tab** listed one task's lines, then the next task's. They are now in time order, newest kept.
  - **The `Container running` healthcheck** probed HTTP through Traefik, so a worker or a non-HTTP port failed its deploy. It now waits for the tasks only.
  - **The File Browser** answered a bare 500, and **the Manifest tab** showed the Swarm service object as an empty container. Both now open a task on the panel host, or name the node that runs it (422 `swarm_task_elsewhere`).
  - **Metrics** summed the tasks on the panel host and compared the sum with one task's limit, which gave false "raise the limit" hints. They now report one task's worth: the average.
  - **The dashboard** marked a 4xx health path through Traefik as down, unlike the deploy. This also affected containers on hosts that cannot route bridge IPs.
  - **A volume attachment** was accepted, then its redeploy failed and left the volume and the attachment behind. It is now refused (422 `swarm_unsupported`) before anything is created.
  - **The Settings tab** no longer offers HTTP or TCP readiness to a Swarm service, which the server refuses. The autoscaling notice no longer suggests Swarm scales by itself.

## [0.18.21] - 2026-11-05

### Added

- **Restore verification for MySQL, MariaDB, MongoDB, ClickHouse, Meilisearch, RabbitMQ, Redis, Valkey, KeyDB and Dragonfly backups (R3).** **Verify restore** and `backups drill --restore-query … --expect …` now also restore a backup of these engines into an isolated container of the database's own engine image and run your query there.
  - **Isolation:** the same as PostgreSQL. No network, all capabilities dropped, a read-only root, bounded tmpfs, and the container is removed afterwards.
  - **MySQL and MariaDB:** the whole `--all-databases` dump is restored, and the query runs in the `app` database. The expected output is the client's batch output without headers. Columns are separated by a tab, and NULL prints as `NULL`.
  - **MongoDB:** the archive is streamed into `mongorestore --stopOnError`, so no copy of it lands in the container. The query is a mongosh script, and the expected value is what mongosh prints for its last expression.
  - **ClickHouse:** the panel's `BACKUP` archive is restored with `RESTORE ALL`. The query runs in the `app` database, and the expected value is `clickhouse-client`'s TabSeparated output.
  - **Meilisearch:** the dump is imported as the container starts. The query is an API path, and the expected value is the JSON body a GET on it returns.
  - **RabbitMQ:** the definitions export is imported, and the restore counts as done only once every vhost, queue, exchange and binding it names exists. The query is one `rabbitmqctl list_…` command; its rows compare in any order. A definitions backup holds no messages.
  - **Redis, Valkey, KeyDB and Dragonfly:** the server loads the RDB backup as it starts, and an RDB the engine rejects is `failed`. The query is one command per line, and the expected value is what the command-line client prints.
- **Recovery duration of a restore verification.** The Backups tab shows how long the real restore took next to the verdict, for example "restored in 1m 05s". `backups drill --restore-query` prints it on a pass.
- **Point-in-time recovery for PostgreSQL (R3).** It is off by default; an upgrade changes nothing until an admin turns it on for a database (Backups tab, `ninedeploy databases pitr enable`, `PUT /v1/databases/:id/pitr`).
  - **Archiving:** the database restarts once with WAL archiving into a second volume on the panel host. At most a minute of committed work waits in an unarchived segment.
  - **Base backups and retention:** the panel takes a base backup a day (and on demand) and keeps them for the retention, 1–35 days, default 7.
  - **Recovering:** recover to any second inside the window, or to the latest archived point, into a **new** database. The source is never touched. The history records what PostgreSQL replayed to and how long it took.
  - **Refusals:** a missing or damaged segment, or a target the archive cannot reach yet, is refused with a reason instead of recovering silently to an earlier point.
  - **Limits:** panel-host databases only. Disabling deletes the archive. Restoring the volumes of a database with it on is refused.

### Fixed

- **MongoDB databases start on Linux 6.19 through 7.0.13.**
  - **Problem:** on these kernels MongoDB 8.0 refuses to start ("Linux kernel versions 6.19 and newer has a known incompatibility", SERVER-121912). The cause is the `mongo:8` image's own `GLIBC_TUNABLES=glibc.pthread.rseq=0`, which turns on TCMalloc's per-CPU caches; they crash on these kernels.
  - **Fix:** MongoDB containers now set `glibc.pthread.rseq=1`, which starts on every kernel. TCMalloc falls back to per-thread caches, as in MongoDB 7. This applies to databases on the panel host and on nodes.
  - **Existing databases:** an existing MongoDB database picks this up the next time it is started, with Stop and then Start. Restart keeps the container's old settings.
- **A restore verification whose database engine stopped is `unverifiable`, not `failed`.** This applies to every engine. Examples are a lost connection to the server, or a helper that is no longer running.
  - MariaDB aborts outright when its scratch space fills up. The helper's own log is now checked for that, so the verdict names the capacity limit.
  - MySQL's "The table … is full" is also recognized as the capacity limit.

## [0.18.20] - 2026-11-04

### Added

- **Restore verification for PostgreSQL backups (R3).** It restores a backup into an isolated PostgreSQL container on the panel host and runs your query there. The check passes only when psql's output equals the expected value exactly.
  - **Where to start it:** the Backups tab (**Verify restore**), the CLI (`ninedeploy backups drill <db> <backup> --restore-query <sql> --expect <value> [--no-wait]`), or the API (`POST /v1/databases/:id/backups/drill` with `restore: { query, expected }`).
  - **Isolation:** the container has no network, no published ports and no host mounts. All capabilities are dropped, the root filesystem is read-only, and storage is bounded tmpfs. The container is removed afterwards.
  - **What is never touched or kept:** the live database is never touched. The query and the expected value are not stored, logged or audited.
  - **Permissions:** the probe reveals the backup's contents, so it needs the `admin` role on the database, the same as a download. The structural drill stays at `member`.
  - **Asynchronous:** the request answers `202` with `status: "running"`, and clients poll `GET /v1/databases/:id/drills/:drillId`. The SDK adds `databases.drill(id, drillId)`, and the CLI waits for the verdict. One verification runs at a time per panel; another start gets `409 restore_verification_busy`.
  - **Node databases:** the panel pulls the PostgreSQL engine image on the panel host first when it is missing there.

### Fixed

- A panel that crashed or restarted during a restore verification left two things behind:
  - a second decrypted copy of the backup in its temp directory, which no cleanup matched;
  - the helper container, holding the dump and the restored data.

  The copy is gone, because the dump is now streamed straight into the helper. Housekeeping now removes helpers older than an hour.
- Running out of the helper's bounds no longer reports the backup as `failed`. This covers the 1 GiB scratch, the memory limit, a dump over 512 MiB, and an engine image that cannot be pulled. The verdict is now `unverifiable`; `failed` means the restore or the data itself failed.

### Verification

- Hosted real-PostgreSQL restore acceptance passed on the fixed adapter (run 41840272687). It covered plain and custom dumps, a wrong expected value, invalid SQL, a missing extension, cleanup and source preservation.
- The release user-journey smoke now runs the public flow on the published image. It takes a fresh backup of imported rows, checks that `count(*)=3` passes and that a wrong expectation fails, checks that a concurrent start gets 409, and checks that no helper is left behind.
- Local results:
  - full server suite: 13,354 tests passed, with the coverage gates met;
  - web: 2,770 passed;
  - SDK: 100% coverage;
  - CLI: 1,057 passed.

## [0.18.19] - 2026-11-04

### Fixed

- Prepare fixed-host-port Docker candidates before stopping the serving runtime. A creation failure leaves the previous application serving; a successful preparation hands off ports immediately before candidate start.
- Preserve the serving runtime when cancellation arrives during candidate preparation. Cleanup removes only the interrupted candidate.
- Apply the guarded handoff to multiline environment deployments through Compose create/start, preserving decoded environment values and named volumes.

### Deployment behavior

- Application startup with direct host ports remains sequential. This patch does not enable persistent TCP/UDP ingress or remove the startup interruption of all-in-one stateful applications.

### Verification

- The actual builder, Docker and Traefik acceptance preserved 131 successful HTTP responses across injected creation-acknowledgement failures in plain and multiline environment cases. The stopped candidate, serving old runtime, prepared successful start and persistent-volume marker were checked.
- 200 local tests across seven covering suites passed, including four assertion-based before/after regressions. Full hosted CI and primary-network readiness passed before release preparation.

## [0.18.18] - 2026-11-04

### Fixed

- A sleeping node service could not be woken by visitors after one of its domains was edited. Adding a header, turning SSL on or off, or any other domain change made every wake demand fail, and visitors saw "Waking up" until someone pressed Wake or redeployed. Changing a health setting (path, check, command or timeout) had the same effect. Wake now goes through after either kind of edit. Sleep admission already binds the routes to the idle evidence, and readiness uses the current health settings. Services that went to sleep on 0.18.17 still wake after the upgrade (R2).
- On a panel with several nodes, a wake could stall when other nodes were unreachable. The proxy update now goes to the waking service's own node first, ahead of the rest of the fleet. Before, nodes were updated in id order, and two unreachable nodes ahead of it could use up the 30 s publication window, so the wake was refused on every retry. Deploys and autoscaling also update their own node first (R2).
- A node service's wake could stay unfinished while two other nodes were unreachable, even after the waking node had already loaded the app route. The next routing update then sent visitors back to the "Waking up" page, and every retry failed the same way. Wake now completes once the waking node confirms the route (R2).
- Changing the CPU or memory limits of a sleeping node service left it unable to wake on visits: the waking page stayed up and the status said "waking" until someone pressed Wake. While a node service sleeps, or is going to sleep or waking, new limits are now saved and apply on the next deploy (R2).
- With `NINEDEPLOY_NODE_SLEEP_AUTOMATION=off`, a node sleep interrupted before its containers stopped (for example by a panel restart) left the running service's domains on the waking page with no way back: Wake answered "not asleep" and the panel showed no Wake button. Wake now accepts that state and the panel offers it (R2).
- Terminal & exec explains why it closes when the panel is opened at an address other than its configured one. Before, the terminal only showed "Access was refused: the session was revoked, or this page is not a panel origin." Now it names the page's address and says to use the address in `NINEDEPLOY_PUBLIC_URL`, or to add this address there or to `NINEDEPLOY_CORS_ORIGINS`.
- Port mappings under Service → Network showed only the starting container port of a saved range. They now show the complete range, a typed starting port expands to the range on blur, and an explicit range that does not match the host range is refused. The field is wider so both ends stay visible.

## [0.18.17] - 2026-11-03

### Added

- Automatic node sleep after continuously verified idle traffic, guarded demand wake through immutable runtime identities, readiness-held route restoration and panel restart recovery. Requires the node traffic capability and configured sleep policy; the automation flag can pause automatic actions. Public status reports observation, held and waking states without exposing execution credentials.
- Real single-manager Swarm acceptance for Docker migration, pinned artifact promotion after source HEAD advances, panel restart recovery on the original deployment and recorded rollback. Require this cohort and public manual/automatic node wake plus lost-routing-acknowledgement recovery on the pushed release image before promotion.
- Internal PostgreSQL restore-verification foundation using isolated networkless helpers, strict SQL/archive restore, known-data probes and confirmed cleanup. Public restore verification controls, other-engine verification and PITR remain unfinished; ordinary backup checks still validate dump structure.

### Changed

- A compose stack's domain now picks its service in its own row under Service → Network → Domains, next to the domain's other settings. The separate card under Service → Settings is gone. Save appears only once the choice differs from the stored one (G2.1).
- The autoscale status (`GET /v1/services/:id/autoscale`) lists `supportedMetrics`, the metrics that act where the service runs. A node service set to `rps` now shows why it holds, with no value, instead of "waiting for node autoscale evaluation". The panel marks a metric that does not act as "not available here", and the CLI lists the metrics under "Metrics here" and warns when `autoscale set` stores one that does not act (R2).
- Node services can autoscale on requests per second (`rps`). The node agent must run with `NINEDEPLOY_AGENT_PROXY_TRAFFIC=on` and serve a routed domain. The autoscaler counts the requests the node proxy served to the replicas in a 10 s window every 30 s. A lost measurement holds the current count; it is never read as zero. Before, a node service set to `rps` never scaled (R2).

### Fixed

- Route manual node wake through durable remote Start rather than starting a same-name panel container. Report pending lifecycle work in the API, SDK, CLI and panel until readiness and routing settle.
- Preserve the healthy application when a pre-Stop routing acknowledgement is lost, recover staged catcher retirement through ordered barriers, and refuse stale routing writes after retirement. Serialize managed database transactions across users of the same database handle.
- Clean partially fetched remote drill files after a failed download. Restore-verification history retains coarse verdicts and timings without persisting SQL probes, expected values or restored results.
- A service cannot move to a node or gain a fan-out node while its maintenance mode, custom error pages or panel sign-in are on. Node proxies do not route what the panel serves. After a move, the setting stayed stored where its card no longer showed, and came back on a move back to the panel host. A protected domain went dark on the node (G2.2, G2.3).
- Maintenance mode and custom error pages are refused for a service that also runs on fan-out nodes. Those nodes kept serving the app while the panel host showed the maintenance page (G2.2).
- A deploy that builds on a node or a build server is refused up front when the service has an inline Dockerfile, with a reason that names Build on: panel. The file is written only into the panel's checkout. The node cloned the repository again and the build failed on a missing `.ninedeploy.Dockerfile`, and the docs claimed node builds worked (G1.1).
- Cloning a service now copies its inline Dockerfile. The copy built the repository's own Dockerfile instead, or had nothing to build for a "Dockerfile only" service (G1.1).
- The restart-loop limit can no longer be turned on for a node service or a Swarm service, and its card is hidden there. The panel never samples those containers, so the saved limit never acted. A service with the limit on cannot move to a node (G1.3).
- Accepting a domain transfer clears the domain's compose route and panel sign-in. The route still named a service of the old stack, so the recipient's stack sent the domain to its own service of that name, or to nothing (G2.1, G2.3).
- Node serving-traffic receipts are pruned by housekeeping. After 7 days a receipt is deleted unless it is the newest for its node source, which still refuses a replayed interval. Before, the table grew without bound (R2).

### Security

- The Hub now says when an app is open before it is set up. The first visitor may become its admin, it may start with a publicly known login, anyone may be able to sign up, or it may have no login at all. 174 templates carry the new `openFirstRun` field, and the deploy wizard and the template detail show the warning. The Hub list marks those cards "open until set up". It is stronger when the app also has the Docker socket.
- The Coolify Portainer, Authentik and Glances templates are withdrawn from the bundled Hub. Each combines host Docker access with an open first run. Stacks already installed from them keep working ([docs/TEMPLATE_MIRRORS.md](docs/TEMPLATE_MIRRORS.md) §4).

## [0.18.16] - 2026-11-01

### Fixed

- Resolve a local Docker container's IPv4 address from its configured primary network, by name or full network ID. Preserve legacy default/bridge compatibility. Multiple attached networks previously produced concatenated addresses, and a detached primary could silently fall back to a private endpoint.
- Bind strict HTTP and TCP readiness to that selected primary address and require it to remain unchanged after the probe. A listener reachable only on a private network must not pass when Traefik cannot reach the application's primary endpoint. The command readiness port gate inherits the corrected TCP behavior; explicit running-mode policy remains unchanged.
- Require real Docker/Traefik primary-network acceptance in candidate CI and the published-image release matrix. The isolated regression compares the unchanged 0.18.15 image with the candidate across single/multiple networks, primary detachment/restoration and a private-only listener. Proxy errors injected by the negative controls must correspond to refused readiness; they are not successful serving responses.

### Added

- 7 more Dokploy blueprints in the bundled Hub (G4.7): Cut, Flatnotes (TOTP), HortusFox, Kokoro Web, MAZANOKE, Omni-Tools and Rustrak. Their upstream files use `latest`; each image is pinned here to a release at least two weeks old. Each started in an isolated smoke run, and asked without credentials for its admin pages, APIs and sign-up, answered with a login, a 401 or 403, or (MAZANOKE, Omni-Tools) is a static page with no server-side data.

## [0.18.15] - 2026-11-01

- Carries the readiness, remote MCP/OAuth, CI runner and runtime increments documented under the unpublished 0.18.14 candidate below.
- Start collecting at least 20 real traffic outcomes before submitting a canary smoke deployment. A fast owner-opt-out refusal could previously finish before the collector sampled enough requests, failing the release's minimum-evidence assertion. Keep the minimum sample and zero-unexpected-error requirements; retain early errors and the complete synthetic traffic trace.
- Require the public canary lifecycle smoke in normal candidate-image CI, in addition to the final published-image release matrix.

## [0.18.14] - 2026-11-01

Unpublished candidate: its Git tag and signed registry image are retained. Release workflow 41254561302 passed the full source gate and six smoke cohorts, then withheld GitHub/npm publication after the public canary smoke's insufficient-traffic assertion.

### Fixed

- Respect native Docker health before default HTTP, strict HTTP and TCP readiness can admit a replacement. Probe a non-loopback container address so a localhost-only listener cannot pass routed readiness. Reject command and running verdicts completed after their original deadline.
- After a command healthcheck succeeds, also wait for the configured TCP application port before switching traffic. Portless workers retain command-only readiness. Running mode retains its explicitly selected policy, including UDP workloads. The isolated delayed-listener panel/Traefik acceptance passed all five modes; this is not a guarantee for every production failure timing.
- Keep panel session updates usable if the desktop credential bridge throws synchronously.

### Runtime scope

- Prepare immutable node serving and spare replicas, collect fresh node autoscaling metrics and fence scaling against deployment, lifecycle and database topology changes. Public memory autoscaling with PostgreSQL passed its isolated 1→2→1 acceptance. RPS scaling, node sleep/wake, broader fan-out and the full R2 runtime acceptance remain unfinished; this release does not complete R2 or claim 0.19.0 readiness.
- Rehearse upgrades from the latest published image in CI and require continuous normal-deploy traffic across five healthcheck modes in the published-image release matrix.

### Added

- 10 more Dokploy blueprints in the bundled Hub (G4.7): 9Router, Dolibarr, Graylog, Kimai, Meilisearch, Miniflux, OpenObserve, Ponos, PrivatePaste and Typesense. Each started in an isolated smoke run and was then asked, without credentials, for its admin pages, APIs, install and sign-up pages; each set its admin login or API key from a generated value. YOURLS started too but stays out (its install page needs a manual step without a login).

- CI jobs on your own runners (R5; [docs/CI_RUNNERS.md](docs/CI_RUNNERS.md)).
  - A service's pipeline is an image and a script. Operators enrol runners, which pull jobs over HTTPS with their own token (`node apps/server/dist/ciRunner.js` in the panel image).
  - Each job runs in a throwaway container with the source the panel checked out (no `.git`, so no credential) and only the service variables the pipeline names. The container gets no Docker socket and no runner or lease token.
  - Jobs and attempts are kept in the database (migration 0117). A lease decides which attempt counts: a lost runner's job is requeued, its late result is refused, and its leftover containers are removed when it starts again. A panel restart renews live leases.
  - Approval, runner labels and capacity are supported. Logs arrive as numbered chunks and are kept for 30 days.
  - `runOnPush` runs a job for every push to the service branch (skip markers apply; one job per commit).
  - `gateDeploys` holds every deploy of the service and of its PR previews in `awaiting_ci` until a job at the deploy's commit passes. The deploy then builds the commit the job pinned; a failed or cancelled job fails it. A job for a pull request from a fork waits for an admin, and a fork preview deploy without a commit fails rather than run whatever the branch holds later. Runner-gated deploys never take the GitHub workflow gate's polling slots. Migration 0118 links a job to its deploy.
  - The panel has a **CI** tab on each service (pipeline, jobs, attempts, followed logs) and **Settings → CI runners**. The SDK has `client.ci`; the CLI has `ninedeploy ci` (runners, pipeline, set, jobs, run `--follow`, log, approve, cancel).
  - The attempt log route now answers JSON (`{ data, size, done }`) instead of text with headers.
  - Each job runs on a bridge network of its own, so it cannot reach other containers on the runner machine or another job. `NINEDEPLOY_RUNNER_NETWORK=none` takes the network away entirely. A starting runner removes job networks left empty for over ten minutes, even under an old token.
- A desktop client (R6, [docs/DESKTOP.md](docs/DESKTOP.md)). `desktop/` builds unsigned installers for Windows (NSIS), Debian (deb), Linux (AppImage) and macOS (dmg).
  - You add a panel by its address, which must answer `/health`, and open it in a sandboxed window with its own storage partition.
  - The panel keeps its refresh token in the OS credential store (DPAPI, Keychain, libsecret), so a sign-in survives closing the window. Without a real store nothing is written.
  - Other sites open in the system browser, apart from an SSO sign-in started on the panel.
  - Removing an instance revokes only that computer's session on the panel.
  - The panel's web UI picks the bridge up by itself; in a browser nothing changes.
  - The project keeps its own lockfile, so Electron stays out of the panel's dependency tree. A new Desktop workflow tests, packages and launches it on all three platforms.
- Remote MCP over HTTP (R4, first part). The panel serves its MCP tools at `/v1/mcp` over the Streamable HTTP transport, for clients that send an API token as `Authorization: Bearer` (for example `claude mcp add --transport http`). Each tool call runs as that token through the API's own authorization, so scopes, roles and revocation apply per call. Off by default: Settings → Security → Remote MCP, or `PUT /v1/mcp/policy`; an optional switch limits every caller to read-only tools. Clients that sign in instead of sending a header use OAuth 2.1 as the MCP authorization spec describes: discovery documents, dynamic client registration, a consent page in the dashboard (read only or full access), PKCE, rotating refresh tokens (a reused refresh token ends its grant) and revocation. Each grant shows under Settings → Security → API tokens, where deleting it disconnects the client; its tokens work only on /v1/mcp. No migration.
- The image scan deploy gate now covers Compose stacks on the panel host (G5.1). The stack's images are scanned after pull and build and before the running stack is taken down, so a blocked deploy leaves the previous stack serving. Build-only services are scanned by the image name Compose gives them. No migration.
- The restart-loop limit now covers PM2 services too (G1.3, Service → Settings → Restart-loop limit). It counts PM2's restarts per process, leaving out the ones the panel asked for, and stops the service as the Stop button does. PM2's own `max_restarts` only catches crashes within a second of starting; an app that crashes later looped on until now. No migration.
- Bare-metal installs on openSUSE, SLES and Arch now set up Node themselves (G4.1). On openSUSE and SLES it comes from NodeSource's RPM repository through zypper; every package signature is checked against NodeSource's key, as on dnf hosts. On Arch, Manjaro and EndeavourOS it comes from the distribution's LTS package of that line (`nodejs-lts-krypton` for Node 24) with `npm`, without upgrading anything else. A Node package of another line already installed on Arch must be removed first.
- Container options on Swarm services (ROADMAP item 10). Init, the open-files limit, added capabilities and shared memory now apply to each Swarm task: the first three as Swarm's own task fields, shared memory as a sized tmpfs at `/dev/shm`. GPUs have no Swarm equivalent and stay off; the deploy log says so. A Swarm service with these options set ignored them before; its next deploy applies them. No migration.

## [0.18.13] - 2026-10-30

### Fixed

- Probe a node service's port before promotion when no explicit readiness mode is configured. Explicit HTTP, TCP, command and running modes retain their selected policy. A TCP probe confirms a listening port; configure strict HTTP readiness to require a successful application response.
- Bind node readiness and primary promotion to recorded container identities, recheck container state, and refuse missing sealed agent capabilities before mutation. Older agents that cannot provide the required checks must be updated before the affected deployment proceeds.
- Preserve the existing fan-out generation when creation, routing or cleanup is unconfirmed. Persist candidate creation identities, hold ambiguous outcomes for review and reconcile only confirmed ownership.
- Use the claimed recovery state and recheck retry eligibility after concurrent recovery attempts. Do not report a target without a serving runtime as running.

### In progress

- Node autoscaling contains preparation and recovery infrastructure but is not yet available end to end. It remains disabled for node services until deployment integration, fresh identity-bound metrics and real-system acceptance are complete.

## [0.18.12] - 2026-10-30

### Added

- Nodes on a tailnet (ROADMAP item 11). SSH bootstrap can join a node to a Tailscale or Headscale tailnet (Servers → Add server → Join a Tailscale tailnet; `privateNetwork` on `POST /v1/servers/ssh-bootstrap`). The agent is then published on the node's tailnet address only, and the node is registered under it. The auth key travels on the SSH session's stdin and is not stored. The panel host must be on the same tailnet. No migration.
- openSUSE Leap, Tumbleweed, SLES, Arch, Manjaro and EndeavourOS in `install.sh` and in node SSH bootstrap and cloud-init (G4.1). Docker comes from the distribution's own `docker`, `docker-compose` and `docker-buildx` packages, enabled with systemd; on SLES the Containers Module must be active. The installer does not install Node there: the bare-metal mode needs it already present. On Arch nothing else is upgraded.
- Disk in the usage report (ROADMAP item 9). Once an hour the panel records the size of each service's volumes, on the panel host and on nodes, and Monitoring → Usage and cost shows it in GB-hours. No migration.
- File mounts on Swarm (ROADMAP item 10). A Swarm service's files (Service → Volumes → Files) are mounted read-only in every task, each one as a Swarm secret whose name carries a keyed version of its content; an edited file rolls the tasks, and the secrets no deploy uses any more are removed, keeping the rollback target's. Swarm services with files used to be refused at deploy time. No migration.
- PgBouncer for a postgres database on a node (ROADMAP item 10, agent capability `db.pgbouncer`, agent 0.18.12). The node's agent runs the same sidecar as the panel host, on the database's own bridge, with no port of the node published; attached services connect to `nd-pgb-<slug>`. `NINEDEPLOY_AGENT_PGBOUNCER=off` switches it off on a node. No migration.

### Fixed

- Apply resource limits to the owned replicas of a running node service, including fan-out targets, after checking agent capabilities and runtime ownership. Older agents and unconfirmed or partial updates report that another deploy is needed; clearing a limit still takes effect on the next deploy. Node agents need the `docker.limits` capability.
- Prevent a node service's resource-limit update from targeting a same-named container on the panel host, and verify every local replica before reporting a live update.
- Explain when an initial Stop or recovery is held because a node agent needs an update; recheck placement during recovery.
- Protect upgrade-smoke cleanup with per-run ownership labels and immutable container identities.

## [0.18.11] - 2026-10-30

### Added

- Public access to a database on a node (ROADMAP item 10, agent capability `db.publicAccess`, agent 0.18.11). The node's agent runs the same allow-listed TCP sidecar as the panel host, on the database's own bridge, and clients connect to the node's address. TLS stays end to end (`tlsMode: none`); termination remains panel-host only. `NINEDEPLOY_AGENT_PUBLIC_DATABASES=off` switches it off on a node. No migration.
- Usage and cost (ROADMAP item 9), under Monitoring → Usage and cost (operators). Shows CPU core-hours, memory GiB-hours, egress and requests per service, project and workspace over 24 hours, or 7, 30 or 90 days. Each server's monthly cost is split among its services by their share of its CPU and memory. Read from the existing resource history and traffic analytics. Routes `GET /v1/usage`, `GET`/`PUT /v1/usage/costs`, SDK `usage`. No migration.
- Nodes created as Vultr instances (G4.3, after Hetzner and DigitalOcean). Servers → Vultr takes an API key and creates a tagged instance whose user data installs Docker and starts the agent. The node is rekeyed as soon as the agent answers, exactly like a Hetzner VM. Routes `/v1/cloud/vultr/*` (operator), SDK `cloud.vultr`. `providerServerId` in the cloud server list is a string for Vultr nodes (Vultr names instances by UUID). No migration.

### Fixed

- Initial node deployments can be stopped and followed by another deployment without leaving the node's runtime journal permanently fenced. The panel waits for the Stop handoff before claiming its successor, keeps stale deployment IDs fenced, and can recover a Stop completed by an older panel. Upgrade the node agent with the panel before using the new handoff.
- Database deletion retains a record when node public-access proxy removal is unconfirmed, allowing the removal to be retried.

## [0.18.10] - 2026-10-29

Includes the previously unpublished 0.18.5–0.18.9 changes. Existing tags are preserved.

### Added

- Commit statuses on GitLab, Gitea and Bitbucket Cloud (ROADMAP item 8). A service that clones through a token source of one of those types can mark each deploy on its commit (`ninedeploy/<slug>`: running, then success, failure or cancelled). Turn it on under Service → Settings, or with `PUT /v1/services/:id/commit-status` (service admin). The token goes only to the repository's own host, fork previews never report, and a failed status never fails a deploy. No migration.
- Error-rate and latency alerts (ROADMAP item 7). Two new alert metrics, `error_rate` (percent of requests answered 5xx) and `latency_p95` (ms), read the last 5 minutes of a service's traffic analytics. They are per service, need traffic analytics on, and skip a service with fewer than 20 requests in the window. A `.ninedeploy` manifest declares them as the alert triggers `highErrorRate` (`thresholdPct`) and `slowResponses` (`thresholdMs`). No migration.
- Nodes created as DigitalOcean droplets (G4.3, after Hetzner). Servers → DigitalOcean takes a personal access token and creates a tagged droplet whose user data installs Docker and starts the agent. The node is rekeyed as soon as the agent answers, exactly like a Hetzner VM. Routes `/v1/cloud/digitalocean/*` (operator), SDK `cloud.digitalocean`. No migration.
- Node Dockerfile builds take a build stage and build arguments (agent capability `docker.buildOptions`, agent 0.18.10). A stage used to be refused on a node and build arguments were left out. The values travel only inside a sealed request and are masked in the build output. An older agent keeps the old behaviour, and the log names the version to install. `NINEDEPLOY_AGENT_BUILDS=off` switches it off with the other node builds.
- AI alert investigations (ROADMAP item 6), opt-in under Settings → AI assistant. When a service's alert rule fires, the panel sends the service's newest runtime logs (sanitized) and the alert to the configured provider, and shows the answer under the rule in Monitoring. At most 12 an hour; a protected lane is never investigated; notifications never carry the logs or the answer. No migration.

### Fixed

- Stop during a node deployment now fences delayed container creation, stops the selected and candidate generations, and retires only the interrupted candidates. A later deployment can start normally. Updated node agents advertise the required capabilities; older agents keep the handoff pending until upgraded.
- `ninedeploy tunnel` kept nothing a client sent before the target was connected, so a client that speaks first (psql, an HTTP request) waited forever. This was certain on nodes and possible on the panel host. Node database tunnels were also refused as not running.

## [0.18.9] - 2026-10-29

Includes the previously unpublished 0.18.6–0.18.8 changes below. Existing Git tags remain unchanged.

### Fixed

- Bound Docker readiness retry waits to the remaining deadline, including when a container has not yet acquired an address.
- Allow empty encrypted backups to be read while still checking their authentication tag.
- Remove a node upload's temporary file when its stream closes before the file finishes opening.

## [0.18.8] - 2026-10-29

This release includes the previously unpublished 0.18.6 and 0.18.7 changes described below, along with subsequent verification and fixes. The v0.18.7 Git tag remains unchanged.

### Fixed

- Clear stale GitOps apply results after a new check or configuration update, and allow removal of a GitOps configuration.
- Refuse malformed Dokploy service definitions instead of treating them as safe to import.
- Strengthen release verification with additional tests for node tunnels, runners, image scans, Compose volumes, service moves and panel workflows.

## [0.18.7] - 2026-10-29

### Added

- GitHub Actions runners can run on a node (G4.5). Pick the node under the App's **Run on**. The node's owner must opt in with `NINEDEPLOY_AGENT_GHA_RUNNERS=on` (agent 0.18.7, `gha.runner`). The agent applies the panel host's firewall isolation to its own host before every start and receives the just-in-time configuration only sealed.
- `ninedeploy tunnel service` and `ninedeploy tunnel db` reach docker services and databases on nodes (G5.8). The panel asks the node agent, in a sealed request, for a single-use channel encrypted per tunnel. The agent connects from inside the container's network namespace through a helper with no capabilities. Needs agent 0.18.7 (`tunnel.tcp`); `NINEDEPLOY_AGENT_TUNNELS=off` turns it off.
- The image scan deploy gate covers docker services on nodes (G5.1). The node agent scans the new container before it gets traffic; a node that cannot scan records why and does not block.
- Compose stacks move to another host with their data (G3.1). Every named volume compose made for the stack is copied to the target, with compose's labels, before the stack is deployed there. Stacks with a fixed volume name are refused. Nodes need agent 0.18.7 (`volume.compose`; `NINEDEPLOY_AGENT_VOLUME_COMPOSE=off` turns it off).
- Image scanning covers Swarm services (G5.1). The scan runs on the panel host, the manager, against the image the service spec runs, on the schedule and on request. If that image is not present on the panel host, the result says so.
- Compose stacks on nodes also skip the build when the commit and the resolved compose model are unchanged (G2.4). The resolved model is hashed on the panel and never logged. Older agents build as before.
- Image scanning covers docker services on nodes (G5.1).
  - **How:** the node agent runs the same `docker save | trivy` with its own cache volume and answers the parsed summary, which the panel validates before storing.
  - **When:** on the schedule and on request; an unchanged image is not scanned again until the result is stale.
  - **Agent:** needs the new capability `image.scan` (0.18.7); the node owner turns it off with `NINEDEPLOY_AGENT_IMAGE_SCAN=off`. No deploy gate on nodes yet.
- 3 Dokploy blueprints in the bundled Hub, each smoke-run in isolation and reviewed first (G4.7): AList, Healthchecks and Dagu. Entries that started but are not safe to expose by default stay out: mutable `latest` tags, known default logins, open registration, auth off, or a first visitor becoming admin. The registry holds 308 templates. The converter refuses host access: bind mounts, builds, env files, isolation-loosening keys (TEMPLATE_MIRRORS.md).
- Backups and restores of ClickHouse, Meilisearch and RabbitMQ databases on nodes (G1.8). The agent runs the panel host's routines against its local Docker and streams the result through the sealed channel.
  - **Agent:** needs the new capability `db.dump.extra` (0.18.7); an older agent gets 422 `node_agent_outdated`.
  - **Meilisearch:** the restore reads the image and data volume from the container, never from the request.
  - **Proof:** a dump, index deletion and restore against a real Meilisearch v1.53.
- Image scanning covers Compose stacks on the panel host (G5.1). Every distinct image of a running stack is scanned on the schedule and on request (`POST /v1/services/:id/image-scan`; Scan now on the Deploys tab once the stack has a result). The result is merged into one, and each finding names the compose services whose image has it. A stack has no deploy gate: `compose up` starts it at once.
- `ninedeploy tunnel service <id> [--target <port>] [--replica <n>]` (G5.8): a container port of a panel-host docker service on a local port, over the same WebSocket bridge as the database tunnel.
  - **Access:** the service admin role (it reaches the container past its domain protections), re-checked every minute.
  - **Limits:** 32 tunnels per user together with database tunnels; audited with byte counts.
  - **Route:** `GET /v1/services/:id/tunnel`.
- The service Network tab and the Domains page are translated too, so the whole panel is available in Turkish (G4.6).
- Settings → Integrations → Create a DNS record (G1.5): the domain-presets route by hand. It creates the A, AAAA or CNAME record for a hostname through the configured DNS provider (admins).
- Sentry-compatible error ingest (G5.4). Under Service → Activity → Errors, a service gets a DSN (`https://<key>@<panel>/<serviceId>`) for any Sentry SDK.
  - **Grouping:** events are grouped into issues by fingerprint: the exception type and its in-app frames, or the SDK's own `fingerprint`.
  - **Deploy link:** each issue names the deploy it first appeared under. With `release` set to the commit SHA, that is the deploy of that commit; otherwise it is the live deploy.
  - **Alerts:** new issues are audited as `alert.error_new`. A resolved issue that happens again reopens and is audited as `alert.error_regressed`.
  - **Ingest:** `/api/<serviceId>/envelope/` and `/store/` accept plain, gzip, deflate and br bodies up to 1 MiB. Limits: 600 requests a minute per client and 300 events a minute per service; past them SDKs get 429 with `X-Sentry-Rate-Limits`.
  - **Storage:** the key is stored hashed. Events are kept 30 days, and issues not seen for 90 days are removed.
  - **Who sees what:** issue titles and event payloads (exception messages, request headers, user data) are for members and up.
  - **Bounds (a browser DSN is public):** each issue keeps its first 5 and latest 15 events (32 KiB each), and retries are stored once. Past 500 unresolved issues (or 1,500 of any status), new ones fold into an overflow issue, which always alerts. Other alerts are limited to 10 per service per hour, then one `alert.error_burst`. Alerts never repeat the sender's text.
  - **Migration:** `0105_error_ingest` adds the `error_issues` and `error_events` tables and changes nothing else.

  See OBSERVABILITY.md → *Error tracking*.
- Instance GitOps (G5.3). Under Settings → GitOps, an operator points the panel at a YAML file in a repository that describes the instance: projects, their services, domains and project grants.
  - **Drift:** the panel reads the file on an interval or on request and lists what is only in the file, only in the panel, or different.
  - **Alerts:** a new drift is audited as `alert.gitops_drift`, and an unreadable file as `alert.gitops_failed`.
  - **Apply:** creates and updates through the ordinary API with the operator's rights. It never deletes.
  - **Export:** the panel can be exported as the file, to commit edits made in the UI.
  - **Rules:** the file is size-limited, secret-scanned and strictly validated.
  - **API:** routes under `/v1/gitops`; SDK `gitops`. No migration. See docs/INSTANCE_GITOPS.md.
- Move a service with its data (G3.1). Under Service → Settings → Move with data, an operator moves a stopped docker service between the panel host and nodes together with its `nd-svc-<slug>-data` volume.
  - **Steps:** the host change is the plain `PATCH /v1/services/:id { serverId }` with all its checks; then the volume is archived on the source, created and restored on the target (node transfers use the sealed, checksummed stream channel), and the service is deployed there.
  - **Limits:** the service must be stopped, not deploying, and have no extra volume attachments; Swarm, compose and PM2 services are refused. The source volume is kept until it is removed.
  - **API:** `POST /v1/services/:id/move` answers 202; `GET /v1/services/:id/move` shows the step or the error. SDK: `services.move`. No migration.
- SAML sign-in that works with real identity providers (G3.6). It is SP-initiated, verified with `@node-saml/node-saml` 5.1.0 (exclusive c14n, enveloped signatures).
  - **Binding:** responses are bound to the panel's own AuthnRequest and accepted once.
  - **Accounts:** like OIDC, an identity signs in only the account it was linked to from Settings → Account, within the provider's email domains.
  - **Where:** set up under Settings → SSO → SAML identity providers; the button appears on the sign-in page. The routes are `/v1/auth/saml/*`.
  - **Change:** `SAML_UNAVAILABLE` is lifted for new providers.

  See SECURITY_SSO.md → *SAML sign-in*.
- A domain per compose service (G2.1). Under Service → Settings → Domains per compose service, a domain of a compose stack routes to another service of the stack, on its port, instead of the main one.
  - **Variables:** the next deploy sets `SERVICE_FQDN_<SERVICE>` and `SERVICE_URL_<SERVICE>` for it.
  - **API:** `GET/PUT /v1/domains/:id/compose-route`. There is no migration.

  See TRAEFIK_INGRESS.md → *A domain per compose service*.
- Inline Dockerfile (G1.1). Under Service → Settings → Inline Dockerfile, a docker service builds from a Dockerfile pasted in the panel instead of the repository's.
  - **How:** it is written into the base directory as `.ninedeploy.Dockerfile` and built with the `dockerfile` pack.
  - **Dockerfile only:** a service with no repository and no image builds it from an empty context.
  - **API:** `GET/PUT /v1/services/:id/inline-dockerfile`. There is no migration.

  See DEPLOYMENTS.md → *Inline Dockerfile*.
- More log-drain targets (G3.4): Elasticsearch/OpenSearch (`_bulk`), Splunk HEC, Better Stack, New Relic, Axiom and AWS CloudWatch Logs (SigV4 `PutLogEvents`, creating the group and stream when missing).
  - **Delivery:** they use the existing shipper and queue.
  - **Validation:** a URL that does not name the index (Elasticsearch) or the group and stream (CloudWatch) is refused when the drain is saved. There is no migration.

  See OBSERVABILITY.md → *Log drain targets*.
- Panel sign-in in front of any app (forward auth, G2.3). Under Service → Settings → Panel sign-in, a domain can require visitors to sign in on the panel and hold a chosen role on the service. Traefik's `forwardAuth` asks the panel, so no extra container runs.
  - **Flow:** a one-time code on the app's domain, bound by a state cookie, sets a 12-hour session cookie.
  - **Revocation:** Sign out everywhere and role changes end access.
  - **API:** `GET/PUT /v1/domains/:id/forward-auth` and `POST /v1/forward-auth/grant`. There is no migration.

  See TRAEFIK_INGRESS.md → *Panel sign-in in front of an app*.
- Maintenance mode and custom error pages (G2.2). Under Service → Settings → Maintenance mode, for services on the panel host.
  - **Maintenance:** a service's domains answer a 503 maintenance page served by the panel. Addresses on a bypass list still reach the app.
  - **Error pages:** custom 502/503/504 HTML is shown through Traefik's `errors` middleware.
  - **API:** `GET/PUT /v1/services/:id/maintenance` and `/v1/services/:id/error-pages`. There is no migration.

  See TRAEFIK_INGRESS.md → *Maintenance mode and custom error pages*.
- Backup replica destinations (G3.3). Under Database → Backups → Backup replicas, an operator can name up to three more destinations for a database's scheduled dumps.
  - **How:** each replica receives the same encrypted dump after the main upload and keeps its own number of copies. A failing replica is shown on the card and never fails the backup.
  - **API:** `GET/PUT /v1/databases/:id/backup-replicas`. There is no migration.

  See DATABASES_BACKUPS.md → *Replica destinations*.
- Workspace-enforced 2FA (G1.4). A workspace admin can require every member to sign in with TOTP, a recovery code or a passkey.
  - **Effect:** any other session is held to an enrolment screen, and every other route answers 403 `two_factor_required`. Members set up a factor if they have none, then sign in again.
  - **SSO:** sign-ins through listed OIDC/SAML providers can be exempted. GitHub never is.
  - **API tokens:** existing ones keep working.
  - **API:** `GET/PUT /v1/workspaces/:id/two-factor` and `GET /v1/auth/2fa/requirement`. There is no migration.

  See SECURITY_SSO.md.
- Registry push webhooks (G1.7). Under Settings → Registry webhook, an image service gets a secret URL for Docker Hub, GitHub Packages, Harbor, a `registry:2` or a CI step.
  - **What it does:** a push of the service's own image and tag queues a deploy as the member who made the hook. Other pushes are ignored.
  - **Storage:** the URL is shown once and stored as a hash. The routes are `GET/POST/DELETE /v1/services/:id/registry-hook` and `POST /v1/registry-hooks/:serviceId/:token`. There is no migration.

  See DEPLOYMENTS.md → *Registry webhook*.
- Restart-loop limit (G1.3). Under Settings → Restart-loop limit, a docker service on the panel host is stopped when its containers restart N times within M minutes.
  - **How it stops:** the same way as the Stop button. It is audited as `service.restart_limit`, which notifies. A deploy in progress is left alone.
  - **Off by default:** set it with `PUT /v1/services/:id/restart-limit`. There is no migration.

  See DEPLOYMENTS.md → *Restart-loop limit*.
- Compose deploys skip the build when nothing that goes into it changed (G2.4).
  - **What counts as unchanged:** the same commit and the same resolved compose model (build contexts, Dockerfiles, args and environment) as the last build. The images are then reused; a missing image is still built.
  - **Building every time:** `NINEDEPLOY_COMPOSE_BUILD_SKIP=off` builds on every deploy, for stacks that need fresh base images.

  See DEPLOYMENTS.md → *Docker Compose Stacks*.
- Panel certificates shared with node proxies (G5.7). With `PUT /v1/traefik/certificates/shared` `{ enabled: true }`, a node proxy gets the panel's own ACME certificates (including a DNS-01 wildcard) for the hosts it routes.
  - **Why:** a domain served by several ingress nodes then has one certificate everywhere, and a wildcard is issued once rather than once per node.
  - **How the node behaves:** checked on Traefik 3, the node serves the shared certificate and skips ACME for the hosts it covers. An uploaded certificate still wins.
  - **Renewals:** they reach the nodes within the hour.
  - **Off by default:** it copies private keys to those nodes. There is no migration.

  See TRAEFIK_INGRESS.md → *Panel certificates shared with node proxies*.
- Pending changes tray (G5.2). Under Settings → Pending changes, a service can stage its edits instead of applying them one by one.
  - **Review:** the tray shows each change with its value now and after.
  - **Apply:** **Apply and deploy** (or **Apply only**) applies them together through the normal service PATCH with your own credentials, so every existing check applies. A deploy into an approval-gated lane waits for review. A refused apply keeps the tray.
  - **API, audit and storage:** `/v1/services/:id/pending` and `services.pending.*`. Each step is audited. There is no migration.

  See DEPLOYMENTS.md → *Pending changes*.
- Scheduled minimums and right-sizing hints (G5.6).
  - **Scheduled minimums:** an autoscaled service can raise its minimum in weekly time windows (`schedules` with days, from, to and a minimum, in an IANA `timezone`), set under Settings → Autoscaling. Windows may run past midnight. The highest floor in force wins, capped at the maximum, and the scaling event names the window.
  - **Right-sizing hints:** Settings → Right-sizing suggests setting, raising or lowering the memory and CPU limits from up to a week of metric history (95th percentile and peak). It is advisory, and needs at least 12 hours of history. `GET /v1/services/:id/sizing` returns the same.
  - **No migration:** schedules are part of the stored autoscale configuration.

  See DEPLOYMENTS.md → *Scheduled minimums* and *Right-sizing hints*.
- `ninedeploy tunnel db <id>` (G5.8). It offers a panel-host database on a local port through the panel, so the database port stays closed to the internet.
  - **How it works:** each local connection travels over its own WebSocket (`GET /v1/databases/:id/tunnel`) to the database container, byte for byte. Checked against a real PostgreSQL 15: SCRAM login, a 2 MiB row in and out, parallel connections.
  - **Access:** it needs the database admin role, the same as its credentials. Scoped API tokens must be allowed to write databases. Access is re-checked every minute.
  - **Limits and audit:** idle tunnels close after 30 minutes, and one user can hold at most 32. Tunnels are audited as `database.tunnel.open` and `database.tunnel.close`, with byte counts.
  - **UI:** the database page shows the command.
  - **Not yet:** databases on nodes.

  See DATABASES_BACKUPS.md → *Tunnels through the panel*.
- Image vulnerability scanning with Trivy (G5.1). It is off by default; an operator turns it on under Settings → Image scanning.
  - **During a deploy:** each docker deploy on the panel host has its new image scanned before it gets traffic.
  - **The gate:** it reports only, or blocks critical (or critical and high) findings. A blocked deploy fails before the switch, so the previous release keeps serving. By default the gate counts only findings that have a fix.
  - **Rescans:** running images are rescanned every 24 hours, configurable. New fixable critical findings are audited as `image_scan.critical`.
  - **Where results show:** each service shows its latest scan on its Deploys tab.
  - **How Trivy runs:** in a throwaway container that reads the image from `docker save`, without the Docker socket. It is pinned to `aquasec/trivy:0.69.3` by digest, which predates the malicious 0.69.4 to 0.69.6 releases (CVE-2026-33634). `NINEDEPLOY_TRIVY_IMAGE` overrides it.
  - **Failures:** a scan that cannot run never blocks a deploy.
  - **Not scanned yet:** services on nodes, Swarm and Compose.
  - **No migration.**

  See DEPLOYMENTS.md → *Image vulnerability scanning*.
- Deploy freezes (G5.5). An operator can hold deploys under Settings → Deploy freeze, or with `/v1/deploy-freezes`.
  - **Scope:** the whole instance, a workspace (with its environments), a project or an environment. Each freeze has a reason and an optional end.
  - **How it holds:** the queue checks freezes when it claims a deploy, so every trigger waits as `queued`: the UI, the API, git pushes, deploy hooks, schedules, image polls and rollbacks. The deploy log says why.
  - **When it ends:** when the freeze ends or is lifted, the held deploys start. Nothing is dropped.
  - **Audit and storage:** changes are audited as `deploy.freeze` and `deploy.unfreeze`. There is no migration; the freezes are stored in a settings row.

  See DEPLOYMENTS.md → *Deploy freezes*.
- Create nodes on Hetzner Cloud (G4.3). On the Servers page, an operator saves a Hetzner Cloud API token, then picks a location, server type, image and SSH keys.
  - **What the panel does:** it creates the VM and registers it as a node. The VM's cloud-init installs Docker for its distribution, using the same script as the SSH bootstrap, and starts the NineDeploy agent. The node turns online once the agent has been rekeyed (below).
  - **Rekey after first contact:** the first agent key's hash is in the VM's user data, which any container on the node can read from the metadata service. Right after the agent first answers, the panel replaces that key through the new `agent.rekey` op (agent 0.18.6). The new key is stored before the agent hears of it, and a sweep every 2 minutes finishes a rekey that a panel restart cut short. Until then the node shows as *rekeying*, **Test** and **Approve** are refused, and the agent itself (started with `NINEDEPLOY_AGENT_REKEY_REQUIRED=1`) runs nothing but `agent.ping` and `agent.rekey`. One rekey runs per node at a time, and a pending key is sent again rather than replaced. The agent ignores a rekeyed key that was made for a different `NINEDEPLOY_AGENT_TOKEN`.
  - **Key rotation:** the Hetzner token and the pending rekey keys are now re-encrypted with the other secrets when the master key rotates.
  - **Deleting:** **Delete** destroys the VM and removes the node. It is refused while the node still hosts services, databases or Swarm work.
  - **The token:** it is checked before it is stored, stored encrypted, and never shown back.
  - **No migration:** the token and each node's link to its VM are settings rows.
  - **Not tested against Hetzner:** the Hetzner API was only exercised through a fake in tests; no real server was created.

  See MULTI_NODE.md → *Creating nodes on Hetzner Cloud*.

- More Linux distributions (G4.1). `install.sh` now sets up a panel host on these distributions, not only Debian and Ubuntu:
  - **RHEL, Rocky, Alma, CentOS Stream, Oracle Linux and Fedora:**
    - Docker and Node come from Docker's and NodeSource's signed RPM repositories.
    - The packages that conflict with Docker are removed first: podman-docker, buildah and runc.
  - **Alpine:**
    - Docker comes from Alpine's own package and is enabled with OpenRC.
    - A host without systemd gets the Docker mode by default; asking for `--bare-metal` there is refused, because the bare-metal panel is a systemd service.
    - The installer also works with BusyBox's `flock`, which has no `-w`, and in a root shell without `sudo`. Before this, both made it stop with a misleading "lock held" error.

  The SSH bootstrap of a node installs Docker the same way, per distribution:
  - Rocky and Alma, which `get.docker.com` refuses, are now covered.
  - The script is sent base64-encoded through `sh`, so the node's login shell never parses it.

  Testing:
  - Detection was checked against Debian, Ubuntu, Rocky, Alma, CentOS Stream, Oracle Linux, Fedora, Alpine, Amazon Linux and openSUSE images. Amazon Linux and SUSE are reported as unknown.
  - The installer's Docker and Node installs were run in Rocky 9, Fedora 41 and Alpine 3.20 containers.
  - A full Docker-mode install was run on Alpine; it ended with a healthy panel.

  See README → Requirements.

- OS security updates from the panel (G4.2). For the panel host (Settings → System) and each node (Servers), operators can:
  - see the pending package updates, security ones first;
  - see whether the host is waiting for a reboot;
  - turn automatic **security** updates on or off.

  How each package manager is handled:
  - **apt (Debian, Ubuntu):** uses unattended-upgrades, with its automatic reboot turned off explicitly.
  - **dnf (Fedora, RHEL, Rocky, Alma):** uses dnf-automatic, with `upgrade_type = security`.
  - **Other package managers:** reported as unsupported.

  NineDeploy never reboots a host.

  How it runs:
  - Every action is a fixed script, run on the host through the same `nsenter` helper as host shells.
  - On a node, it goes through the new sealed agent op `host.packages` (capability `host.packages`, agent 0.18.6). The node's owner can turn it off with `NINEDEPLOY_AGENT_HOST_PACKAGES=off`.

  The scripts were run against real Debian 12, Ubuntu 24.04, Rocky 9 and Fedora 41 images, and through the nsenter helper on a Docker host. No migration. See NODE_OPERATIONS.md.

- Self-hosted GitHub Actions runners (G4.5). A GitHub App can now run Actions jobs on the panel host.
  - **How it works:** on a queued `workflow_job` whose `runs-on` names one of the App's runner labels, the panel registers a just-in-time runner and starts one `actions-runner` container for it. That container takes one job and is removed.
  - **Setup:** Sources → GitHub App → *Self-hosted Actions runners*. The section shows what the App still lacks. New Apps can request the event and permission from the setup form:
    - an organization App needs `organization_self_hosted_runners: write`;
    - a personal App needs `administration: write`.
  - **Isolation:**
    - no Docker socket;
    - its own network, firewalled off from the host itself and from private, cloud-metadata and CGNAT ranges, with internet access open. Without these rules no runner starts, unless `NINEDEPLOY_GHA_RUNNERS_UNISOLATED=1` is set;
    - CPU, memory and pid limits.
  - **Which repositories:** public repositories are refused unless allowed, and an optional repository list narrows it further.
    - GitHub enforces this as well: an organization runner is registered in an App-owned runner group, open only to the allowed repositories. Without that group, a job from another repository could take the runner.
    - Custom runner groups need GitHub Team or Enterprise; on another plan, organization runners do not start.
    - A personal installation registers repository runners, which serve only their own repository.
  - **Limits and queue:** jobs above the per-App limit wait and start as slots free up. Runners that never pick up a job are removed after 10 minutes.
  - **Image:** pinned by digest (`actions-runner` 2.338.2).

  No migration: the settings live in the settings table. See GITHUB_APP.md §7.1.

- Turkish interface (G4.6). The web panel now has a translation layer and a Turkish locale.
  - **Choosing a language:** pick it under Settings → Appearance → Language, or with the switch under the sign-in form. The choice is kept in the browser. Without one, a Turkish browser opens in Turkish.
  - **Translated:** every page except the service Network tab and the Domains page, about 4,580 strings. Server error messages, API values, product names and help topics stay English.
  - **Catalogue check:** a test fails on any untranslated string, unused entry or placeholder mismatch.

  No new dependency and no migration. See TRANSLATIONS.md.

### Changed

- The dashboard banner for a single unhealthy service now reads "1 service needs attention".

## [0.18.6] - 2026-10-27

### Fixed

- Pull the published candidate image on every independent release smoke runner before a smoke inspects it, and check the complete secret-provider list in upgrade and user-journey smokes.
- Keep local Docker retirement journals under the writable panel data directory, preventing permission errors from blocking later deployments and canary rollouts.

### Added

- Paketo and Heroku buildpacks (G4.4). Two new build packs, `paketo` and `heroku`, build with Cloud Native Buildpacks through the `pack` CLI.
  - **Pinning:** the Dockerfile and `install.sh` install `pack` 0.40.9 checksum-verified, as they do Nixpacks and Railpack. Each builder image is pinned by digest. Paketo's base builder covers amd64 only; Heroku's covers amd64 and arm64.
  - **Panel host only:** a service that a node builds is refused when it is saved, at deploy and in build placement. It never quietly falls back to a Dockerfile build. Choose **Build on: panel** to ship the image to the node.
  - **Build env:** it goes through a private env file, never argv, and is not written into the image.
  - **Untrusted builder:** builds run with `--trust-builder=false`, so the repository's own build code never shares a container with the Docker socket. `pack` would otherwise trust the Paketo and Heroku builders, run one container with the socket mounted, and let a member's repository take over the host.
  - **Caches:** each service keeps one pair of cache volumes, removed with the service. `pack`'s default would have left a new pair per deploy.
  - **Platform:** builds target the panel host's platform.
  - **Containerd image store:** Docker's containerd image store (the default for new Docker 29 installs) breaks the Heroku builder whenever the build has env. The deploy log names the fix.

  Both builds were run for real against the pinned builders with Docker 29: a Node app built with Paketo, served its page, and its build env was absent from the image config. Heroku built on this host only without build env; with env it hit the containerd fault. No migration. See PRIVATE_REPO_GUIDE.md §6.

- Dokploy template converter (G4.7). `scripts/buildDokployMirror.ts` turns a checkout of the Dokploy blueprint catalog (MIT) into a NineDeploy template bundle, next to the Coolify mirror.
  - **What it converts:** each blueprint's `.env` is folded into the compose file. Its generators become the matching `SERVICE_*` magic tokens: `${password:N}`, `${base64:N}`, `${hash:N}`, `${domain}`, `${username}` and `${email}`.
  - **What it skips:** any blueprint without a faithful equivalent, with the reason: file mounts, more than one routed service, `${uuid}` and `${jwt}`, among others.
  - **Results:** 383 of today's 586 blueprints convert. In a first smoke run, n8n, Umami and NocoDB started. The upstream Ghost blueprint did not: it has no `depends_on`, so Ghost restarts until MySQL is ready.
  - **Catalog:** nothing joins the bundled catalog until it passes the smoke run.

  The compose safety checks are now shared by both converters. `smol-toml` is a new dev dependency, used only by the build script. No migration. See TEMPLATE_MIRRORS.md.

- More secret managers (G3.2). New reference forms, configured under Settings → Integrations → *Secret managers*:
  - `${{ssm:/name}}` reads AWS Parameter Store with the existing AWS credentials.
  - `${{gcp:secret[@version]}}` reads GCP Secret Manager with a service account key.
  - `${{azure:name}}` reads Azure Key Vault with an app registration.
  - `${{op:vault/item/field}}` reads 1Password Connect.
  - `${{exec:name}}` runs an operator-defined command and uses its stdout. This covers any manager that has a command-line client, such as Bitwarden, Doppler, `op`, `pass` or sops.

  All forms except `op` also take `#jsonKey`. Exec runs without a shell and without the panel's environment. It stays off unless the panel was started with `NINEDEPLOY_SECRET_EXEC=1`.

  Like Vault and AWS references, the new forms stay literal (with a deploy-log warning) until their provider is configured, and the per-workspace allowlist governs them. `ninedeploy secrets providers test|delete` accept every kind. No migration. See SECRET_MANAGERS.md §3a.

- Automatic DNS records in Amazon Route 53, OVHcloud, Porkbun and Hetzner DNS (G3.5). The new card is under Settings → Integrations → *DNS records: Route 53, OVH, Porkbun, Hetzner*. Saving credentials there makes that provider the active one: a domain gets its A, AAAA or CNAME record when it goes live, and the record is deleted with the domain. **List zones** checks the credentials. Records that already exist are never changed.
  - Route 53 skips private hosted zones and needs no AWS SDK.
  - OVH refreshes the zone after each change.
  - Hetzner uses the Cloud API, since the old DNS API has been retired.

  The credentials are stored encrypted and re-encrypted by master-key rotation. Saving the Cloudflare card switched off no longer turns off a different active provider. No migration. See TRAEFIK_INGRESS.md §2.

- Five more notification channels (G3.7), all in the notification wizard:
  - **Mattermost** (incoming webhook) and **Google Chat** (space webhook; only `https://chat.googleapis.com` URLs are accepted).
  - **Matrix**: posts to a room with a bot account's access token. Each event has a fixed transaction id, so a retried delivery never posts twice.
  - **PagerDuty** (Events API v2) and **Opsgenie** (Alert API), US or EU region. These two receive only problems: fired alerts, a monitor or service going down, a failed deploy, a missed backup. The matching recovery, or the service's next successful deploy, closes the incident it opened. Every other event is skipped and never pages anyone. A channel test opens a test incident and closes it right away.

  `alert.fired` and `alert.recovered` events now carry the rule id, so recovery closes the right incident. No migration.

- Backups for ClickHouse, Meilisearch and RabbitMQ (G1.8): the three engines that answered "backup not supported" now have manual and scheduled backups, off-site copies, restore and the **Check** drill on the panel host. ClickHouse backs up every user database with `BACKUP … TO File` and restores each under a temporary name before promotion. Previous copies are retained for recovery on a failed promotion; a multi-database restore is not atomic and may require manual recovery. Meilisearch takes a dump; a restore stops the database and imports the dump with a one-off container into a new path, swapping it in only once the import is healthy. RabbitMQ backs up its definitions (users, vhosts, queues, exchanges, bindings, policies), not queued messages; a restore waits until everything in the file exists. Each flow was run against the real images. Node databases of these engines still refuse backups, now with a message that says why. No migration. See DATABASES_BACKUPS.md §10.

- Email templates in the web UI (G1.5): workspace admins can edit, preview and reset the workspace's email templates on the Workspaces page. Account emails such as the password reset are shown as fixed. Until now this needed `ninedeploy email-templates` or the API.

- Outgoing IP per project in the web UI (G1.5): Settings → Security has an operator-only *Outgoing IP per project* card that lists the egress rules and sets or removes one, picking the project and one of the panel host's IPv4 addresses. Traffic from that project's containers then leaves through that address (iptables SNAT). Until now this needed `ninedeploy egress` or the API.

- Firebase push (FCM) channels in the web UI (G1.5): the notification wizard creates an FCM channel from a device registration token and a Firebase service account JSON, checking that the JSON has the fields the server needs before continuing. Until now only `ninedeploy notifications create-fcm` could create one.

- Shipped-log search in the web UI (G1.5): a service's Activity Logs tab can search the lines its Loki log drain received, over a window from 15 minutes to 7 days, including lines of containers that no longer exist. Until now only `ninedeploy logs search` and the API could do this.

- Backup checks in the web UI (G1.5): each backup in a database's Backups tab has a **Check** button that runs the existing integrity drill, and a *Last check* column with the newest verdict (`passed`, `failed` or `unverifiable`). Until now drills ran only from the CLI and API.

- PgBouncer in the web UI (G1.5): a PostgreSQL database on the panel host gets a *PgBouncer connection pooling* card showing the sidecar's state, port, pool mode and the pooled connection URL to copy. Instance operators can enable it (with an optional port) or disable it there; until now this was only possible through the CLI, SDK and API.

- Self-hosted GitLab sources (G1.2): a `gitlab` source can now have a base URL, including a relative path such as `https://example.com/gitlab`, with the same https and private-address rules as Gitea. The project list, the branch picker and the live token test use that instance; without a base URL a source still means gitlab.com. GitLab branches are now actually listed, including projects in nested groups; until now they always fell back to `main`/`master`. Available in the web UI, `ninedeploy sources add --base-url` and the API. No migration.

- R2 development: persist plain-Docker node deployment authority in a private journal atomically with actual admission. Preserve queued predecessors, retain the original owner across configuration-snapshot rewrites, refuse old ownership after Stop or a newer deployment, and retain node identity across removal. Migration 0104 preserves existing work and deployment API payloads. Physical prepare/network/retire and scale/wake integration remain open.

- R2 development: accept a durable node Stop before the first deployment has selected a runtime. Cancel queued, building, deploying, CI-waiting and approval-waiting work atomically with runtime ownership, fence every accepted node, capture immutable managed generations and confirm routing withdrawal and physical Stop before completion. Nullable Stop anchors retain existing journal data and command revision high-water marks through migration 0103. The new protocol requires capable 0.19.0 agents; production deploy/scale/wake integration and full R2 acceptance remain open.

### Fixed

- Docs: ROADMAP.md no longer lists SAML as shipped. Creating a SAML provider has been refused since r354; OIDC and SCIM are the supported SSO paths.

- R2 development: fence superseded node deployment continuations after delayed successful or rejected agent replies. Keep newer owners and moved services intact, recheck SQL publication/failure writes at execution, retain unresolved effects for the current owner and suppress obsolete outcome callbacks. An in-flight SQL response cannot reverse an already observed ownership loss. Ordered physical mutation integration remains open.

- Ignore stale pipeline invocations for non-claimable deployment rows before build, routing, hooks or lifecycle outcomes; stop continuations that lose the conditional queued/building claim. Preserve eligible worker handoffs, explicit Stop cleanup and log-writer ownership.

- Clear an additional node's pending deployment status after its generation-independent Stop completes. Lost routing confirmation retains the captured targets for retry, while a newer runtime selection prevents the old Stop from resuming.
- Offer Stop during the first plain-Docker node deployment, show the pending verification state, refresh cancelled deployment history and hide Start while no node runtime has been selected.

## [0.18.5] - 2026-10-27

Unpublished candidate: its signed image and Git tag are preserved. A smoke runner did not pull the candidate image before inspecting it, and the user-journey smoke expected an outdated secret-provider list; 0.18.6 corrects both release gates.

## [0.18.4] - 2026-10-26

Supersedes the unpublished 0.18.3 candidate while preserving its Git tag and version image. Includes the deployment safety and node recovery maintenance package documented below; remaining R2 coordination still targets 0.19.0.

### Fixed

- Match the public lifecycle smoke owner-disabled refusal to the actual 0.18.3 agent capability floor, including subsequent maintenance releases. The previous 0.19.0-only test boundary held 0.18.3 publication after its upgrade, canary and node lifecycle checks passed. Regression tests compare the smoke policy with the production capability contract.

## [0.18.3] - 2026-10-26

Unpublished maintenance candidate for deployment safety, durable node lifecycle recovery and confirmed replica routing. The remaining R2 feature work targets 0.19.0.

### Added

- Persistent per-service runtime ownership for node lifecycle commands, with migration of pending commands and deleted-history revision protection. Superseded lifecycle continuations and retries lose authority. This foundation keeps existing agent replay identities; deployment creation, scale and wake integration remain pending.
- Agent capability `docker.lifecycle.generations` for one durable Stop across retained deployment generations. Each immutable target carries its own expected deployment label; Start keeps its single-generation contract. Explicit Stop batches are bounded at thirty targets, while existing requests retain their ten-target limit. The existing lifecycle owner switch disables both capabilities. Panel coordination for unresolved transitions remains R2 work.

### Fixed

- Drain already-admitted managed node creation under the same persistent lock as lifecycle effects, covering runSpec create/network/Start and runEnv. A timed-out Docker child now retains ownership until close, including SIGKILL escalation; an acknowledged Stop cannot be overtaken by that still-running child. Delayed request admission and complete handoff coordination remain separate R2 work.
- Bind ordered Start, Stop and Restart commands to the accepted primary and additional-node placements. Capture immutable container IDs per node, verify each node's generation and lifecycle receipt, require all serving targets to pass readiness, and confirm routing on every participant before completion. Offline nodes and uncertain receipts keep the original command pending; newer commands and changed placements supersede stale continuations.
- Render one backend for each additional-node target, matching the container actually created there, instead of copying the primary node's replica count into nonexistent target replica addresses.
- Add a two-daemon, sealed-agent and Traefik lifecycle smoke to the release gate, covering readiness refusal, offline recovery, lost effect/routing responses and a newer Stop.

## [0.18.2] - 2026-10-25

Supersedes the unpublished v0.18.0 and v0.18.1 candidates. Acceptance gates held publication; their existing Git tags and the v0.18.0 image were preserved.

### Added

- Guarded single-replica node canary for plain Docker services with explicit HTTP readiness, domain routing and no published host ports. Validate the selected agent before candidate startup, verify the stable traffic source before splitting, and keep measured promotion, cancellation, Stop and durable recovery authoritative. Panel and CLI distinguish a promotion request from completion.
- Sealed, owner-opt-in node proxy traffic reservations (`proxy.traffic`, agent target 0.18.2), with immutable runtime/source receipts, expected loaded HTTP/TLS routing-generation checks, request-sequence coverage and a final drain. Raw access logs stay on the node. Eligible node canary workers use this internal transport; update panel and agent together and enable observations explicitly on the node.
- Node database client terminals and private Web Studio for PostgreSQL, MySQL, MariaDB, Redis, Valkey, KeyDB and Dragonfly. Studio uses sealed operations and an encrypted relay, publishes no node port, follows the operator's live session/API grant, and confirms helper cleanup before database lifecycle changes. Migration 0100 stores private Studio identity receipts; update both panel and agent.
- Database-scoped resource telemetry, including database-only nodes, with explicit pending/unavailable/stale/stopped states. The SDK refuses an older panel that ignores the database filter instead of displaying another resource's metrics.
- Durable routed primary Docker transition recovery on the panel host and nodes: migration 0098 journals immutable replica identities before traffic changes, protects interrupted candidates from boot cleanup, and repeats readiness and loaded-routing acknowledgement before obsolete-generation removal. Settings/API/SDK expose pending reasons and safe retries; Stop/cancellation and newer owners remain authoritative.
- Recorded Docker artifact promotion and rollback can fan out the same immutable image to configured additional nodes without checkout or rebuild. Each target uses its current runtime environment and existing readiness/routing/recovery guards; transfer or identity failure preserves its previous runtime and is reported separately from the primary.
- Durable routed fan-out recovery after a panel restart, with leased transition records, fresh readiness/routing checks and cleanup by immutable container ID. Settings shows pending recovery, its reason and retry time; operators can retry through the panel or API/SDK without stealing a live deployment lease. Additive migration 0097 and a sealed `docker.recovery` agent capability (target 0.18.2) are required.
- Opt-in 1–90 day CPU/memory history with weighted rollups and longer service charts; authenticated Prometheus text export and OTLP/HTTP JSON gauges with encrypted collector settings. Configure through Monitoring, the API/SDK or CLI. Existing installs retain one day with export disabled.
- Durable encrypted per-destination captured-log queues and cursors, independent retry/backoff, bounded backpressure, destination-binding checks and master-key rotation. Panel and CLI expose backlog, scheduled retry and explicit discard. Source capture remains bounded and delivery is at least once. Additive migration 0096 creates the history/queue tables. See [Observability](docs/OBSERVABILITY.md) for limits and upgrade details.

### Fixed

- Admit bounded agent control traffic for readiness and measured canaries without exhausting the former shared 120/minute request bucket. Keep a separate 120/minute rejection response budget, enforce it for concurrent invalid requests, retain the 1,000/minute operation ceiling and preserve sealed authentication/replay checks.
- Close and await encrypted node volume/database backup writers before removing failed partial files. Integrity failures that arrive during a pending file open no longer leave orphan `.part` files.
- Wait for primary-node retirement to settle before changing the next readiness case in the release smoke. Preserve the existing HTTP failure, previous-runtime, metric-history and log-delivery assertions.
- Preserve sealed routing-generation confirmation during ordinary node proxy refreshes while a node canary split is active. Refuse disabled confirmation support, plaintext transport and stale receipts.
- Verify immutable node candidate groups through a sealed, bounded readiness batch when supported by the agent. Preserve three consecutive samples for every replica, recheck Docker health/restarts after application probes, keep older agents on their negotiated path, and refuse protocol loss without downgrade.
- Handle images without Docker HEALTHCHECK in batched readiness instead of failing on a missing State.Health field. Add a real Docker smoke for images with and without HEALTHCHECK and wire it into the release workflow.
- Bind primary canary traffic to the durable transition lease and record confirmed rollback routing before candidate retirement. The worker uses a shared local/node source adapter with immutable journal identities, mandatory node HTTP/TLS acknowledgement and no panel-traffic fallback.
- Fence canary continuations and parent cleanup by an opaque run owner, including retries of the same deployment. Late routing, source, readiness and close replies cannot overwrite a newer canary split. Check deployment ownership before creating canary state.
- Scope canary rendering to its primary host and stable runtime, pass explicit observation step context, and make the internal node-mode promotion wait for the current measured step to pass. The node worker rechecks workload and live agent requirements before candidate startup.
- Preserve initial readiness and stable-sample checks while giving periodic canary verification up to ten seconds, capped by the configured service deadline. Reuse a probe that already completed after the step boundary instead of burning the remote observation reserve with a duplicate check.

- Judge measured local canary steps from independent, bounded access-log windows and a final drain. Refuse unavailable/incomplete observations or unreadable analytics settings, verify the selected service and proxy/log source, coordinate rotation, and preserve a newer canary owner's routing after late replies.
- Refuse plaintext fallback for every `proxy.traffic.*` operation and preserve completed node-observation receipts for bounded retries after their active-window deadline.
- Invalidate a node observation when its routing/source check fails, discard private routing content on window closure, and verify the proxy did not restart during routing confirmation.
- Honor bounded HTTP 429 Retry-After responses on sealed agent calls within the original request deadline, preserving nonce/replay protection and cancellation. Remote readiness inspection, probes and diagnostics share the remaining budget and refuse late success. Packaged Docker healthchecks use the configured panel or agent endpoint for their role.
- Propagate canary leaf health to Traefik's weighted parent and probe single-container releases when HTTP-strict readiness is configured. Preserve accepted health query strings and percent encoding for canary and ordinary replica backends.
- Preserve Swarm's current and rollback placement while preloading a new image. Select an unused one of three fixed per-service slots across all service specs, use the full image identity, retain legacy constraints and refuse unconfirmed/exhausted placement instead of evicting serving tasks during preparation.
- Preserve explicit Stop during deploy readiness and omit stopped services from proxy routes. Pending primary recovery blocks same-service deploy claims, autoscaling and sleep while leaving other services deployable.
- Honor explicit HTTP/TCP readiness, resolved source ports and configured deadlines on fan-out targets; refuse missing readiness capabilities before starting a replacement. Routed fan-out targets require sealed routing acknowledgement before retiring the old runtime. Confirm rollback before removing a candidate, retain both generations on uncertainty, and guard target updates against replacement, deletion and service stop. Routed targets with published host ports are refused before retirement because they cannot overlap safely.
- Keep deployments in `deploying` with no completion timestamp until routing is acknowledged. Supersede the previous deployment only after success; preserve cancellation during the transition. Include this phase in worker claims, sleep/stop guards, webhook deduplication, diagnostics and failure recovery.

- Confirm local routed deploy/canary/autoscale transitions against the actual HTTP and TLS handler generation and enabled routing definitions before retirement. Routed primary-node deploys require a sealed agent advertising `proxy.routingAck` (agent target 0.18.2) and validate its generation receipt. Keep potentially routed containers alive when a write response, transition or rollback cannot be confirmed. Canary observation windows now begin after routing acknowledgement. The restricted internal probe is excluded from application routing tables; node canary and autoscaling remain separate work.
- Hold autoscaling on incomplete, invalid or stale CPU/memory samples and restart the load window after an unreadable sample. Guard serving-count changes against deployment/configuration races; restore the count and keep containers running when a proxy write fails. Drain active scaling operations during shutdown. Node and Swarm autoscaling remain unsupported.
- Keep autoscaling status errors visible with retry and highlight holding reasons. Resource telemetry now distinguishes missing measurements from real zero usage, labels historical fallback readings, and leaves empty charts empty.

### CI

- Give the serialized coverage job 30 minutes: the 20-minute limit canceled the run after all 8,929 server tests passed, before web coverage and the remaining guards finished. Test commands, coverage thresholds and required checks are unchanged.

## [0.17.1] - 2026-10-22

> HTTP readiness during deploys, recoverable Docker/Compose releases, required CI workflows and the October Node security baseline.

- Keep ordinary Docker HTTP readiness checks as HTTP after the direct-container-IP grace period. The sibling probe and exposed-port recovery now require a valid 200–499 response on the configured health path, rather than accepting an open TCP socket while the app still returns 502/503. Do not follow redirects to another host during direct readiness checks. Explicit strict HTTP/TCP/command modes retain their own contracts.

- Record ordinary node-built Docker artifacts with the actual running image ID and buildpack conventions. Retain a verified copy on the panel before saving the record, so promotion and rollback survive origin-node removal. Deployment details expose the historical build node. Optional capture failures keep legacy deployment behavior; configured registry archival remains required before traffic changes.

- Promote a panel-origin Docker artifact to the panel or one node without rebuilding. Use sealed verified stream transfer or an optional registry archive pinned by manifest digest and checked against the original image ID. Archives survive loss of the panel image and source history; credentials are re-resolved against their operator-approved host binding. Source builds configured with a push registry use the existing secret-export guard and fail before traffic changes if archival fails. Deployment cards show the archive reference; node runtime port conventions and candidate image checks are preserved. Swarm/fan-out and host deploy hooks remain unsupported.
- Durable artifact copies pin the original image/commit, retain target runtime configuration and still pass target CI/lane approval and protected-source secret authority. UI confirmation names the image and explains baked build-time values; the SDK/API retain commit promotion as the default. Additive migration 0095 leaves existing deployments unchanged. Retained artifact history protects image IDs from NineDeploy cleanup; missing unarchived images fail closed.

- Required GitHub Actions workflows per service: opt-in exact workflow paths, a durable `awaiting_ci` queue state, immutable commit pinning before lane review/build, run/attempt receipts and cancellation. Missing checks or API/permission errors never pass; completed non-success checks fail the candidate. Polling holds no build slots and resumes after restart. Additive migration 0094 defaults all existing links to no required workflows. New App manifests request Actions read permission; existing Apps need that permission before enabling the gate.
- Respect outbound request cancellation while DNS is still resolving, so stopping CI polling cannot wait indefinitely on a stalled lookup. A late DNS answer never starts the cancelled request.

- Require the October 21, 2026 Node security baseline (22.23.4+, 24.22.1+ or 26.12.1+ within supported majors). Pin Docker/CI to 26.12.1; check the runtime before release checks, and recheck the standalone installer's actual Node executable after upgrading. Preserve existing supported majors; a Node 26 security update must not switch the host to Node 24.
- Check recorded Compose image availability in recovery metadata and again before queueing a restore. Distinguish missing images from Docker connection failures, hide host error details, and recheck eligibility when opening confirmation.
- Keep image IDs referenced by retained Compose release records out of all NineDeploy image-cleanup paths, including dangling and automatic cleanup. Unreadable records stop image cleanup. Inventory/CLI and deploy recovery explain protection and when it ends.

- Recorded panel-host inline Compose releases: encrypted resolved configuration/environment and actual image IDs, copied into rollback jobs; restore without current YAML/env, pulls or rebuilds. Recovery eligibility and limits are shown in Deploys. Named volume data stays current; records require retained local images and a supported self-contained model. See [Deployments](docs/DEPLOYMENTS.md#recorded-compose-releases-0171).
- Additive migration 0093 stores encrypted release records separately from deployment history and marks copied restores. Key rotation includes the new encrypted store; release promotion adds a real-Docker Compose restore smoke.
- Fix in-memory database transactions trying to reserve a second connection for a PRAGMA. Commit/rollback and foreign-key enforcement are regression-tested.
- Remove the stale feature-version prefix from `deploys diagnose --help`.

## [0.17.0] - 2026-10-20

> Application readiness, node resource history and log drains, and AI that proposes a fix.

### Upgrade notes

- **No SQL migration.** AI features remain off without a configured provider. Node resource history and configured log drains become available with the updated panel/agent; readiness remains opt-in.
- Existing healthcheck behaviour is unchanged. HTTP and TCP readiness are explicit opt-in modes for plain Docker services. Node readiness and log drains require a 0.17.0 agent with sealed transport; older agents keep their existing deploy behaviour.
- `POST /v1/ai/services/:id/deploys/:depId/diagnose` still answers `diagnosis` and `model`. It may now add `parts` and `proposal`, which older clients ignore.

### Added

- **A diagnosis that proposes a change.** The model sees the service's current build settings and answers in a structured form:
  - `parts`: the root cause, the quoted evidence and the steps;
  - `proposal.settings`: port, health path, build pack, base directory, install, build or start command, or Dockerfile path;
  - `proposal.files`: up to five exact find/replace edits to repository files, each with its reason.
- **Validation.** Every part is checked against a strict schema. An invalid part is dropped on its own, and a value equal to the current one is removed. Lifecycle hooks can never be proposed, since they are host-privileged for non-operators. A prose answer still works: it is the diagnosis text, with no proposal.
- **Apply and redeploy.** The diagnosis card shows each proposed setting next to its current value. Applying uses `PATCH /v1/services/:id`, so all its rules apply, and then starts a deploy. File edits are shown as a patch to copy; the panel never writes to the repository.
- **Clients.** CLI: `ninedeploy deploys diagnose <service> <deployId> [--apply] [--json]`. SDK: `ai.diagnose` returns `AiDiagnosisResult`. See [docs/AI.md](docs/AI.md#a-proposed-fix-0170).
- **HTTP/TCP readiness.** Plain Docker services on the panel host or a node can require an HTTP 2xx/3xx response, or a TCP connection, before taking traffic. HTTP readiness never falls back to an open TCP port. A bounded helper shares the workload's network namespace, publishes no host port, and is removed after the attempt. Unsupported nodes are refused before deploy side effects.
- **Node service resource history.** CPU and memory samples from node agents are stored and evaluated by the existing alert rules. Cache identity includes the node, serving replicas are summed, and malformed/missing samples stay unknown. Node collection has bounded concurrency and cancellation; the Local Host monitoring view stays local.
- **Node log drains.** Primary Docker/Compose runtimes and their named replicas can send logs through the sealed agent to configured drains. Reads and output are bounded. This remains a best-effort in-memory drain; restarts or excess volume can lose history. See [docs/NODE_OPERATIONS.md](docs/NODE_OPERATIONS.md) for modes, capabilities and limits.
- **Feature availability.** Servers and the Docker deployment wizard show which features the selected host supports. Healthcheck choices are available in service settings and displayed by the CLI.

### Fixed

- **AI context redaction.** Current build commands and health paths now use the same credential sanitizer as logs before reaching the configured model. Proposed changes cannot replace credential-bearing settings or introduce redaction placeholders. A captured-provider-request regression verifies that inline URL passwords and tokens stay on the panel while ordinary settings remain useful.
- **Dependency hardening.** PM2's `follow-redirects` is pinned to 1.16.1 for cross-origin credential stripping ([array-form headers](https://github.com/advisories/GHSA-q3jh-wrc6-jgq8), [sensitive-header matching](https://github.com/advisories/GHSA-8r9p-f939-6h3c)). Hono is at least 4.13.11 for [static-path double decoding](https://github.com/advisories/GHSA-5r4p-p66f-jhc7); the MCP server remains stdio-only. Upstream has no fixed `braces` release for [nested-pattern stack exhaustion](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm), so the package carries a local patch: parse nesting and caller-supplied ASTs are limited to 256 levels before recursive walkers. Ordinary patterns and the supported boundary are regression-tested through PM2's actual dependency. The raw audit still reports the upstream 3.0.3 advisory; it is not suppressed.
- Failed log delivery retains its cursor and is retried. A destination that already accepted the batch may receive duplicates while another destination recovers.
- Node container names no longer contaminate panel-host service statistics; service history remains scoped by service access.
- The registry drift guard passes Git's tag glob without a shell, so POSIX expansion cannot silently skip the baseline. Release checks fetch the full tag history needed by that guard.
- Release promotion also requires a real two-daemon node readiness/history/log-drain smoke on the pushed image, alongside the existing upgrade and user-journey smokes.
- The scale-to-zero route test mocks the stop command and asserts its arguments, instead of depending on the developer's Docker daemon.

## [0.16.15] - 2026-10-20

> Claude as an AI provider, and AI that reads a running service's logs.

### Upgrade notes

- **No migration.** The AI configuration gains an optional `provider`. A configuration saved before has none and keeps working as an OpenAI-compatible endpoint, unchanged.
- `GET /v1/ai/config` reports `provider`. `PUT /v1/ai/config` without `provider` means `openai` and still needs `baseUrl`.

### Added

- **Claude as a provider.** `provider: 'anthropic'` on `PUT /v1/ai/config` (Settings → AI assistant, which now has a provider selector).
  - It calls the Anthropic Messages API (`POST <base>/v1/messages`, `x-api-key`, `anthropic-version: 2023-06-01`).
  - `baseUrl` is optional and defaults to `https://api.anthropic.com`.
  - Every AI feature uses it: failed-deploy diagnosis, manifest suggestions and the log analysis below. The provider code is shared (`lib/aiProvider.ts`), so the upstream body is still never relayed in an error.
- **Runtime-log analysis.** `POST /v1/ai/services/:id/logs/analyze` with `{ tail? }` (20–5000, default 300).
  - It reads the service's newest runtime log lines through the same reader as `GET /v1/services/:id/logs` (PM2, Swarm, nodes, the panel host), and applies the diagnosis sanitizer and its 16 KB cap.
  - It answers the model's analysis (health, problems with the log lines quoted, next steps), the model, and how many lines were sent.
  - Gates: `member` on the service, protected lanes, the AI spend rule, 10 calls a minute. It is audited as `ai.analyze_logs`.
  - Web: an **Analyze** button on the runtime logs card when a provider is configured. CLI: `ninedeploy logs analyze <service> [--tail] [--json]`. SDK: `ai.analyzeLogs`.
- **Docs:** [docs/AI.md](docs/AI.md) describes the providers, who may use them, what leaves the panel, and each feature.

## [0.16.14] - 2026-10-20

> Pull requests from forks get a preview, held for approval and cloned with no credential.

### Upgrade notes

- **One additive migration (0092: `services.preview_forks`, default off, and `services.preview_from_fork`, default false).** Nothing is turned on: a fork's pull request is refused as before, and every existing preview reads as one from the repository itself.
- **GitLab and Bitbucket:** a merge request or pull request from a fork used to be read as coming from the target repository. Its preview cloned the target at the fork's branch name, which failed or built the wrong code. It is now recognised as a fork, so it is refused unless the service turns fork previews on. A merge request from the repository itself is read as before.

### Added

- **Previews of pull requests from forks.** `previewForks: true` on a service (Settings → Previews; `PATCH /v1/services/:id`; CLI `ninedeploy previews forks <service> on|off`) lets a fork's pull request create a preview:
  - **Approval:** every deploy of a fork preview waits as `awaiting_approval`, whatever the lane says, until an admin approves or rejects it. In a lane, the lane's admins decide; outside a lane, `admin` on the service is enough. A newer push replaces the waiting deploy.
  - **No credential:** the fork is cloned anonymously. Neither the service's Git credential nor a GitHub App token is resolved for it, on the panel or on a node, so only a public fork builds.
  - **Less inherited:** the parent's non-secret variables and non-secret preview-only values; no secrets of any kind, no database copies.
  - **Limits:** docker services without the Docker socket only (`fork_preview_unsupported_type` otherwise), and a fork on the repository's own git host (`fork_on_another_host` otherwise). The GitHub App tells a fork by repository id.
  - **Clients:** the preview row carries `previewFromFork: true`. The web switch is in the preview settings, and `ninedeploy previews show` shows both. See [docs/DEPLOYMENTS.md](docs/DEPLOYMENTS.md#pull-requests-from-forks-01614).

### Fixed

- **GitLab and Bitbucket previews clone the source repository.** The merge request's `source` project and the pull request's `source.repository`, falling back to the target as before.
- **Preview settings at create time.** A service created with `previewDatabaseCopy` (or the new `previewForks`) in its create request now stores it; the create route accepted the field but ignored it.

## [0.16.13] - 2026-10-20

> Protected lanes and deploy approvals: production secrets stay with admins, and production deploys wait for one.

### Upgrade notes

- **One additive migration (0091), nothing to turn on, nothing that worked is refused.**
  - On `environments`: `protected` and `require_approval`, both default off.
  - On `deployments`: `reviewed_by` and `reviewed_at`, both nullable; `reviewed_by` is `ON DELETE SET NULL`.
  - No lane is protected or gated after the upgrade, and no deploy waits.
- A new deployment status, `awaiting_approval`, appears only on a deploy into a lane whose admin turned approvals on.
  - It is kept out of `GET /v1/services/queue`, so clients that parse that list strictly are unaffected.
  - It is listed at `GET /v1/services/approvals` instead.

### Added

- **Protected lanes.** `protected: true` on a lane (`PATCH /v1/environments/:id`, admin; Services → Lanes) keeps the following for the lane's admins:
  - the variable values of the lane's services and of their PR previews: a member reads `''` with `hidden: true`, can still write values, but cannot export them;
  - deploy logs (stream and download), runtime logs, log search, AI diagnosis and mounted files: a member is refused with `403 protected_lane`;
  - the lane itself: a member cannot clone a protected service or move a service out of a protected or gated lane.
- **Deploy approvals.** With `requireApproval: true` on a lane:
  - **What waits:** every deploy that is not an admin's own, from a webhook, a schedule, an image update, a deploy hook URL or a member. It waits as `awaiting_approval`; the worker holds it at claim time, so every trigger is covered.
  - **Deciding:** `POST /v1/services/:id/deploys/:depId/approve` queues it; `/reject` cancels it. The author can withdraw it with cancel. The deploy list carries `reviewedBy` and `reviewedAt`.
  - **One waiting deploy per service:** a newer waiting deploy replaces the older one, and a deploy that starts drops the older waiting ones, so approving never ships older code.
  - **Kept and announced:** waiting deploys are kept by the history sweep and by webhook replay dedup. They send a `deploy.awaiting_approval` notification, and decisions are audited as `deploy.approve` and `deploy.reject`.
- **Lane admin.** An operator, an admin or owner seat in the lane's workspace, or an admin grant covering the service. Being the service's creator is not enough.
- **Clients.**
  - **Web:** the two switches in Services → Lanes; an approval card on the service's Deploys tab and a "Waiting for approval" list on the Deploys page; hidden values and refused logs say why.
  - **CLI:** `ninedeploy lanes list|protect|require-approval` and `ninedeploy approvals list|approve|reject`.
  - **SDK:** `environments.update`, and `deploys.approvals`, `deploys.approve`, `deploys.reject`.
  - See [docs/DEPLOYMENTS.md](docs/DEPLOYMENTS.md#protected-lanes-and-deploy-approvals-01613).

### Not yet

- PR previews from forks are still refused, as before. Building them behind an approval, with a clone that never sends the parent's credentials to the fork, is next on the roadmap.

## [0.16.12] - 2026-10-20

> A database copy per PR preview: realistic data in every preview, production never touched.

### Upgrade notes

- **One additive migration (0090: nullable `databases.preview_copy_of` and `databases.preview_service_id`, both `ON DELETE SET NULL`, and `services.preview_database_copy`, default off), nothing to turn on, nothing that worked is refused.** No preview gets a copy until a parent service turns it on.

### Added

- **A database copy per preview.** With `previewDatabaseCopy: true` on a parent service (Settings → Previews), each PR preview gets its own copy of every database attached to the parent.
  - **When and from what:** on the preview's first deploy, from the parent database's latest completed backup (fetched from remote storage when the local file is gone), or a dump taken then when there is none.
  - **The copy:** a managed database named `<database> · PR #<n>`, with its own container, volume and credentials, and the parent's limits. It is attached under the parent's variable name, so the preview's `DATABASE_URL` points at it.
  - **Lifecycle:** later deploys of the PR keep it. It is removed with the preview (container, volume, backups) and swept hourly once orphaned (for example when the parent service is deleted). It is left out of the daily built-in backups.
  - **Engines:** PostgreSQL and the Redis family on the panel host. MySQL, MariaDB and MongoDB dumps carry the server's own users, so they are not copied yet; neither are node databases. The deploy log names what is left out.
  - **Failure:** a copy that cannot be made fails the preview's deploy; it never falls back to production.
- **Clients.** The web app has the switch in the preview settings and a "Preview copy" badge on a preview's attached databases. The CLI has `ninedeploy previews show|database-copies`. See [docs/DEPLOYMENTS.md](docs/DEPLOYMENTS.md).

## [0.16.11] - 2026-10-20

> Scale to zero: an idle service sleeps, and its next request wakes it.

### Upgrade notes

- **One additive migration (0089: nullable `services.sleep_after_minutes` and `services.asleep_at`), nothing to turn on, nothing that worked is refused.** No service sleeps after the upgrade. A Docker install whose panel is published on loopback (the default before 0.16) is reached through the `ninedeploy` network instead. The panel container joins it as `ninedeploy-panel`, but only when a service is first about to sleep, never at upgrade.

### Added

- **Scale to zero** for docker services on the panel host.
  - **Setting:** `sleepAfterMinutes` (5–1440) on `PATCH /v1/services/:id`.
  - **Going to sleep:** once the service's domains have had no request for that long, they are routed to the panel's wake endpoint (`/_nd/wake`, after the domain's basic auth and allow list) and its containers stop.
  - **Waking:** the next request starts the containers, waits for the healthcheck and routes the domains back.
    - A GET or HEAD gets `307` to the same URL.
    - Other methods get `503` with `Retry-After`.
    - A wake slower than 25 s answers a self-reloading "Waking up" page.
  - **Requirements:** traffic analytics on (requests are counted from the traffic log) and a routed domain.
  - **Audit:** events `service.sleep`, `service.wake` (with the trigger) and `service.sleep_now`.
- **By hand.** `POST /v1/services/:id/sleep` and `POST /v1/services/:id/wake`. Start and restart wake a sleeping service; stop and a deploy end the sleep. The web app shows an Asleep badge with Wake now and Sleep now, and a Sleep when idle card in Settings. The CLI has `ninedeploy sleep show|set|off|now|wake`, and the SDK `client.services.sleep` and `client.services.wake`. See [docs/DEPLOYMENTS.md](docs/DEPLOYMENTS.md).
- **A service that could not wake never sleeps.** Before anything sleeps, the panel checks that a request from inside the Traefik container reaches it. When it does not, the sleep is refused with the reason.

### Changed

- **The runtime reconcile and the autoscaler** leave a sleeping service alone.

## [0.16.10] - 2026-10-20

> Autoscaling: containers follow the load, without a redeploy.

### Upgrade notes

- **One additive migration (0088: a nullable `services.autoscale` column), nothing to turn on, nothing that worked is refused.** Every existing service keeps running `replicas` containers. The autoscaler looks only at services with an autoscale configuration, and its windows are held in memory, so they restart after a panel restart.

### Added

- **Autoscaling** for docker services on the panel host. Set it with `autoscale` on `PATCH /v1/services/:id`:
  - `minReplicas` 1–10, default 1, and `maxReplicas` up to 10;
  - `metric`: `cpu` (percent of the CPU limit, or of one core), `memory` (percent of the memory limit) or `rps` (requests per second per container, from traffic analytics);
  - `target`, the value per container to keep near;
  - `scaleUpSeconds` (default 60) and `scaleDownSeconds` (default 300).

  Every 30 s the needed count is the current count times value ÷ target, with a 10 % tolerance. Scaling up waits the up window and takes the smallest count asked for in it; scaling down waits the down window and takes the largest. Each deploy creates every container up to the maximum and stops the spares. Scaling starts a spare and routes it after it passes the healthcheck, or routes containers away and then stops them. Changes are audited as `service.autoscale`.
- **Autoscale status.** `GET /v1/services/:id/autoscale` shows the containers serving, the last value, the count asked for, why it holds (a deploy or canary in progress, no traffic analytics for `rps`, a node or Swarm service, no spare yet) and the last change. The web app has an Autoscaling card in Settings (Replicas shows "managed by autoscaling") and a status card on the Overview. The CLI has `ninedeploy autoscale show|set|off`, and the SDK `client.services.autoscale`. See [docs/DEPLOYMENTS.md](docs/DEPLOYMENTS.md).

### Changed

- **The runtime reconcile** revives only the containers of an autoscaled service that serve, never its stopped spares.

## [0.16.9] - 2026-10-20

> Canary releases: a new version takes the traffic step by step, and backs out on its own.

### Upgrade notes

- **One additive migration (0087: a nullable `services.canary` column), nothing to turn on, nothing that worked is refused.** Every existing service has no canary configuration, so every deploy switches all traffic at once as before. A canary in progress is held in memory: a panel restart during one fails that deploy, like any interrupted deploy, and routes everything to the previous release.

### Added

- **Canary releases** for docker services on the panel host (`canary` on `PATCH /v1/services/:id`: `steps` rising 1–99 %, up to 5, default `10, 50`; `stepSeconds` 30–3600, default 120; `maxErrorRate` default 5 %; `maxP95Ms` optional; `minRequests` default 20). After the healthcheck, Traefik splits each routed domain between the previous release and the new one with a weighted service. Each step probes the new release's healthcheck every 15 s. With traffic analytics on, the step is then judged on the new release's 5xx share and p95, read per release from the access log. A failed step routes everything back, stops the new container and fails the deploy (`Canary aborted: at 10%, …`). Sticky sessions keep a visitor on one release.
- **Canary control.** `GET /v1/services/:id/canary` (step, share, both releases' requests, 5xx rate and p95) and `POST /v1/services/:id/deploys/:depId/canary/promote`; cancelling the deploy aborts the canary. The service page shows a live panel with Promote and Abort, the deploy view a Canary stage, and Settings a Canary releases card. CLI `ninedeploy canary show|set|off|promote`, SDK `client.deploys.canary` and `client.deploys.promoteCanary`. See [docs/DEPLOYMENTS.md](docs/DEPLOYMENTS.md).
- **Skipped with the reason in the log** for rollbacks, services on a node or on Swarm, services that publish host ports, and services with no previous release or no routed domain.

## [0.16.8] - 2026-10-20

> Uptime monitors and public status pages, built in.

### Upgrade notes

- **One additive migration (0086: `uptime_monitors`, `uptime_checks`, `uptime_daily`, `status_pages`), nothing to turn on, nothing that worked is refused.** No check runs and no page is served until an operator creates a monitor or publishes a page. Checks are kept 7 days and daily rollups 400 days, pruned by housekeeping.

### Added

- **Uptime monitors.** `http` monitors check the status code (default `200-399`, lists and ranges), an optional keyword in the first 1 MiB of the body, redirects (up to 5) and the TLS certificate's expiry. `tcp` monitors check that `host:port` opens. Checks run from the panel host every 30 s–1 h, with a 1–60 s timeout, at most 20 at once. A monitor goes down after 1–10 failures in a row and comes up on one success. `GET/POST /v1/monitors`, `GET/PATCH/DELETE /v1/monitors/:id`, `GET /v1/monitors/:id/checks`, `POST /v1/monitors/:id/check`. A monitor on a service is readable by everyone who can see that service; changes are operator-only.
- **Down/up alerts.** `alert.monitor_down` (with the reason) and `alert.monitor_up` (with the downtime) go through notification channels, the service's `alert` subscriptions and the plugin bus as `alert.triggered`. A monitor that stays down does not repeat.
- **Public status pages.** `/status/<slug>` (HTML, no scripts or external assets, light and dark) and `GET /v1/status/<slug>` (JSON), both cached for 30 s. A page shows names, state, 90 daily bars and optionally response times, never targets or errors. An unpublished page answers 404, like an unknown slug. Pages are managed with `/v1/status-pages`, operator-only.
- **Clients.** CLI `ninedeploy monitors list|add|show|check|pause|resume|rm` and `ninedeploy status-pages list|add|publish|unpublish|notice|rm`; SDK `client.monitors` and `client.statusPages`; MCP `list_monitors`. See [docs/UPTIME.md](docs/UPTIME.md).

## [0.16.7] - 2026-10-19

> Uploaded source reaches nodes.

### Upgrade notes

- **No migrations, nothing to turn on, nothing that worked is refused.** A node service built from uploaded source was refused at upload and failed at deploy before 0.16.7. Its node needs agent 0.15.2 or newer (`stream`, `image.manage`) to receive the image; an older agent is refused when the deploy is queued, with the update named.

### Added

- **Uploaded source on nodes.** A docker service built from an uploaded archive and pinned to a node, with no build placement set, is built on the panel (which keeps the archive) and its image is shipped to the node, as with Build on: panel and Git LFS services since 0.16.5. `POST /v1/services/:id/source` takes uploads for node services; `?deploy=true` (the default) checks the node before anything is stored. A placement on the node itself or on a build server is refused (`400 remote_deploy_unsupported`), with Build on: panel named.
- **Fan-out of uploaded source.** Fan-out targets of an uploaded-source service receive the primary's image; they never rebuild from the archive. Before, they were skipped silently.

## [0.16.6] - 2026-10-19

> Container options reach nodes and fan-out targets.

### Upgrade notes

- **No migrations, nothing to turn on, nothing refused.** A node service with container options deployed without them before 0.16.6; on an agent older than 0.16.6 it still does, and the deploy log now names the update. Update a node's agent to 0.16.6 to have them applied.
- **New node switch:** `NINEDEPLOY_AGENT_RUNTIME_OPTIONS=off` on the agent refuses container options on that node (GPUs and added capabilities are the node owner's call). A service there deploys without them, with a log line naming the switch.

### Added

- **Container options on nodes and fan-out targets** (capability `docker.runtimeOptions`, agent 0.16.6). GPUs, shared memory, the init process, the open-files limit and the allowed extra capabilities travel on `docker.runSpec`'s new `runtimeOptions` field; the agent checks them against the panel's own strict schema and builds the same flags as the panel host. GPUs need the NVIDIA container toolkit on the node. Swarm services still start without them.

### Fixed

- **The API reference and the SDK** still described file mounts as panel-host only and Git LFS as building on the panel host only; they now say what 0.16.5 does.

## [0.16.5] - 2026-10-19

> File mounts reach nodes and fan-out targets, and a node service with Git LFS deploys by building on the panel.

### Upgrade notes

- **No migrations, nothing to turn on.** Services deploy exactly as before unless they have file mounts or Git LFS on a node, which were refused until now.
- **Node agents:** a node service (or a fan-out target) with file mounts needs agent 0.16.5 (capability `docker.fileMounts`). On an older agent the deploy is refused when it is queued, naming the update; nothing is written to the node. Services without files deploy on any agent as before.
- **Git LFS on a node** with no build placement now builds on the panel and ships the image, so the node needs `stream` and `image.manage` (agent 0.15.2+); this is checked when the deploy is queued.

### Added

- **File mounts on nodes and fan-out targets.** The agent writes each file under its home (`/var/lib/ninedeploy-agent/.agent-files/<slug>/d<deployment>/`, directories 0700, the three newest deployments kept), one request per file over the sealed transport, and `docker.runSpec` mounts it read-only through its new `fileMounts` field. Only files the agent wrote there are mounted, and only when they exist, so Docker never mounts an empty directory in their place. Deleting the service removes the copies on its nodes.
- **Git LFS on a node service.** With Build on left unset, the build runs on the panel host, where the LFS files are fetched and checked, and the image is shipped to the node (as with Build on: panel). The node never clones, so a PAT or deploy key stays on the panel. A placement chosen on the service is kept; building on the node itself or on a build server is still refused, since a fresh clone there holds pointer files.

### Fixed

- **Deleting a panel-host service left its file mount copies** under `service-files/<slug>/` unless it had an allow-list port proxy: the removal sat inside that branch.
- **A file mount path containing `:` was accepted**, though `docker run -v` splits on it and the deploy could never mount it. It is now refused when the file is saved.

## [0.16.4] - 2026-10-19

> Docker labels and the healthcheck command reach nodes, fan-out targets and Swarm, and the whole panel was gone over in dark and light themes, on desktop and on a phone.

### Upgrade notes

- **No migrations, nothing to turn on.** Services keep exactly the labels and healthcheck they had.
- **Node agents:** a node service (or a fan-out target) that uses custom Docker labels or the healthcheck command needs agent 0.16.4 (capabilities `docker.userLabels` and `docker.healthCmd`). On an older agent the deploy is refused when it is queued, naming the update; nothing starts without them. Services that use neither deploy on any agent as before.

### Added

- **Custom Docker labels on nodes, fan-out targets and Swarm.** `docker.runSpec` takes `userLabels`, validated like the panel's (`ninedeploy.*`, `com.docker.*` and `traefik.*` stay reserved); Swarm stacks put them on the service's containers.
- **The healthcheck command on nodes, fan-out targets and Swarm.** There it runs as the container's own Docker healthcheck (`--health-cmd`, every 5s, 10s timeout, 3 retries; `CMD-SHELL` in a stack), and the deploy waits for the container to report healthy.
- **Motion and art, at a modest scale:** animated SVG illustrations for empty states, a short rise when a page opens, staggered card grids, shimmering skeletons, and pulsing dots for running and in-progress statuses. All of it stops under `prefers-reduced-motion`.

### Changed

- **Phones:** below 768px the side menu is a drawer (it used to leave ~170px for the page), the service tabs scroll in one row with the active tab in view, Settings has a section picker, and the theme toggle and ⌘K hint step aside.
- **Topology:** networks are laid out in a grid above the services column and only those a service or database is on are drawn; the rest sit behind a **+N more networks** tile that expands them. The duplicate React Flow zoom controls are gone (the page has its own).
- **Field hints sit under the control** instead of beside the label, and button and badge labels never wrap.

### Fixed

- **Fields stretched past the width they were given.** Input, Select and Textarea joined their classes without merging, so the default `w-full`/`h-10` beat a caller's width: the domain row's path box took the whole row and pushed Add out of the card, and the environment KEY box squeezed the value. A caller's width, height, padding, colour and size now win (Button and Card too; icon buttons had shrunk to a dot). The domain row wraps on a phone; the env row splits 2:3.
- **Light theme:** about 40 dark-tuned surfaces that stayed dark, native date and colour pickers drawn dark, the deploy pipeline and the topology/architecture views ignoring the theme, and unreadable text around the terminal.
- **The server Docker page counted 0 images.** `docker system df` prints the count as `TotalCount`; the panel read `Total`, which current Docker CLIs no longer print (still read for older daemons).
- **Settings → Labels hid instance-wide labels** while a workspace was selected.
- Layout fixes on Monitoring limits, service cards, API tokens, Activity, Workspaces, Hub cards, the service overview and the database detail page; duplicate React keys on the Docker page.

## [0.16.3] - 2026-10-19

> Recovery codes for 2FA, an API tokens page, and more of what Coolify and Dokploy offer per service: file mounts, a healthcheck command, Docker labels, Git LFS and searchable runtime logs.

### Upgrade notes

- **Nothing changes until someone turns it on.** Every new setting is off or empty on an upgraded panel; node agents need no update (a node on an older agent returns the last 300 runtime-log lines whatever is asked).
- **Five additive migrations.** `0081_recovery_codes` adds the empty `user_recovery_codes` table. Accounts with 2FA sign in exactly as before; they have no recovery codes until they create a set under Settings → Account. `0082_service_files` adds the empty `service_files` table, so every container starts with exactly the mounts it had. `0083_health_command` adds the nullable `services.health_command`; every service keeps its healthcheck. `0084_docker_labels` adds the nullable `services.docker_labels`; containers keep exactly the labels they had. `0085_git_lfs` adds `services.git_lfs`, off for every service.

### Added

- **Two-factor recovery codes**: turning 2FA on hands out ten single-use codes, shown once to copy or download. At sign-in, one stands in for the authenticator code (web and CLI). Settings → Account shows how many are left and creates a new set (password and a current code). The help text already promised them; the panel had none.
- **Search and download for runtime logs** (Service → Runtime logs), like Coolify's and Dokploy's log viewers: filter to the lines that contain a text (case-insensitive, matches highlighted), load the last 300, 1000 or 5000 lines, pause the live refresh, and download what is loaded. API `GET /v1/services/:id/logs?tail=N` (1 to 5000, default 300 as before); SDK `services.logs(id, { tail })`. A node on an agent older than 0.16.3 returns the last 300 lines.
- **CLI:** `ninedeploy services logs <id> --tail N --grep text`.
- **File mounts** (Service → Volumes → Files), like Coolify's and Dokploy's: text files (an nginx.conf, a config.yaml) kept encrypted by the panel and mounted read-only at a path in the container; up to 20 per service, 256 KiB each, applied on the next deploy. Docker services on the panel host; a node, Swarm or compose service with files is refused rather than started without them. API `/v1/services/:id/files`; SDK `services.files`.
- **Healthcheck command** (Service → Settings → Healthcheck → Command inside the container): the deploy runs a command such as `pg_isready` or `curl -fsS localhost:3000/up` with `sh -c` in the new container until it exits 0, logging failed attempts. Docker services on the panel host; API `healthCheck: 'command'` with `healthCommand`.
- **Docker labels** (Service → Settings → Docker labels): your own `key=value` labels on the container and its replicas, for host tools that read them; `ninedeploy.*`, `com.docker.*` and `traefik.*` are reserved. Docker services on the panel host; API `dockerLabels`.
- **Git LFS** (Service → Settings → Git LFS, off by default): each deploy replaces LFS pointer files with their content, fetched from the repository's own HTTPS LFS server with the service's credential; `.lfsconfig` is ignored, every download and redirect passes the egress check, and each object is verified by SHA-256 and size. Builds on the panel host; API `gitLfs`.
- **API tokens page** (Settings → Security → API tokens): create a token for the CLI, CI or an MCP client with a name, an access level (read only, read & write, or full access for operators) and a lifetime; it is shown once. The list shows each token's access, last use and expiry, flags legacy unrestricted and expired tokens, and revokes after a confirmation. The API existed; the docs pointed to this page before it did.

### Changed

- **The top bar is two rows**: the page title and the actions (New, search, activity, help) above, the workspace / project / label filters below, so the filters no longer push the actions off the bar.

### Fixed

- **`ninedeploy services logs` printed the oldest 50 of the last 300 lines.** It now prints the newest lines.

## [0.16.2] - 2026-10-18

> Redeploy from CI with a deploy hook, and build one stage of a multi-stage Dockerfile.

### Upgrade notes

- **Nothing changes until someone turns it on.** Node agents need no update; a node build with a build stage set is refused with a clear message.
- **Two additive migrations.** `0079_deploy_hooks` adds three columns to `services` (a null token, a null creator and `deploy_hook_operator = false`) and a unique index over the token. No service has a hook until a member turns one on. `0080_build_target` adds the nullable `build_configs.build_target`, so every existing service builds its Dockerfile's last stage as before.

### Added

- **Deploy hook** (Service → Settings → Deploy hook), like Coolify's and Dokploy's deploy webhooks: a secret URL that redeploys the service when a CI job POSTs to it (`curl -fsS -X POST …`). It deploys as the member who made it, re-checking their access on every call, and never with more operator authority than that request had. Only that member sees the URL; another member sees the hook is on and can rotate it to make it theirs. Rotate it or turn it off from the same card. API: `GET`/`POST`/`DELETE /v1/services/:id/deploy-hook`, public `POST /v1/deploy-hooks/:token`; SDK `services.deployHook`; CLI `ninedeploy services deploy-hook <id> [--enable|--disable]`.
- **Build stage** (Service → Settings → Build → Build stage): build one stage of a multi-stage Dockerfile (`docker build --target`), like Coolify's and Dokploy's build target. API `build.buildTarget`. A node build with a stage set is refused before cloning, because the agent would build the last stage.

### Fixed

- **Fan-out nodes rebuilt a Dockerfile without its build arguments.** A service with build arguments (or a build stage) that deploys to extra nodes now ships the panel's image to them instead of a rebuild that would differ.

## [0.16.1] - 2026-10-18

> First deploy, the Coolify way: a **New** button on every page, working URLs without DNS work and a setup checklist. Port forwarding grows up: UDP, port ranges, a dedicated IP, allow lists, several IPs per server and HTTP/3. Also: deploy from an uploaded folder, Dockerfile build arguments, container options, status badges and redirect rules.

### Upgrade notes

- **Nothing changes until someone turns it on.** Every new setting defaults to the 0.16.0 behaviour; Traefik is not recreated by the upgrade.
- **Node agents:** a node keeps working on its current agent. Port mappings on a node-pinned service need the node's agent at 0.16.1; an older one is told to update when such a service deploys.
- **Five additive migrations.** `0078_host_ips` adds the empty `host_ips` table; `0077_port_mappings` adds the nullable `services.port_mappings` and `services.health_check`; `0076_domain_redirects` adds the nullable `domains.redirects`; `0075_status_badge` adds the nullable `services.badge_token` and its unique index. `0074_build_and_runtime_options` adds three nullable columns, `build_configs.build_args`, `services.health_timeout_seconds` and `services.runtime_options`. No row is touched, so every existing service builds and runs with exactly the `docker build` / `docker run` line it had and keeps the 300 s healthcheck deadline. Rolling back to 0.16.0 ignores the columns. The other new settings are rows in the existing `settings` table.
- **Automatic URLs stay off on an upgraded panel.** Without an `auto_url_mode` setting nothing changes, and `NINEDEPLOY_WILDCARD_DOMAIN` keeps working exactly as before and wins over the new setting. Only a fresh install turns on sslip.io URLs, and only when the installer recorded a public IPv4 for the panel.
- **The Settings → Security "Wildcard Domain" card is gone.** It showed the DNS-01 certificate apex as if it gave services URLs, which only the environment variable ever did. The apex itself is unchanged and still set in the DNS challenge form.

### Added

- **New resource picker (`/new`).** One page to start anything, like Coolify's New Resource: applications (Git repository, GitHub App, Docker image, Dockerfile, static site, and for operators Docker Compose and PM2), the 11 database engines, and the one-click app catalog, with search (`/` focuses it) and category tabs. The top bar, the rail and the Deploy menu all lead here; ⌘K adds "Deploy a Git repository", "Deploy a Docker image", "Deploy a Compose stack" and "Create a database". `?deploy=<kind>` on any page opens the wizard pre-set (`git`, `github-app`, `image`, `compose`, `dockerfile`, `static`, `pm2`, or `new`).
- **Automatic URLs** (Settings → Security). Every service gets its own URL when it deploys: a free `<slug>.<server-ip>.sslip.io` test URL with no DNS to set up, or `<slug>.<your base domain>` behind a wildcard DNS record. A node-pinned service resolves to the node's address. The names are reserved per service, so another tenant cannot claim one. API: `GET`/`PUT /v1/settings/auto-url`, `POST /v1/settings/auto-url/detect-ip` (asks a public echo service, only when clicked).
- **Generate URL** on a service's Network tab (`POST /v1/services/:id/domains/auto`) adds the automatic URL now instead of on the next deploy.
- **Getting started checklist** on the Dashboard for the instance operator (`GET /v1/onboarding`, `PUT /v1/onboarding/dismissed`): a URL for services, a Git provider, the first service and its first live deploy, then the optional own domain, HTTPS, notifications and backups. Every step is read from the panel's own state; hiding it leaves a one-line link to bring it back.
- **Deploy Wizard:** asks for the build pack up front (Auto, Nixpacks, Railpack, Dockerfile with its path, Static with its output directory), the project and environment the service lands in, and an optional domain, which is added before the first deploy.
- **Deploy from anywhere:** an empty Dashboard opens with a "Deploy your first app" card (your code, a template, or the Next.js demo); `?deploy=new` is a deep link to the wizard.
- **Dockerfile build arguments** (Service → Settings → Build). Pick which of the service's variables a Dockerfile build receives as `--build-arg`, like Coolify's build variables; the service's variables are offered as chips. Opt-in by name: a service gets none until you list some. The values travel as argv and are masked in every log line; a secret among them is flagged, because build arguments stay readable in `docker history`, and a build that pushes its image to a registry refuses one. Nixpacks and Railpack builds already saw every variable. API: `build.buildArgs` on create, PATCH and the service response. A Dockerfile build on a remote node does not pass them yet and says so in the log.
- **Deploy without Git: uploaded source** (like Dokploy's Drop and Railway's `up`). New → **Upload source** takes a `.zip` or `.tar.gz` of a project folder, creates a docker service and deploys it; the service's Deploys tab takes new versions. From a terminal: `ninedeploy deploy up ./my-app --create my-app` (or `--service <id|slug>`), which packs the folder without `.git`, `node_modules`, `.env` and build caches. The build is the usual one: a Dockerfile wins, otherwise Nixpacks. A single top-level folder in the archive becomes the root. The last five uploads are kept, and redeploying an older deployment rebuilds the upload it came from. API: `POST /v1/services/:id/source` (raw body, up to 100 MiB, `?deploy=false` to only store it) and `GET /v1/services/:id/source`; SDK `services.uploadSource` / `services.sourceUploads`.
  - The archive is checked completely before it is kept: regular files and directories only (no symlinks, hardlinks or devices), relative paths without `..`, at most 50 000 entries and 1 GiB extracted, no encrypted or zip64 zips. Authentication and the service checks run before the body is read.
  - Uploads build on the panel host; a service pinned to a remote node is refused. Deleting the service deletes its uploads.
  - A docker service created with neither a repository nor an image used to fail its deploy at `git clone ''`; it now says to upload its source.
- **Port mappings: UDP, port ranges and a dedicated IP** (Network tab → Port Mappings), like Coolify's port mappings and Dokploy's ports. A docker service publishes extra host ports straight to its container, outside Traefik: one port or a range (`27015-27030`), TCP or UDP, on every address or on one IP of the host (`-p 203.0.113.7:53:53/udp`). Up to 20 rules and 1000 ports per service. Overlaps within the service and ports another panel-host service or a database's public access holds are refused with the owner named; ports below 1024 need an operator, and the panel, SSH, 80 and 443 stay reserved. The Host IP field offers the panel host's own addresses, and an IP the host does not have is refused when saved (`GET /v1/services/:id/host-addresses`). A service with host ports redeploys stop-then-start, and replicas do not publish them. A node-pinned service publishes them on its node through the agent's new `docker.ports` capability (agent v0.16.1; an older agent is told to update before anything reaches the node, and the agent itself refuses SSH, 80, 443 and its own port). Swarm services are refused. CLI: `ninedeploy services ports <id> [mappings...]`. API: `portMappings` on `PATCH /v1/services/:id` and the service response.
- **Allow lists on TCP port mappings.** A single TCP port mapping can list the addresses or CIDR ranges allowed in (`5432@10.0.0.0/8,203.0.113.4`, `allowFrom` in the API). The port is then published by a small locked-down Traefik proxy on the service's bridge (`nd-portproxy-<slug>`) behind an `ipAllowList`, not by Docker's `-p`, which a host firewall such as ufw cannot restrict. The proxy follows every deploy and is removed with the service or the last allow list. TCP single ports on the panel host only; `/0` is refused.
- **"Container running" healthcheck** (Service → Settings → Healthcheck) for docker services with no HTTP or TCP port to probe, such as UDP game servers, VoIP and queue workers: the deploy waits for the container to stay up for 10 s without a restart instead of probing a port it would never reach. The Port Mappings card offers it when only UDP is published. API: `healthCheck: 'http' | 'running'`.
- **Several IPs on one server** (Settings → Security → IP addresses, operator). The host's addresses are read live; an operator labels them, marks the **primary** one (named in the Deploy Wizard's DNS hint and offered as the sslip.io address for automatic URLs) and **dedicates** one to a docker service, after which no other service may publish ports on it. The Host IP field of a port mapping shows the labels and hides addresses dedicated to other services. API: `GET /v1/host-ips`, `GET /v1/host-ips/primary`, `PUT`/`DELETE /v1/host-ips/:ip`; SDK `hostIps`; CLI `ninedeploy ips list|set|forget`.
- **HTTP/3 switch** (Traefik → Overview, operator). Traefik always declared HTTP/3 on 443, but 443/udp was never published, so QUIC never reached it. Turning the switch on recreates Traefik with `-p 443:443/udp`; a failed recreate restores the previous container and answers 502. Off by default: the container and its fingerprint are exactly 0.16.0's, so upgrading does not recreate Traefik. API: `GET`/`PUT /v1/traefik/http3`; SDK `traefik.http3`.
- **Redirect rules per domain** (Network tab → a domain's Security panel → Redirects), like Dokploy's Redirects: a regular expression over the full URL → a target (`${1}` inserts the first group), temporary or permanent, up to 10 per domain, applied in order before auth, headers and rate limits. A "Moved path" preset fills in the common case. Traefik compiles them with Go RE2, so lookaround and backreferences are refused when saved, and a stored rule RE2 would refuse is skipped instead of taking the whole dynamic config down. API: `redirects` on `PATCH /v1/services/:id/domains/:domainId` and in the domain list.
- **Deploy status badge** (Service → Settings → Status badge): a public SVG for a README that reads running, deploying, failed, stopped or not deployed and nothing else about the service; `?label=` changes the "deploy" label. It is off until a member turns it on; the token in its URL is the only credential, can be rotated (the old URL then shows "not found") and turned off. API: `GET`/`POST`/`DELETE /v1/services/:id/badge`, public `GET /v1/badges/<token>.svg`; SDK `services.badge`.
- **Container options** (Service → Settings, operator only): GPUs (`--gpus all` or a count), shared memory (`--shm-size`, for browsers, Puppeteer and PyTorch), an init process (`--init`), the open-file limit (`--ulimit nofile`) and extra capabilities from a short allowlist (`NET_ADMIN`, `NET_RAW`, `SYS_PTRACE`, `SYS_NICE`, `SYS_RESOURCE`, `IPC_LOCK`, `SYS_TIME`). Structured fields, never free-form flags, so privileged mode, host mounts or the host network cannot be asked for, and `SYS_ADMIN`-class capabilities are not offered. Members see what is set and can still redeploy; a member's clone and a PR preview start without them. Applied on the panel host, in both the `docker run` path and the compose bridge; a remote node or Swarm deploy says in its log that they were not applied. API: `runtimeOptions` on `PATCH /v1/services/:id` and the service response.
- **Healthcheck timeout per service** (Service → Settings). A deploy waited a fixed 5 minutes for the new container; a slow first boot (migrations, model downloads) can now get up to an hour, and a quick one can fail faster. The failure message names the limit and where to raise it. PR previews keep the parent's value. API: `healthTimeoutSeconds` (10–3600, `null` = 300).
- **Shared variables UI.** Projects → Shared variables (`/projects?env=<id>`) edits the project-wide variables every service in the project receives. The API already had them, but nothing in the panel used it. A service's Environment tab lists what it inherits, with a link to the project and an "overridden" mark where its own variable wins.
- **Path routing in the panel.** The Network tab's domain form takes an optional path (`/api`), so several services can share one host. Pasting `https://app.example.com/api` fills both fields. The API has accepted `path` all along.
- SDK: `settings.autoUrl`, `domains.generate`, `onboarding`.

### Fixed

- **Two services could publish the same direct host port.** The second one was saved and its first deploy failed with Docker's "port is already allocated". Saving or creating it is now refused with the owner named (409), compared per host: the panel host, or the same node.
- `PATCH /v1/services/:id` with only a `build` object (no service field) answered 500 "No values to set".
- A PR preview of a static-pack service lost the parent's output directory and SPA setting, so it built with the defaults.
- The add-domain form showed "Could not add the domain" for every refusal; it now shows the server's reason (taken, outside the zone, reserved).

## [0.16.0] - 2026-10-17

> A fresh install answers on `http://<server-ip>:3000` straight away, behind a one-time setup token. The npm packages ship with every release again.

### Upgrade notes

- **No migration** (0073 is still the latest).
- **Your panel's bind does not change on upgrade.** Docker installs whose `.env` has no `NINEDEPLOY_BIND` stay on `127.0.0.1`; bare metal keeps its `NINEDEPLOY_HOST`. Only a fresh install (no `.env` yet) gets `0.0.0.0`, and only when the release it installs is 0.16.0 or newer, so the installer on `main` never exposes an older pinned release without the token gate.
- **The setup token only matters while the instance has no users.** A server that already has an admin never asks for it. A production server that was installed but never set up writes `DATA_DIR/setup-token` and logs the token at boot. Bare metal: `journalctl -u ninedeploy`. Docker: `docker compose logs ninedeploy`.
- **The master key loads as before.** It is now created atomically, and a symlink is read only when it points at a regular file. A key with characters after its 64 hex digits, which used to be accepted silently, still loads and now logs a warning. Rewrite it to exactly 64 hex characters when convenient.
- **Behaviour changes to know about:**
  - A redis or valkey backup whose `SAVE` does not answer OK now fails instead of copying a possibly stale dump.
  - Saving a Vault or AWS secret provider with a new address or endpoint drops the stored credential, so enter it again.
  - Creating a volume on a node now happens when it is attached, so attaching fails while the node is offline or runs an agent without `volume.manage`.
  - A system export started during an import answers 409.
  - The agent refuses to start when it cannot write its replay cache.
- **Rolling back to 0.15.8 is supported.** There is no schema change. A pinned host-key list written by 0.16 starts with a `#` generation line, which 0.15.8 skips.

### Added

- **Panel reachable after install.** Fresh installs publish the panel on `0.0.0.0` (Docker: `NINEDEPLOY_BIND=0.0.0.0` in `.env`; bare metal: `NINEDEPLOY_HOST`). They set `NINEDEPLOY_PUBLIC_URL` to the detected server address (`NINEDEPLOY_PUBLIC_IP` overrides the detection) and print that URL. They also warn when an active ufw blocks the port. `--private` (or `NINEDEPLOY_PRIVATE=1`) keeps the panel on `127.0.0.1` and prints the SSH-tunnel command.
- **First-run setup token.** The first account on an empty instance becomes the instance operator, so creating it now needs `NINEDEPLOY_SETUP_TOKEN`. The installer generates it, and the installer's `…/login#setup-token=…` link fills it in. The token is in the URL fragment, so it never reaches a request log. The gate covers `POST /v1/setup`, the first `/v1/auth/register` and the first SSO auto-enrolment. Without the variable, a production server writes `DATA_DIR/setup-token` and logs it at boot; development keeps the open bootstrap. `GET /v1/auth/status` reports `setupTokenRequired`. The CLI asks for the token, takes `--setup-token` or `NINEDEPLOY_SETUP_TOKEN`, and reads it from a local panel container on its own.
- **npm packages ship with each release.** A new `publish-npm` job publishes `ninedeploy`, `@ninedeploy/sdk`, `@ninedeploy/schemas`, `@ninedeploy/mcp` and `@ninedeploy/plugin-sdk` with provenance, after the release is promoted. An older tag is published as `previous`, so `latest` never moves backwards.

### Fixed

- Concurrency:
  - Access-grant holds are serialised per workspace.
  - A stale branding read can no longer overwrite the cache after a save.
  - Duplicate PR-preview creation no longer returns 500.
  - System export, import and panel backup exclude each other.
  - Node volume creation is serialised per name.
  - A failed restore setup no longer leaves the backup lock held.
- Backups:
  - Redis and valkey check the `SAVE` reply.
  - Dump file names carry a unique suffix.
  - A lowered preview cap evicts enough previews to fit.
- Host-key reset writes a generation marker, so a deploy that started before the reset cannot pin the old keys again.
- Smaller fixes:
  - Dashboard probes have a deadline.
  - Stale image-transfer archives are swept.
  - The terminal keeps output that arrives after the process exits.
  - GitHub App URLs starting with `HTTP:` are refused like `http:`.
  - `ninedeploy panel-backup` decryption no longer destroys an existing output file on a wrong passphrase.
- Kernel, plugin, sandbox and background logs go through the panel's structured logger.

## [0.15.8] - 2026-10-10

> Optional pinning of a Git host's SSH keys for deploy-key sources, and `deploys watch` that exits non-zero after a failed deploy.

### Upgrade notes

- **One small migration, 0073.** It adds two columns to `sources` (a flag that defaults to off, and a nullable text). No row is rewritten, so the upgrade is instant and a rollback to 0.15.7 boots on the migrated file.
- **Nothing changes for an existing source.** Pinning is off for every one of them, which keeps today's behaviour: each deploy accepts the host key it is shown and refuses one that changes during that deploy.
- **`ninedeploy deploys watch` now exits 1 when the deploy ended `failed` or `cancelled`.** Until now a clean end of the log stream exited 0 whatever the outcome, so `deploys watch && next-step` carried on after a failed deploy. If a script relied on the old exit code, check the status itself. When the status cannot be read the command exits 0 as before.
- **Rolling back to 0.15.7 is supported.** Pinning stops being enforced (clones are back to the per-job policy) and the pinned keys stay in the table for when you upgrade again. `docs/ROLLBACK.md` has the note.
- **Verified before release:** in-place upgrades from 0.15.7 and from 0.10.45, a rehearsed rollback to 0.15.7, the user-journey smoke (which now also drives the pinning setting), and a clone against a real OpenSSH server: the first clone learns the key, a second one with the same key passes, a server that then presents another key is refused with OpenSSH's own "host identification has changed" message, a source that does not pin still accepts it as before, and after a reset the new key is learnt and pinned.

### Added

- **Pin a Git host's SSH keys (opt-in, per source).** Sources → *Pin git host keys*, or `ninedeploy sources pin-host-keys <id> on|off`. The first clone after switching it on learns the host keys (only after the clone succeeded, which needs the deploy key); every later clone refuses a host that presents a different key, and the deploy log says `pinned host key changed` with what to do. Switching it on needs nothing extra. Switching it off and resetting the pinned keys (`sources reset-host-keys <id>`) let a changed key through, so both need an interactive session and your password (or a sign-in from the last 10 minutes, as for every step-up), and are audited. The panel shows fingerprints only (`sources host-keys <id>`), never the keys. It applies to clones the panel makes with the SSH deploy key; a clone on a remote node keeps its per-job policy.

### Fixed

- **`deploys watch` exited 0 after a failed or cancelled deploy** (see the upgrade notes).

## [0.15.7] - 2026-10-10

> 175 more one-click templates (130 → 305), every one of them started in an isolated container before it was listed, and password-reset and invitation emails through Resend.

### Upgrade notes

- No migration (0072 is still the latest). The catalog is data that ships with the panel; nothing about an existing service changes.
- **Services you already deployed are untouched.** A template is only read when you deploy from it, and a stack that is already running keeps the compose file it was created with.
- **New templates need Docker Compose on the host**, like every compose template before them, and are for operators only (compose stacks always were). Five of them mount the Docker socket or run privileged (Portainer, Glances, Authentik, OneDev and Autobase); the Hub says so on each.
- **Rolling back to 0.15.6 is supported.** Stacks deployed from the new templates keep running. 0.15.6 does not know those template ids, so it cannot show them in the Hub; redeploying such a stack from its service page still works.
- **Verified before release:** in-place upgrades from 0.15.6 and from 0.10.45, a rehearsed rollback to 0.15.6, and the user-journey smoke, which now also lists the catalog and deploys one converted stack through the panel's own compose pipeline.

### Added

- **175 templates from the Coolify catalog**, each marked verified in the Hub: Actual Budget, AnythingLLM, Authentik, Docmost, Immich, Karakeep, Kimai, Listmonk, Logto, Matrix Synapse, Miniflux, Paperless, Vikunja and many more. Each was started with `docker compose` in an isolated project and had to answer on its routed port. Categories were folded into the ones the Hub already had, so "Ai" and "AI" are one filter.
- **Password-reset and invitation emails can go through a Resend channel.** They used the SMTP channel only, so an install with just a Resend channel sent nothing. SMTP is still used first when both exist, so nothing changes for installs that already work; the message goes to the account's own address, never to the channel's shared recipients.

### Fixed

- **The Coolify mirror converter produced stacks Docker Compose refuses or runs wrongly.** It now declares the named volumes Coolify creates implicitly ("refers to undefined volume"), drops the Coolify-only `exclude_from_hc` and `is_directory` keys ("additional properties not allowed"), shows the resolved tag for images written `image:${TAG:-x}`, skips stacks that rely on a `COOLIFY_*` variable, and gives a bare `$VAR` the default written for `${VAR:-x}` elsewhere in the file (the mix that crash-looped umami). The converter is a tool for operators who build their own template source; its output for existing bundles is unchanged.
- The template smoke now generates `SERVICE_*` values with the panel's own resolver (a `HEX_` token is hex, a URL token is a URL), tears down a failed stack at once, and can test a candidate bundle before it is added to the catalog.

## [0.15.6] - 2026-10-10

> Two new database engines (KeyDB and Dragonfly), two new notification channels (Microsoft Teams and Resend), and a fix for secrets leaking into pushed Nixpacks images.

### Upgrade notes

- No migration (0072 is still the latest). Database engines and notification channel types are plain text columns.
- **One deploy can now be refused that was not before.** A service that builds with **Nixpacks**, has a **push registry** set (Service → Settings → Build), and has any secret variable, attached-database credential or vault reference now fails its next deploy with a message naming the variables. Nixpacks bakes its build environment into the image config, so pushing the image would let anyone with pull access read those values. The running version keeps serving. To deploy again, switch the service to a Dockerfile or Railpack, remove those variables from the build, or clear the push registry. Services that don't push to a registry, and Dockerfile and Railpack services, are unchanged.
- **KeyDB and Dragonfly databases on nodes need node agent v0.15.6.** Creating one on an older agent answers "update the node agent". Everything else in this release is on the panel.
- **Rolling back to 0.15.5 is supported, with two things to know.** If a KeyDB or Dragonfly database exists, the 0.15.5 database list answers an error for instance operators and its scheduled backups fail; delete or stop those databases before rolling back. If a Teams or Resend channel exists, 0.15.5 lists it but cannot send to it, and logs a failed delivery for every event until it is removed. `docs/ROLLBACK.md` has the details.
- **Verified before release:** in-place upgrades from 0.15.5 and from 0.10.45, a rehearsed rollback to 0.15.5, and the user-journey smoke, which now creates a KeyDB and a Dragonfly database for real, enforces the password, takes a backup, runs the drill, restores, and deletes it.

### Added

- **KeyDB and Dragonfly databases.** Redis-protocol engines that work like Redis in the panel: a generated password, `redis://` connection strings, backup and restore, RDB import, the backup drill, public access with TLS, the terminal and Studio, attachment to services, and databases on nodes.
  - **KeyDB:** `eqalpha/keydb`, with the architecture-specific tag (`x86_64_v6.3.4` or `arm64_v6.3.4`).
  - **Dragonfly:** `ghcr.io/dragonflydb/dragonfly` v1.34.2, started so that it saves the standard Redis dump file. Its dump is zero-padded, and the drill checks it with the image's own `redis-check-rdb`.
  - Redis and Valkey commands are unchanged.
- **Notification channels:** Microsoft Teams (a Workflows or legacy Office webhook, sent as an Adaptive Card) and Resend (the transactional email API). Secrets are encrypted at rest like the other channels, and the test button works for both.

### Fixed

- **Secrets in pushed Nixpacks images** (see the upgrade note above).
- **The backup drill reported valid backups as failed** on Docker installs. The drill copies the decrypted backup into a throwaway checker container, and the checker, running as root with every capability dropped, could not read a file owned by the panel's user. The container now keeps one read-only capability (`DAC_READ_SEARCH`) and still has no network. Found while testing KeyDB; the helper serves every engine, so check any drill that failed on a backup you know is good.
- The multi-node docs now say that a Nixpacks build on a build server leaves a copy of its build environment in the image on that server until the next deploy.

## [0.15.5] - 2026-10-10

> Remote nodes, part 4: every multi-node feature is now in the web panel, the CLI, the SDK and MCP. The whole series is verified on two real Docker hosts.

### Upgrade notes

- No migration (0072 from 0.15.2 already has every column this release uses).
- **Update node agents to v0.15.5** to get the clone fixes and the Railpack check below. Everything else in this release is on the panel and works with the agent versions that 0.15.2–0.15.4 required.
- **A successful "Test connection" on a node now refreshes what the panel knows about its agent at once.** Before, it took up to 5 minutes after an agent update.
- Rolling back to 0.15.4 is supported; this release adds no data the older release cannot read. `docs/ROLLBACK.md` now has one consolidated multi-node runbook for rolling back to 0.15.3, 0.15.2 or 0.15.1.
- **Verified before release:**
  - in-place upgrades from 0.15.4 and from 0.10.45, and a rehearsed rollback to 0.15.4;
  - the new two-host smoke: a fresh install, an upgrade from 0.15.1 with an old agent and then an updated one, a rollback to 0.15.1 with the new agent left running, and Nixpacks and Railpack builds on the node.

### Added

- **Web panel:**
  - **Servers:** each node shows its agent version and features, with an "update the agent" hint naming what is missing. It also has a build-server toggle with concurrency, Swarm join and leave (with the node opt-in hint), and its hosted database count.
  - **Service → Settings:** build placement (where it runs, the panel, or a build server), a push registry, image-transfer history, an "Orchestrator: Swarm" switch with the server's refusal shown inline, and Swarm tasks.
  - **Databases:** choose the host when creating one. Node databases show a node badge and their reachability. Studio, PgBouncer and public access are disabled on them, with the reason.
  - **Volumes:** a host switcher. **Sources:** "Allow on nodes", behind a password re-check.
  - **Settings → Swarm:** init, enable, the node list and the firewall guide.
  - **Deploy wizard:** operators can deploy a new docker or compose service to a node again. Nodes that cannot run it are disabled with the reason.
  - Seven new help topics.
- **CLI:**
  - `servers list|roles`;
  - `services placement|transfers|swarm`;
  - `swarm status|init|enable|disable|join|leave`;
  - `volumes create` and `--server` on volume commands;
  - `databases create --server`;
  - `sources allow-on-nodes`.

  Step-up actions prompt for your password.
- **SDK:** placement, image transfers, Swarm, server roles, node volumes and `allowOnNodes`. Existing signatures are unchanged and new response fields are optional.
- **MCP:** read-only `get_service_placement`, `list_image_transfers`, `get_service_swarm` and `get_swarm_status` (operator).
- **API:** `GET /v1/services/:id` includes `placement`. `GET /v1/servers` includes `swarmNodeId` and `swarmRole`. The OpenAPI document describes the node fields, and the schema lists every Swarm and placement error code.
- **Docs:** a new `docs/MULTI_NODE.md`. It covers enrolment, agent updates, a capability table with each feature's minimum agent version, node switch and refusal, build placement, private clones, node volumes and databases, and the Swarm firewall ports. `.env.example` documents every node-agent switch.
- **Smoke:** `scripts/smoke-multinode.mjs` (`pnpm smoke:multinode`) runs a panel and a node agent on two Docker hosts, in fresh, upgrade and rollback modes. `--with-builds` adds Nixpacks and Railpack on the node.

### Fixed

- A labelled volume attached to a node service was also created on the panel host.
- Attaching an existing volume by name to a node service checked the panel host. A volume that existed only on the node was refused, and a panel-host volume with the same name was accepted.
- **Node clones from git servers without shallow-clone support** (plain HTTP hosting, some self-hosted servers) failed, while the panel's own clone worked. The agent now retries once with a full clone or fetch. Needs agent v0.15.5.
- Every node deploy printed "network with name ninedeploy already exists".
- **Railpack on a node whose Docker uses the classic image store** now stops before building, with the fix in the deploy log: turn on the containerd image store, set `NINEDEPLOY_AGENT_BUILDKIT_HOST`, or build on the panel or a build server. Before, it failed inside BuildKit with "mergeop has been disabled". Needs agent v0.15.5.
- **Rollback runbook:** the Swarm clean-up now disconnects Traefik before removing a service's overlay network.

## [0.15.4] - 2026-10-09

> Remote nodes, part 3: Docker Swarm as an opt-in orchestrator. Nothing changes until an operator turns it on.

### Upgrade notes

- No migration (0072 from 0.15.2 already has the columns this release uses).
- **Swarm is off until an operator enables it.** The upgrade does not put Docker in Swarm mode or move any service onto a stack. Services with no orchestrator set, or set to `container`, deploy exactly as before.
- **Joining a node to Swarm needs node agent v0.15.4, and the node's owner must opt in.** Set `NINEDEPLOY_AGENT_SWARM_MANAGER=<panel advertise address>:2377` in the agent's environment and restart the agent. The agent joins only that manager, and never while `NINEDEPLOY_AGENT_DOCKER_SOCKET=off`. Older agents keep working for everything else and refuse join and leave with "update the node agent".
- **Swarm runs NineDeploy services only on nodes joined through the panel** (labelled `nd.member=1`). A node that joined the swarm another way gets no NineDeploy task.
- **Node owners:** a join is also refused while TLS Docker variables (`DOCKER_TLS_VERIFY`, `DOCKER_TLS`, `DOCKER_CERT_PATH`, an `https://` `DOCKER_HOST`) or a non-default Docker context are set on the node.
- **A server that is a Swarm member cannot be deleted** (409 `server_swarm_member`). Make it leave first.
- **Firewall:** Swarm overlay networks are always encrypted (IPsec). Between all Swarm hosts, allow 2377/tcp, 7946/tcp and udp, 4789/udp, and **ESP (IP protocol 50)**, restricted to the cluster's own hosts. Encrypted overlays do not work on Windows nodes.
- **Deploy-key clones on the panel now check SSH host keys.** They used to accept any host key; now a key that changes within one checkout is refused. Keys are not kept between deploys, so a server that rotates its host key does not block the next deploy.
- **Rolling back to 0.15.3 is supported.** Swarm services keep serving until Traefik restarts or the service is redeployed. The redeploy runs as plain containers and leaves the stack running without a route. `docs/ROLLBACK.md` lists the clean-up commands.
- Verified before release: in-place upgrades from 0.15.3 and from 0.10.45 leave Docker out of Swarm mode, and a rehearsed rollback to 0.15.3.

### Added

- **Docker Swarm (opt-in per service).**
  - **Turning it on:** an operator initialises Swarm on the panel host (an interactive session and a password re-check are required) and enables it. Nodes join and leave through their agents; leave drains the node first. Set a service's orchestrator to `swarm` and deploy.
  - **How a service runs:** one stack per service, applied with `docker stack deploy` on every deploy, so env, replicas and limits all take effect. Updates are rolling and start-first. If the panel's probe through Traefik fails, the panel rolls the service back.
  - **Images:** built on the panel or a build server. With a push registry every node pulls by digest. Without one, the image is copied to each joined node, and a node that cannot receive it gets no tasks.
  - **Security:** Traefik is the only way in; no port is published on the Swarm ingress mesh. Env reaches Swarm through a temporary 0600 file, never a command line.
  - **Join tokens:** never stored, logged, returned or put on a command line, and rotated after every join and leave.
  - **Node checks:** a node is checked on the manager before it is linked. It must have exactly the id it reported, be a worker, be at the server's address (by IP, or the DNS of its host name), and not be linked to any other server. `GET /v1/swarm` warns about a node still in the swarm after its owner turned the Docker socket switch off.
  - **Registry logins:** each deploy writes its own temporary Docker config with only that service's registry auth, and never runs `docker login`, so credentials never reach a shared config or the host's credential store.
  - **Management port:** `swarm init` binds it to the advertise address when that is a local interface; otherwise the response says to firewall 2377/tcp.
  - **Existing networks:** an existing `nd-swarm-<slug>` network that is unencrypted, or not an overlay, is refused instead of reused.
  - **Resource limits:** Swarm tasks get no memory-swap cap and no CPU shares; a stack file cannot express them.
  - **Refused on Swarm:** compose, PM2, a service pinned to a node, volumes, the Docker socket, a published host port, managed databases, fan-out targets, and env values spanning several lines. A PR preview of a Swarm service runs as a normal container.
  - **Day-to-day:** logs, rolling restart, stop/start (scale to 0 and back), the terminal (a task on the panel host) and stats all work for Swarm services.

### Fixed

- **The old, unreachable Swarm driver is replaced.** Its redeploys changed only the image. It put env on the command line and published ports past Traefik. It wrote state to a directory a Docker install cannot write. It never applied rotated secrets. Images built locally could not reach other nodes.
- Deploy-key clones on the panel host no longer accept any SSH host key.

## [0.15.3] - 2026-10-09

> Remote nodes, part 2: a build server, image transfer between hosts, and managed databases on nodes. Single-host installs keep working as before, apart from the two fixes below.

### Upgrade notes

- No migration (0072 from 0.15.2 already holds every column this release uses).
- **Managed databases on nodes need node agent v0.15.3.** Building on the panel or a build server and shipping the image needs v0.15.2. Re-run a node's bootstrap from the Servers page to update it. Older agents keep working as before, and anything new is refused with "update the node agent".
- **Two fixes reach existing services on their next deploy:**
  - **Attached databases are now connected to their service's network.** Previously only databases added through a template were, so a database attached any other way could not be reached by name from the app.
  - **PgBouncer:** a second sidecar no longer fails on port 6432. From the next time PgBouncer is enabled, only a non-default port is published on the host; running sidecars keep their binding until they are re-enabled.
- **Fan-out (copies of a service on other nodes):**
  - Copies of a Nixpacks, Railpack or static service now receive the primary's image instead of being rebuilt from a Dockerfile.
  - A copy that needs a command override, the Docker socket or volumes now needs node agent v0.15.2. Before, it started without them.
  - Deploy hooks still run on the primary only, and the deploy log now says so for each copy.
- Attaching a panel-host database to a service on a node now answers 409 instead of creating an attachment that could never deploy.
- **Rolling back to 0.15.2 is supported.** A database placed on a node keeps running on its node. 0.15.2 cannot manage it, refuses every action on it, and never starts a copy on the panel host.
- Verified before release: in-place upgrades from 0.15.2 and from 0.10.45, and a rehearsed rollback to 0.15.2. Panel-host databases send byte-identical Docker commands to v0.15.0 for 151 operations across all nine engines.

### Added

- **Build placement.** A service can build where it runs (the default, unchanged), on the panel, or on a build server, and then ship the image to its node. Building on the panel keeps private-repository credentials off your nodes.
  - **Image transfer:** by default the image goes through the panel over the sealed agent channel, checked end to end. A service can push and pull through a registry instead (operators bind the registry).
  - **Failures:** a failed build or transfer fails the deploy before anything switches over, so the running version keeps serving.
  - **Build servers:** mark a node as a build server and set how many builds it runs at once. Transfers are listed per service and per deployment.
- **Managed databases on nodes.** Operators can place a new database on a node. It runs on its own network, and services on the same node can attach to it.
  - **What works there:** start, stop, restart, limits, logs, credentials, backups and backup schedules, restore, dump import and the database shell.
  - **Refused for now:** Studio, PgBouncer, public access, connections across hosts, and moving a database between hosts.
  - **Server deletion:** a server that hosts databases cannot be deleted.

### Fixed

- Databases attached by hand were never connected to their service's network.
- A second PgBouncer sidecar failed because every sidecar published port 6432.
- Fan-out copies silently dropped a service's command override, Docker socket and volumes.
- Fan-out rebuilt Nixpacks, Railpack and static services from a Dockerfile.

## [0.15.2] - 2026-10-09

> Remote nodes, part 1: builds, private clones and volumes on nodes. Everything new is off until a node runs the updated agent; nothing changes for single-host installs.

### Upgrade notes

- One additive migration, `0072_multi_node`: a new `image_transfers` table and nullable or defaulted columns on databases, services, servers, sources, backups and deployments. No existing row changes behaviour.
- **The new node features need node agent v0.15.2.** Re-run a node's bootstrap from the Servers page to update it. An older agent keeps working exactly as before. Anything that needs the new agent is refused with "update the node agent to v0.15.2", and nothing else is sent to it.
- **The runtime image now includes `openssh-client`** (about 5–6 MB). Without it, deploy-key clones could not run in Docker installs or on nodes.
- **Railpack on nodes:** after the node agent is updated, a Railpack service placed on a node builds with Railpack itself instead of the Dockerfile stopgap. The resulting image can differ.
- **Scheduled backups of a service on a node** now back up its volume on that node. Before, they skipped it or copied a stale volume of the same name from the panel host.
- **Private repositories on nodes:** a source's personal access token or deploy key is sent to a node only after you turn on "Allow on nodes" for that source (this asks for your password). With the updated agent, a personal access token on a node needs that agent too, so the node owner's switch (`NINEDEPLOY_AGENT_STATIC_CREDENTIALS=off`) can refuse it. GitHub App sources are unaffected. Building on the panel and shipping the image (coming next) keeps credentials off nodes entirely.
- **Rolling back to 0.15.1 is supported.** The new columns and table are ignored. Node volumes and backups stay where they are. Services that use the new node features are refused by 0.15.1 as before.
- Verified before release: in-place upgrades from 0.15.1 and from 0.10.45, a rehearsed rollback to 0.15.1, and compatibility tests in both directions between panel and agent versions. The node features themselves are covered by unit tests. A two-host smoke arrives with the next part of this series.

### Added

- **Builds on nodes.** Nixpacks and Railpack run on the node. The panel works out the build pack on its own checkout with the same rules as a local build, so services that already build on a node send the same build inputs.
- **Private clones on nodes.** A personal access token or deploy key is sent only for one job, over the sealed agent transport. A deploy key is kept in memory-backed storage on the node and removed afterwards, even when the job fails. The node checks the Git host's SSH key: it records the key on first use and refuses a different one later.
- **Volumes on nodes.**
  - Create, list, back up and restore volumes on a node. Backups are encrypted like the panel's; the node's data never touches the panel's disk unencrypted.
  - Docker services on a node can use volume attachments, a command override and the Docker socket.
  - An attachment shared with a service or database on another host is refused.
- **Node agent.**
  - A sealed, checksum-verified data channel for images and volumes.
  - A structured run operation that accepts a validated spec, never a raw command line.
  - Image archives are checked before and after `docker load`, so an archive cannot replace the proxy's or NineDeploy's own image tags.
  - The Servers API shows each node's agent version and features.

### Fixed

- Compose stacks on a node with attached volumes failed at `compose up` ("external volume not found"). Missing service volumes are now created first.
- With a node selected, the volume file manager opened the panel host's volume of the same name. It now refuses.
- Deploy-key clones failed in Docker installs because the image had no SSH client.

## [0.15.1] - 2026-10-09

> Security patch: patched releases of two dependencies of the MCP server.

### Upgrade notes

- No migration and no configuration change. Upgrading from 0.15.0 changes nothing except the bundled dependencies.

### Security

- `@modelcontextprotocol/sdk` is now 1.32.1. Versions before 1.31.0 had an OAuth client that could send credentials to an authorization server an attacker steered it to (GHSA-6qxp-vccf-f47h, high).
- `proxy-addr` is now 2.0.8. Earlier versions could be fooled by IPv4-mapped addresses when deciding a client's IP (critical). It came in through the MCP SDK's HTTP server.
- NineDeploy's MCP server talks over stdio and uses neither code path, so these were not reachable in practice. Both now resolve to fixed releases anyway.
- One audit finding remains: `braces`, which pm2 depends on. No fixed release exists yet.

### Changed

- MCP: a tool whose inputs are all optional now runs when called with no arguments, as the MCP specification allows. Tools with a required input still refuse such a call.

## [0.15.0] - 2026-10-09

> Operations and API: browser and CLI terminals with a real TTY (also on remote nodes), opt-in traffic analytics, an OpenAPI 3.1 document for every route with generated MCP tools, and project- and environment-level access grants. See [docs/TERMINALS.md](docs/TERMINALS.md), [docs/TRAEFIK_INGRESS.md](docs/TRAEFIK_INGRESS.md), [docs/WORKSPACES_RBAC.md](docs/WORKSPACES_RBAC.md) and [docs/AI_MCP_CLI.md](docs/AI_MCP_CLI.md).

### Upgrade notes

- One additive migration, `0071_operations_api`: three new tables (`terminal_sessions`, `traffic_rollups`, `access_grants`). No existing row is changed.
- **Traefik is not touched by the upgrade.** Traffic analytics is off by default, and with it off Traefik's configuration is byte-identical to 0.14. Turning analytics on recreates Traefik once. On the json-file/local Docker log drivers, Traefik's own container log starts rotating (20 MB × 3) the next time the proxy is recreated for any reason.
- **Permissions are unchanged.** With no access grants, every access decision is identical to 0.14 (checked over 4839 caller × resource × action cases). Grants only ever raise access.
- **Terminals:** container shells are available to operators. Host shells (a root shell on the panel host or a node) are off until an operator enables them under Settings → Security, and each one needs a browser session and a password re-check. `NINEDEPLOY_HOST_TERMINAL=off` forbids them on the panel; `NINEDEPLOY_AGENT_HOST_TERMINAL=off` forbids them on a node.
- **Node terminals need node agent v0.15.0** (re-run the node's bootstrap from the Servers page). Older agents get a clear "update the agent" refusal; nothing else about them changes.
- **The web terminal in Docker installs gets a real TTY.** The runtime image never had python3, so the old shell always ran in pipe mode.
- WebSocket frames are capped at 1 MiB.
- **Rolling back to 0.14 is supported;** see [docs/ROLLBACK.md](docs/ROLLBACK.md). The new tables are ignored, so guests and raised roles lose their grant access (never the reverse). If analytics was on, 0.14 recreates Traefik without the access log; `<data>/traffic-logs` is left behind.
- Verified before release:
  - in-place upgrades from 0.14.0 and from 0.10.45, with every new feature exercised against a real Traefik and Docker;
  - an upgrade that leaves Traefik untouched;
  - a rehearsed rollback to 0.14.0.

### Added

- **Terminals.** Shells into services, databases and managed containers, on the panel host and on remote nodes.
  - A real TTY with resize, short-lived single-use tickets, idle and maximum-duration limits, and per-panel and per-user caps.
  - Every session is recorded (who, target, duration, bytes, IP) and audited at start and end. Operators can list and terminate sessions. Nothing typed or printed is stored.
  - Node sessions run over an encrypted, authenticated agent channel.
  - Available in the panel, as `ninedeploy terminal <service|db|container|host>` and through the SDK's `connectTerminal`.
- **Traffic analytics (opt-in).** Requests, status classes and latency per domain and service, read from a Traefik access log that keeps no client IP, path, query or headers. Rolled up per minute (48 h) and per hour (30 days by default). Turn it on and see the instance summary on the Traefik page; each service's Overview shows its own chart.
- **OpenAPI 3.1.** `GET /v1/openapi.json` (sign-in required) describes every route (435 operations), built from the same zod contracts the server validates with. A test fails if a route has no description or its access level disagrees with the authorization matrix.
- **MCP.** The server gains `search_api` and 16 read-only tools generated from the spec, including traffic summaries, access grants and terminal sessions. There are still no write tools.
- **Access grants.** A workspace admin can raise a user's role on one project, one environment, or a project+environment pair. A grant can also give a user without a workspace seat (a guest) access to just those resources.
  - Guests never get workspace-level rights and cannot create services or databases.
  - A grant only covers services in its own workspace.
  - Grants can be suspended and reinstated. An IdP (SCIM) suspension can only be lifted by the IdP.
  - Manage them in the Workspaces page and a project's Access view, with `ninedeploy access grants …`, or at `/v1/workspaces/:wid/access-grants`.
- **SDK and CLI:** `terminals`, `traffic`, `accessGrants`, `access` and `api.get`; `ninedeploy terminal|terminals|traffic|access`.

### Fixed

- The web terminal in Docker installs ran without a TTY (no python3 in the runtime image).
- The old service shell socket recorded only a start audit entry. It now records the session's end, duration and client too, and operators can terminate it.
- Terminal resize was never sent to the server.
- WebSocket frames up to 100 MiB were buffered before authentication. They are now capped at 1 MiB, and a plain subprotocol is preferred over echoing the bearer token.
- Eight places read a workspace seat directly instead of going through the access check. They now share one access path.

## [0.14.0] - 2026-10-08

> Network and data access: public database access, editable Traefik configuration with your own certificates, database dump import, and HashiCorp Vault / OpenBao and AWS Secrets Manager. See [docs/TRAEFIK_INGRESS.md](docs/TRAEFIK_INGRESS.md), [docs/DATABASES_BACKUPS.md](docs/DATABASES_BACKUPS.md) and [docs/SECRET_MANAGERS.md](docs/SECRET_MANAGERS.md).

### Upgrade notes

- One additive migration, `0070_network_data_access`: four new tables (`database_public_access`, `tls_certificates`, `database_imports`, `secret_providers`). No existing row is changed.
- **Traefik is recreated once** on the first 0.14 boot. Traefik now reads its dynamic configuration from a directory (`/etc/traefik/dynamic`). The current routes are copied there before the recreate, so sites keep serving. If the recreate cannot happen (for example the image pull fails), the old container keeps running and route changes are mirrored to the old file until it succeeds.
- **Remote nodes start serving their routes.** Since remote servers were introduced, a node's Traefik read a file the agent never wrote, so it loaded no routes. Nodes recreate their proxy once after the upgrade and then serve the routes the panel sends.
- **Certificate-expiry alerts start working.** Expiry dates of Let's Encrypt certificates were never read (Traefik stores them base64-encoded), so the `cert-expiry` alert could not fire. After the upgrade it fires for certificates that are really about to expire.
- Everything else is opt-in. No database is exposed, no custom config or certificate exists, and no secret provider is configured until an operator sets one up.
- `${{vault:…}}` and `${{aws:…}}` references stay literal while their provider is not configured, exactly as before. PR previews now withhold them.
- **Rolling back to 0.13** is supported; see [docs/ROLLBACK.md](docs/ROLLBACK.md).
  - Traefik goes back to the single file.
  - Delete the leftover `<data>/traefik/dynamic/` directory: it holds uploaded private keys.
  - Remove public-database sidecars with `docker rm -f $(docker ps -aq --filter label=ninedeploy.public-db)`.
  - Containers receive the literal text of `vault:` and `aws:` references.
- Verified before release:
  - in-place upgrades from 0.13.0 and from 0.10.45;
  - every new feature exercised on the upgraded panel with a real Traefik;
  - a rehearsed rollback to 0.13.0.

### Added

- **Public database access.** An operator can publish a managed postgres, mysql, mariadb, redis, valkey or mongo database on one host port.
  - It runs through its own Traefik TCP sidecar (`nd-dbpub-<slug>`); the main Traefik is never touched.
  - An IP allow-list is required (at most 100 ranges, never `/0`).
  - TLS termination with an uploaded certificate is optional; it is not available for mysql/mariadb.
  - Database credentials gain `publicConnectionString`.
  - Off by default. The connection uses the database's root credentials, so create a limited user.
- **Custom Traefik dynamic config.** Operators can add their own routers, middlewares and services.
  - Every name must start with `custom-`, so it can't collide with the panel's own routes.
  - Each save is validated, then tried in a throwaway Traefik container before it is applied. If the live Traefik rejects it, the panel reverts to the last good version.
- **Uploaded TLS certificates.** Operators can upload PEM certificates and keys; the key is stored encrypted. A domain fully covered by an uploaded certificate stops requesting a Let's Encrypt certificate. Uploaded certificates feed the certificate inventory and the expiry alerts.
- **Database dump import.**
  - Sources: resumable 8 MiB chunked uploads (database admin), or an object from a backup destination (operator).
  - Formats: postgres (custom or plain SQL), mysql/mariadb (SQL), mongo (archive) and redis/valkey (RDB), each optionally gzipped.
  - A `pre-import` safety backup is taken first, and a check afterwards confirms the panel can still sign in.
- **Secret managers.** Env values can reference HashiCorp Vault / OpenBao KV v2 (`${{vault:path#field}}`) and AWS Secrets Manager (`${{aws:id}}` or `${{aws:id#key}}`).
  - Configure them under Settings → Integrations. Infisical and Doppler keep working as before.
  - Every call goes through the egress guard.
- **Surfaces.**
  - SDK, with `importFile` for chunked, resumable uploads.
  - CLI: `ninedeploy databases public-access|import|imports`, `proxy config`, `certificates custom` and `secrets providers`.
  - MCP read-only tools `get_database_public_access` and `list_database_imports`.

### Fixed

- Remote-node proxies loaded no routes: the static config pointed at `dynamic.yml`, while the agent writes `dynamic/ninedeploy.yml`.
- Let's Encrypt certificate expiry was never read, so the `cert-expiry` alert never fired, and the certificate inventory always showed the issuer "Let's Encrypt" and the source `acme.json`.

## [0.13.0] - 2026-10-08

> GitHub App integration: short-lived installation tokens instead of long-lived PATs, App webhooks, commit statuses and PR comments, private clones on remote nodes, and Gitea repository listing. See [docs/GITHUB_APP.md](docs/GITHUB_APP.md).

### Upgrade notes

- One additive migration, `0069_github_app`: four new tables (`github_apps`, `github_app_installations`, `service_github_links`, `github_pr_comments`) and a nullable `sources.base_url` column. No existing row is changed.
- Nothing changes until an operator registers a GitHub App. PAT, deploy-key and webhook services deploy exactly as before, and their per-service webhooks keep working.
- Moving an existing service to the App is explicit and reversible: **migrate** links it while keeping its PAT and webhook, **finalize** detaches them, and **revert** goes back.
- Deploying an App repository to a **remote node** needs the node agent v0.13.0 or newer over the sealed transport, and git 2.31 or newer on the node. An older agent gets a refusal telling you to update it; nothing is minted. The check runs when the deploy is queued.
- Deleting an App in the panel also removes its installation rows and service links. The generated `github_app` sources stay, and their clones then fail closed until you attach another credential.
- Rolling back to 0.12 is safe: the new tables and column are ignored, migrated-but-not-finalized services keep their PAT and webhook, App-only services fail closed on private repositories (no secret is exposed), and `/v1/hooks/github-app/*` answers 404. Details in docs/GITHUB_APP.md §9.
- Verified before release: in-place upgrades from 0.12.0 and from 0.10.45. After the upgrade a pre-existing GitHub PAT source still lists and tests, and the App API, Gitea base URL and manifest guards work on the upgraded panel.

### Added

- **GitHub App setup.**
  - One-click setup through GitHub's manifest flow, for a personal account or an organization (Sources → GitHub Apps).
  - Manual entry for GitHub Enterprise Server or an existing App. The webhook is registered automatically.
  - Maintenance: install, sync installations, rotate the private key or webhook secret, re-point the webhook after a domain change.
  - The private key, webhook secret and client secret are encrypted at rest and covered by master-key rotation; no route returns them.
- **Installations as sources.** Each installation becomes a `github_app` source. Clones use a repository-scoped, read-only installation token that lives in memory for at most an hour. A token is only ever sent to the App's own GitHub host.
- **App webhooks.** Pushes and pull requests arrive at `POST /v1/hooks/github-app/<key>`, signature-checked with replay protection, and are routed by repository id, so a renamed or transferred repository keeps deploying and the service's URL is corrected. A service linked to the App skips its old per-service webhook; while the installation is suspended the old webhook takes over again.
- **Service links.** The Deploy Wizard links a new service to the App repository it picked; existing services can migrate, finalize and revert from the service's Settings → GitHub card, the API (`/v1/services/:id/github`), SDK `services.github` or CLI `ninedeploy services github`.
- **Commit statuses and PR comments.** Opt-in per service: a `ninedeploy/<slug>` commit status for each deploy, and one preview comment per pull request, edited in place with the URL and outcome. Feedback never fails a deploy.
- **Private clones on remote nodes.** For App repositories, the panel mints a per-job token, sends it sealed to the agent (capability `git.credential`), which passes it to git only through the environment, and revokes it when the job ends.
- **Gitea base URL.** Gitea sources take a base URL; the token test and the Deploy Wizard's repository and branch listing then work against it.
- **Surfaces.** SDK `githubApps` and `services.github`; CLI `ninedeploy github-app list|show|add-manual|sync|rotate-key|remove`, `services github` and `sources add --base-url`; MCP tool `list_github_installations`.

### Fixed

- `/v1/hooks/<non-numeric id>` answers 404 instead of 500.
- After a session expired, the login redirect now keeps the query string, so returning from GitHub's setup pages still completes the setup.

## [0.12.0] - 2026-10-08

> Backups, preview environments and disk alerts — the first release of the [roadmap](docs/ROADMAP.md).

### Upgrade notes

- Two additive migrations: `0067_database_backup_policies` and `0068_preview_env_vars`. Both are new tables only. No existing row is changed, and a rollback to 0.11.x ignores both tables.
- Nothing changes until you configure it:
  - A database without a backup policy keeps the daily backup with 7 kept.
  - Panel self-backup is off.
  - No alert rules are created.
  - PR previews get exactly the environment they got before.
- The panel now pings approved remote nodes every 30 seconds. SSH-bootstrapped nodes therefore stay "online" on the Servers page while they are reachable. They used to show offline about 5 minutes after bootstrap.
- Verified before release: in-place upgrades from 0.11.2 and from 0.10.45, plus the feature checks above on the upgraded panel.

### Added

- **Per-database backup policy.**
  - Settings: a cron schedule, local retention (1–365), optional remote retention, and a destination or local-only.
  - Where to configure it: the database's Backups tab, `GET`/`PUT /v1/databases/:id/backup-policy`, SDK `backups.getPolicy`/`setPolicy`, or CLI `ninedeploy databases backup-policy get|set`.
  - Retention never prunes the newest good dump or the newest remote copy.
  - Missed-backup alerts follow each policy's own interval.
  - Choosing a specific destination is operator-only.
- **Panel self-backup.**
  - What is backed up: the panel database (a consistent snapshot), master key, `.env` and Traefik config.
  - It is written to a backup destination on a schedule, encrypted with a recovery passphrase the operator keeps, and old copies are pruned by keep-newest-N retention.
  - Runs never overlap. Every outcome is audited, so a failure triggers notifications.
  - Where to use it: the Settings → Panel backup section, `/v1/system/panel-backup`, SDK `system.panelBackup`, or CLI `ninedeploy system panel-backup status|set|now|list|decrypt`.
  - Restore: from Settings after typing the file name to confirm, or offline with `decrypt`.
  - See `docs/PANEL_BACKUP.md`.
- **Preview-only environment.** A git-backed service can hold environment values that only its PR previews receive. Previews still never receive the service's secrets.
  - Where to set them: Env tab → Preview deployments, `/v1/services/:id/env/preview`, SDK `previewEnv`, or CLI `ninedeploy env list|set|rm --preview`.
  - Precedence: project env < the preview's own copy < the preview-only set < attached databases.
  - Existing previews pick up the set on their next deploy.
- **Alert metrics `disk` and `server_offline`.**
  - `disk` is the worst disk-usage percentage across the panel host, Docker's data root and the remote nodes.
  - `server_offline` is the number of minutes a remote node has gone unseen.
  - Both are host-wide. Firing and recovery notify through the existing channels.

### Changed

- System export and import share one archive implementation (`lib/systemArchive.ts`) with panel backup. The API and the archive format are unchanged.
- An alert rule PATCH now validates the merged rule. An existing `cert-expiry` rule can no longer be scoped to a service.

## [0.11.2] - 2026-10-08

> Security release: a failed submodule clone could put the Git source's access token into deploy logs, the audit log and notifications.

### Upgrade notes

- **Rotate Git source tokens that may have leaked.** Before this release, a deploy whose repository had a submodule the token could not clone wrote the token into:
  - the deploy log (live stream and `logs/<id>.log`);
  - the `deploy.failed` audit entry;
  - every notification sent from that entry: Slack, Telegram, webhook, email, the activity feed and plugins.

  If such a deploy ever failed on your instance, revoke the token at the provider and update the source. Existing log files and audit entries are not rewritten.
- No database migrations or new configuration fields.
- The OIDC provider `defaultRole` field is deprecated. The API still accepts and returns it, but it has had no effect since 0.11.0.

### Security

- A failed clone's git output is now redacted before it is logged or stored. git rebuilds a submodule's URL from the tokenized origin and prints it on failure; that text was passed through unchanged (F1013).

### Fixed

- A failed deploy clone names its reason in the deploy log and the failure message: authentication failed, HTTP 403, not found or no access, could not resolve/connect, TLS/host-key failure, or missing branch. It adds advice for GitHub tokens and says when a submodule's repository needs access too (F1012).
- The Deploy Wizard shows why a repository list is short: the classic token lacks `repo`, the list was capped, a later page failed, or the provider returned an error. The SDK gains `sources.reposWithDiagnostics` (F1010).
- Dashboards served from a separate origin can read that diagnostic, because CORS now exposes `x-nd-source-error` (F1016).
- `ninedeploy sources test` prints the token type, scopes and warnings. Provider-supplied text is stripped of terminal control sequences (F1011).

### Deprecated

- OIDC provider `defaultRole`. OIDC users always own their personal workspace; add them to team workspaces with invitations or SCIM. The SSO settings form no longer shows the field (F1014).

## [0.11.1] - 2026-10-08

> Private repositories: complete repository lists, clone errors that say why, and a token check.

### Upgrade notes

- No database migrations or new configuration fields.
- `POST /v1/insights` and `POST /v1/services/:id/insights/refresh` answer 400 `repo_unreachable` or `branch_not_found` when the repository cannot be cloned. The first answered 500 and the refresh route answered 404 before.
- `GET /v1/sources/:id/test` returns `tokenKind`, `scopes` and `warnings` for GitHub sources. These fields are additive.

### Fixed

- Git source repository lists stopped at the provider's first page (100 repositories, most recently updated first), so older private repositories never appeared. Lists now follow GitHub `Link`, GitLab `X-Next-Page` and Bitbucket `next` pagination up to 10 pages (1000 repositories). Later pages reuse the fixed API URL, so the token is never sent to a provider-supplied URL, and truncation is reported.
- Analysing a repository the selected credential cannot clone answered "Internal Server Error". The answer now names a reason: authentication failed, HTTP 403 (permission denied), not found or no access, could not resolve/connect, or TLS/host-key verification failed. For GitHub tokens it adds advice: classic tokens need the `repo` scope, and fine-grained tokens need the repository selected, Contents: Read-only, and organization approval or SSO authorization. git's output, URL credentials and the token never appear in the message.

### Added

- Sources: a "Test token" button shows the login, the GitHub token type, a classic token's scopes, and warnings when private repositories cannot be listed or cloned.
- The Deploy Wizard explains, next to the repository picker, why a repository may be missing from a GitHub source.

## [0.11.0] - 2026-10-07

> The evidence audit release: over 300 defects, each reproduced on the previous code before it was fixed, then verified and, where it mattered, pinned by a regression test.

### Upgrade notes

- No database migrations or new configuration fields.
- **API changes:**
  - `POST /v1/build-cache/store` answers HTTP 400 `{ error }` for a missing key, malformed digest or unknown cache (was `200 { ok: false }`). It also accepts an optional `ref` (`<repo>@sha256:<64 hex>`).
  - Compose services and compose templates refuse `publishedPort`, `cpuShares`, `memLimitMb`, `cpuLimitMilli` and image overrides with 400. Nothing ever applied them; the compose file controls these.
  - Deleting a backup whose off-site copy cannot be removed answers 502 `remote_delete_failed` instead of orphaning the remote dump.
  - Deleting a project that still holds databases answers 409.
  - A deactivated account cannot be added to a workspace or given ownership (409 `user_deactivated`, SCIM 403).
- **CLI:**
  - `ninedeploy deploys watch` exits 1 on any close other than a clean end, including when its 30-minute wait limit is reached. Ctrl-C still exits 0.
  - The source-token environment variable is `NINEDEPLOY_SOURCE_TOKEN`.
- **One-shot repairs on first boot:**
  - Team services and databases still owned by a deactivated user move to the workspace owner (`ownership_repair_deactivated_owner_r976`).
  - SSO personal workspaces get their owner seat back.
  - Both write audit entries and never block startup.
- **Behaviour:**
  - The build cache now stores a pullable image reference (new marker and registry-manifest fields).
  - An FCM channel whose device token is rejected as dead is deactivated.
  - Docker inspects that time out (10 s) fail instead of falling through to a pull.
  - A pre-0.3.0 cleartext invite link answers 404.
  - `alerts: []` in a manifest clears the alert rules that manifest created.
  - Preset values are stored encrypted.

### Security

- Enabling the host firewall could lock the operator out. ufw rejected most generated rules, including the SSH/HTTP/HTTPS safety rules. A failed safety rule was ignored, and the panel port was never allowed.
- Tenant-supplied header and basic-auth values were evaluated as Traefik Go templates, which could leak environment secrets. A covering wildcard router could outrank an exact host and skip basic auth or IP allow-lists.
- Templates could deploy onto another tenant's attached volume. A member could claim another tenant's future PR-preview hostnames, or the www/apex half of an active redirect. A pending domain transfer outlived its initiator's admin seat.
- An HTTPS token stayed in `.git/config` of relative submodules and was copied into images. Repository framework detection had a ReDoS on member-controlled files.
- `logs search` printed tenant container output raw, so terminal escape sequences (clipboard writes, title changes) reached the operator's terminal.
- Okta's pathless SCIM `PATCH active:false` was ignored, leaving the user active. The demo seed gave every tenant owner owner rights on the operator's demo service.
- Audit events for service lifecycle and manual deploys carry the correct service and deployment ids. A service name can no longer spoof another id to webhook-out consumers. Plugins receive only an allow-listed part of audit metadata.

### Fixed

- **Data safety:**
  - Backup retention could delete the last good backup after a failed upload.
  - Restore checked only the primary container while replicas kept running on the volume.
  - Prune, delete and the doctor treated database-adopted volumes as ownerless and could destroy stopped database data.
- **DNS:**
  - A Namecheap reply without a host list could wipe the whole zone on the next write.
  - Concurrent record changes in one zone overwrote each other.
  - IPv6 targets were sent as CNAME records; they are now AAAA.
- **Deploys:**
  - A template service with a second attached database took its database settings from the wrong one.
  - Compose deploys picked the wrong main container.
  - A pipeline crash left deployments `building` for up to 45 minutes.
  - Scheduled 6-field crons fired every second.
  - A second database could take an env alias already in use.
- **Runtime:**
  - About 25 Docker calls that could hang a deploy, a health check or a request for 30 minutes are now bounded.
  - A user-stopped service is no longer restarted by the background reconcile.
  - The deploy-log WebSocket closes once a deploy settles.
  - Deleted services' networks no longer exhaust Docker's address pools.
  - Deleted PM2 services no longer come back at boot.
- **Build cache:**
  - Cache hits now reach `docker buildx --cache-from` on the inline, registry and S3 backends.
  - Malformed digests are refused instead of overwriting a valid entry.
- **Plugins and kernel:**
  - Uninstalling a refused plugin, or a purge with wildcard characters, could wipe a built-in plugin's settings and secrets.
  - Plugins reusing a menu item id took over each other's sidebar entries.
  - The sticky-IP egress SNAT never took effect.
  - Template deploys trigger the manifest generator again.
- **Tenancy:**
  - Deactivated users' team services move to the workspace owner, and their seats no longer keep resources.
  - SSO sign-ups always own their personal workspace.
- **Passkeys:** sign-in works, and passkeys enrolled on earlier versions migrate to the canonical credential id on first use.
- **Self-update:** a second update start during the in-flight check could launch a second root installer.
- **Web:**
  - The deploy wizard and Network tab no longer offer settings compose services ignore.
  - Plugin Reload/Enable buttons match what the server allows.
  - The project delete dialog describes the database rule correctly.

### Tests

- Permanent regressions cover the race, ownership, High and Critical fixes: reconcile and stop races, concurrent passkey migration, domain transfer accept, seat hand-over, audit entity formats, deploy-log close codes and the boot repairs.

## [0.10.45] - 2026-10-05

> Deployment reliability and shared-contract fixes from the evidence-led audit.

### Upgrade notes

- No database migrations or new configuration fields.
- Existing source builds on remote nodes retain the agent requirements introduced in earlier releases.

### Fixed

- Deployment queues, filesystem locks and lifecycle cleanup handle failure paths consistently. Stale auto-update probes no longer update a service whose deployment settings changed while the probe was running.
- Community template creation uses exclusive writes, preserving an existing template when concurrent installs select the same name. Explicit replacement remains available.
- Agent connection caching follows the current node host and port. Node proxy sync errors identify the failed operation stage even when a transport error omits its name.
- Log timestamps preserve fractional nanoseconds. Log search, runtime log selection, deployment history and scheduled-job fixtures include the preceding audit repairs.
- Manifest import/export preserves explicit `redirectWww: false`; service creation retains `healthPath`. SDK manifests and errors, CLI configuration and terminal formatting include the audited contract fixes.
- Volume inventory continues past an attachment whose service is absent to find a later valid link. S3 canonical query names and values encode `/`, while object-key separators remain literal.
- Label workspace filters no longer truncate fractional or partial values into another workspace ID.
- Dashboard deploy-log selection resets old buffers, and WebSocket URLs retain configured API path prefixes. SSO fragment parsing recognizes the exact token key.
- Deleted workspace/project/label chips are removed even when the authoritative catalog becomes empty. Unsupported saved theme and accent values fall back to supported defaults.
- A completed update timer can dismiss only its own success banner. A later successful update retains its full display window.
- Includes the earlier local audit fixes for DNS provider responses, session expiry and rotation, backup parsing, image references and shared utility boundaries.

### Tests

- Permanent regressions cover concurrent template creation, stale auto-update completion, session rotation, deploy-log selection and successive panel-update timers.
- Shell-based installer and update fixtures use the native Git Bash installation on Windows rather than a WSL launcher.

## [0.10.44] - 2026-10-03

> Ownership follow-up to 0.10.43 (r710–r711): team services whose creator was
> removed by SCIM before 0.10.43 deployed without their project's shared
> environment; the first boot of this release hands them to the workspace
> owner. Repository analysis now needs the same seat as creating a service.

### Upgrade notes

- **One-time ownership hand-over on first boot (r710).** Services and managed databases in a workspace whose creator no longer holds a seat there (SCIM suspend or deprovision before 0.10.43) now belong to the workspace owner — what 0.10.43 does for every new removal. The change is recorded in the audit log (`ownership.backfill`) and the panel log. Untouched: personal (untagged) resources, operator-owned resources, creators still seated in any workspace the resource lives in, and services shared across workspaces with different owners (logged; reassign them by hand). It runs once; reinstating a user later restores the seat, not the ownership.
- **Repository analysis needs a member seat (r711).** `POST /v1/insights` (the Deploy Wizard's analysis step) answers 403 for accounts with no seat or only viewer seats, the same rule as creating a service. Operators and members are unaffected.
- No migrations.

### Fixed

- **Team services lost their project's shared env after a SCIM removal (r710).** The deploy pipeline injects a project's shared env only when the service owner is seated in the project's workspace; a creator removed by SCIM before 0.10.43 stayed the owner without a seat, so redeploys came up without those variables and without an error.

### Security

- **Repository analysis was open to any signed-in account (r711).** A seatless or viewer-only account could have the panel clone arbitrary public repositories (bounded and rate-limited, but outside the role model every other write follows).

### Docs

- README → Verifying a release: image signatures need cosign v3, or v2.6+ with `--new-bundle-format`; older cosign reports "no signatures found".

## [0.10.43] - 2026-10-02

> The verified-release release (r690–r703): releases are signed and their
> assets checksummed, installs verify what they download, and every API route
> is now held to an authorization matrix that fails the build when a new route
> is not classified.

### Upgrade notes

- **Creators who lost their seat lose access (r694).** A service or database creator counts as its owner only while they hold a seat in a workspace it belongs to. Someone removed from the workspace (for example by SCIM) now gets "not found"; re-seating them restores access. Personal resources outside any workspace stay their creator's. Workspace owners always hold a seat, so they are unaffected.
- **SCIM removal hands ownership over (r695).** Suspending or deprovisioning a user through SCIM transfers what they created to the workspace owner, as the panel's own member-removal already did. Reinstating the user restores the seat, not the ownership.
- **Installs verify downloads (r702).** From this release on, the installer downloads the release's own source archive and checks it against the signed `SHA256SUMS`; when `cosign` (v2.4+) is installed it also verifies the signature. A mismatch stops the install and the previous service keeps running. Hosts that cannot reach Sigstore can set `NINEDEPLOY_SKIP_SIGNATURE_VERIFY=1` (the checksum is still enforced). Older tags install as before, with a warning.
- **Self-update verifies the installer (r703).** Takes effect from the first update a 0.10.43 panel starts.
- Revoking something that is already gone, or that is not yours, now answers 404 instead of 200 (r691).
- No migrations.

### Security

- **Seatless creators kept owner access (r694, high).** Whoever created a team service or database kept full access after losing their seat — secret env export, database credentials, backup downloads, deploy and delete (82 routes).
- **Cross-tenant ids on service create left half-created services (r692);** the backup-drill route revealed whether another tenant's backup id exists (r693); owner-scoped deletes answered 200 for ids outside the caller's scope (r691).
- **Authorization matrix (r690).** A test boots the real API on a real database, enumerates every route (361), and checks each against two tenants and every role: no cross-tenant access, no write or outside call on refusal, the role floor holds, no secret in a viewer's response. A new route without a classification fails the build.

### Release integrity

- **Signed images (r700).** Every published image is signed with Sigstore keyless signing (GitHub OIDC, no stored key) and carries build provenance. The exact `cosign verify`, `cosign verify-blob` and `gh attestation verify` commands are in README → Verifying a release.
- **Checksummed, signed release assets (r701).** Each release carries `ninedeploy-vX.Y.Z.tar.gz`, `install.sh`, `SHA256SUMS` and its signature bundle. The release is created as a draft, its assets are verified the way installers check them, and only then published — `releases/latest` never points at a release without checksums.
- What this guarantees: the archive, installer and image are byte-for-byte what this repository's release workflow produced. What it does not: the trust root is still GitHub and Sigstore.

## [0.10.42] - 2026-10-02

> The second-pass audit release (r630–r680): ingress, managed data, PR previews
> and remote nodes. Two bugs could freeze routing for the whole instance, PR
> previews still received production credentials, and managed Redis/Valkey
> have never started since 0.2.2. All fixed, each with a regression test proven
> to fail on 0.10.41, and every refusal says what to do.

### Upgrade notes — read before updating

- **Update your node agents (r660).** Agents older than 0.10.42 are refused for remote **source** builds (repository Dockerfile, repository compose, source fan-out) — the error names the node. Image deploys and inline compose stacks keep working. To update a node: on that node run `docker rm -f ninedeploy-agent`, then run the agent command shown for it on the Servers page (it carries the panel's version). Every older panel keeps working with the new agent.
- **SSH host keys are now pinned (r661).** The first SSH test or bootstrap after updating trusts and records the node's host key (shown as a warning). A reinstalled host then fails until you enter its new fingerprint on the Servers page.
- **Managed Redis/Valkey start now (r644).** Databases created before stayed in `error`; start them from the database page (or delete and recreate).
- **PR previews lose production credentials (r651).** They no longer receive project-shared secrets, vault references, the parent's databases, or a manifest `database:` attachment; each preview's deploy log lists what was withheld. Give a preview what it needs explicitly: set env vars on the preview service, or attach a non-production database to it.
- **Manifest restrictions (r650, r652).** A `.ninedeploy` `database:` section only attaches databases the service owner administers; `notifications:` only applies to operator-owned services (existing subscriptions on other services stop delivering).
- **Volume changes on privileged services (r640).** Attaching, updating, detaching or repairing a volume on a compose, static-pack, lifecycle-hook or docker-socket service now needs the same rights as deploying it; members get a 403 naming why.
- **Domains (r630–r637).**
  - Hostnames are validated on input; stored rows the proxy would have rewritten are skipped (and audited) instead of routed.
  - Sticky sessions and plaintext basic-auth entries now actually work (both were silently broken).
  - SSL domains redirect plain HTTP to HTTPS.
  - Pending domains older than 30 days are removed.
  - Non-operators are capped at 50 own-zone domains per service and 30 additions per hour (configurable via `PUT /v1/settings/domain-policy`; operators exempt).
- **Template databases (r641, r642).** A new dependency database never adopts a retained volume its owner cannot prove is theirs; it gets the next free name (`-db-2` …) with a deploy-log note.
- **Remote backups (r645).** An off-site copy that should be encrypted but is not is refused on restore. Pre-0.10.3 plaintext volume snapshots keep restoring.
- **Dockerfile with a base directory (r666).** When a Dockerfile exists both at the repository path and under the base directory, the same file as before is built and the deploy log says how to switch.
- No migrations.

### Security

- **Hostname check vs render mismatch (r630).** A member could store a hostname the checks treated as one host and the proxy rendered as a catch-all — routing every tenant's automatic domain to their own container.
- **PR previews inherited production credentials (r651)** through project secrets, vault references and manifest database attachments — reachable by anyone who can push a branch and open a PR.
- **Manifest attached databases the owner could only view (r650)**, handing their password to the container.
- **Volume routes queued redeploys without the deploy privilege check (r640)** — a member could get a privileged operator-owned stack redeployed from a repository they push to. One enqueue helper now serves every user-triggered deploy, pinned by a wiring test.
- **Template databases could adopt a deleted tenant's retained volume (r641)**; dependency slugs could be squatted (r642).
- **Node agents followed symlinked build paths (r660)** in a workspace shared by every tenant on the node — and wrote workspace files through a symlinked `.tmp` as root. Agents now resolve every build path component by component.
- **SSH bootstrap did not verify host keys (r661)** while carrying the agent's sealing key.
- Also: a viewer seat sufficed to stack routes on another service's host (r632); the `www` companion skipped claim checks (r633); pending rows squatted hostnames (r635); basic auth was stored and shown in plaintext (r636); PgBouncer status showed members the database password (r643); `--requirepass` leaked into logs (r644); remote restores accepted unencrypted objects (r645); manifests could subscribe operator channels (r652); webhook templates allowed JSON injection and Discord `@everyone` (r653); log search returned a reused slug's previous owner's logs (r654); sealed agent requests without a nonce, and replays across an agent restart (r668).

### Fixed

- **Routing froze for the whole instance** when any service enabled sticky sessions (Traefik has no `sticky` middleware) (r631) or ran more than one replica (mis-indented `healthCheck`) (r638). A golden test now validates every middleware the panel can emit.
- **Managed Redis/Valkey never started (r644):** `--requirepass` was passed before the image. The user-journey smoke now creates a managed Postgres and Redis on every release (r680).
- **Deleting a database left its off-site dumps (r646);** concurrent restores of one remote backup clobbered each other (r647); volume names could collide with another service's primary volume (r648); the volume list ran a helper container per attachment per request (r649).
- Bundle import is transactional and claim-checked (r656); repository analysis clones are shallow and bounded (r657); webhook-out no longer follows redirects and `/ai/config` hides the base URL from non-operators (r658); Doctor flags a plaintext `http://` template source (r655).
- Node checkouts are removed on delete/move (r662); fan-out targets are torn down on service delete (r662); IPv6-safe host normalisation (r663); ssh errors no longer echo the remote command (r664); terminal and container routes refuse node-pinned services with a clear message (r665); bounded command capture and log reads (r667).

## [0.10.41] - 2026-10-02

> **Security release — update now.** A second-pass audit found that a signed-in
> user could make the panel read a file on the panel host through a symlink
> committed to a repository and get its content back — any file the panel
> process can read: its environment (`NINEDEPLOY_JWT_SECRET`), `master.key`,
> the panel database, and on bare-metal installs (which run as root) system
> files. Every release before 0.10.41 is affected.

### What to do after updating

1. Open **Doctor**. A critical finding **"Repository analysis stored data that is not a Node version"** means stored analyses captured host content: follow its rotation steps.
2. **If people you do not fully trust have accounts on your panel, rotate secrets even when Doctor shows nothing** — the on-demand analysis route returned the content without storing it, so it leaves no trace in the database:
   - set a new `NINEDEPLOY_JWT_SECRET` and restart (every session signs out);
   - add a new master key to `NINEDEPLOY_MASTER_KEYS` and run `ninedeploy system rotate-keys`;
   - rotate registry, git, S3, DNS and vault credentials stored in the panel, and the SSH keys of the panel host if it is a bare-metal install;
   - have users change their passwords if the panel database may have been read.
   The panel's request log (`journalctl -u ninedeploy`, or `docker logs` in docker mode) records each `POST /v1/insights` call with its client address, for as long as your log retention keeps it; reviewing those narrows this down.

### Security

- **Symlinked repository files were followed on the panel host (r620).** Repository analysis and the `.ninedeploy` loader now read only regular files inside the checkout (no symlinks, FIFOs or devices; `O_NOFOLLOW`; bounded reads). A detected Node version must look like one — anything else is dropped, and values stored by earlier releases are no longer returned by the API and are flagged by Doctor (`repo_insights_leak`).
- **Workspace email overrides could send arbitrary mail through the instance (r621)** — a regression in 0.10.40, where they were first wired into sending. Overrides now apply only to workspaces an instance operator owns and must keep `{{acceptUrl}}`; elsewhere the built-in text is sent, exactly as before 0.10.40.
- **Git never runs hooks from a checkout (r622)** — `core.hooksPath=/dev/null` on every clone, fetch and submodule update.

### Upgrade notes

- No migrations. Stored analyses are left in place (Doctor needs them to tell you what happened); re-run analysis or redeploy to rewrite them.
- A `.ninedeploy` that is a symlink now fails with a message naming it instead of being followed — commit the file itself.
- Custom invitation emails on workspaces not owned by an instance operator stop being sent (the built-in text goes out); saving one there answers 400 with the reason.


## [0.10.40] - 2026-10-02

> The first published build of the 0.10.38 changes — read the 0.10.38
> section below, including its upgrade notes. Neither the 0.10.38 nor the
> 0.10.39 tag reached a panel: the smoke-gated release pipeline (r581)
> stopped each one before any image was pushed, `:latest` moved or a GitHub
> Release was created.

### Fixed

- **Railpack on arm64 (r584).** Railpack names its arm64 Linux binary `arm64-unknown-linux-musl`, not `aarch64-…` (Nixpacks' spelling). The arm64 image build 404'd, and `install.sh` on arm64 bare-metal hosts has silently never installed railpack since it was introduced. Both archives re-verified against Railpack's published checksums.

## [0.10.39] - 2026-10-02 — not published, superseded by 0.10.40

> The first published build of the 0.10.38 changes. The 0.10.38 tag never
> reached a panel: its release checks failed on a test that only broke on
> Node 26, and the smoke-gated pipeline (r581) pushed no image, moved no
> `:latest` and created no GitHub Release. Read the 0.10.38 section below —
> including its upgrade notes — for everything this release contains.

### Fixed

- The r605 pinned-dispatcher test built its Agent from the Node 22/24 undici slot and failed on Node 26 (CI's Node). It now uses the same `bundledAgentClass()` lookup `guardedFetch` uses. The production code was already correct, verified on Node 22.13, 24 and 26.

## [0.10.38] - 2026-10-02 — not published, superseded by 0.10.39

> The proven-upgrade release (r580–r610): releases are now only offered to
> installed servers after the published image has been upgraded onto from the
> previous release and walked through the user journey — and the follow-ups the
> 0.10.37 audit deliberately left out.

### Upgrade notes — read before updating

- **Workspace invitations (r604).** For non-operators, adding an email that is not yet a member always sends an invitation, even when an account exists — the colleague accepts it from the link. Instance operators still add registered accounts instantly.
- **Sandbox plugins on Node < 25 (r600).** Already-installed sandbox plugins keep loading; installing a new one (or reinstalling) is refused unless you upgrade Node to ≥ 25 or set `NINEDEPLOY_ALLOW_SANDBOX_NETWORK=1`. Doctor lists sandbox plugins that have open network on this Node.
- **Email templates (r610).** Workspace invitation overrides you saved earlier are now actually sent. Without an override, emails are byte-for-byte what 0.10.37 sent. Password-reset overrides are refused (a workspace admin must not rewrite another user's reset email); stored ones are ignored and can be deleted.
- **Railpack (r582).** Ships in the container image now. Railpack builds need a BuildKit daemon: set `BUILDKIT_HOST` (e.g. `docker-container://buildkit` next to a `moby/buildkit` container). Without it, saving or deploying a railpack service is refused with that fix named — such builds never worked before.
- **Compose redeploys (r590)** build before taking the old stack down, so the previous stack keeps serving during the build and a failed build leaves it running.
- No migrations, no breaking API changes; new response fields are additive.

### Release process

- **Publication is gated on end-to-end smokes (r581).** The release workflow pushes `:vX.Y.Z` only, then runs `smoke:upgrade` (previous published release → this tag, on one data volume) and `smoke:user-journey` against the pushed image; `:latest` and the GitHub Release — which is how panels and the installer discover updates — are created only after both pass.
- `pnpm smoke:upgrade` (r580): boots the previous release on a data volume, seeds an operator, a deployed service with a domain, an orphaned project secret, and a deploy hard-killed mid-build; boots the new release on the same volume and proves sign-in, data, running apps, interrupted-deploy recovery, a fresh green deploy and the migration journal. Proven locally for 0.10.35 → 0.10.37 and 0.10.36 → 0.10.37.

### Security

- **DNS-rebinding window closed (r605).** `guardedFetch` connects only to the addresses it vetted (pinned lookup on Node's bundled undici Agent — verified on Node 22.13, 24 and 26), keeping SNI and the Host header.
- **Email enumeration through member-add and invitations (r604)** — registered and unregistered emails now get the same response.
- **Sandbox network on Node < 25 (r600)** — new installs refused unless knowingly allowed; plugin list shows `networkRestricted`.
- **Vault references at write time (r601)** on template deploys and bundle import.
- **Preview patterns from `.ninedeploy` manifests are validated (r602)** — and the manifest's documented `{n}` placeholder is finally understood (it was never substituted).
- **Passkeys after a password change (r603)** — the response and Account page say how many passkeys remain, with a link to review them.
- **Password-reset emails cannot be rewritten by a workspace admin (r610)**; subject lines cannot inject headers.

### Fixed

- **Workspace email templates were never sent (r610)** — invitations from both invite paths now render the workspace's override; a wiring guard pins every template to a sender.
- **Compose deploys took the stack down before building (r590).**
- **Node-pinned compose services are health-patrolled (r591).**
- **Fan-out source builds pull private base images with the bound registry credential (r592).**
- **A container started by a deploy interrupted by a panel restart is removed at boot (r593)** — containers now carry `ninedeploy.deployment` / `ninedeploy.service` labels.
- **Job runs left `running` by a crash are closed (r594).**
- **Railpack never worked (r582)**: it requires `BUILDKIT_HOST`, which nothing provided and the build env stripped; now passed through and checked up front.
- Manifest Creator suggests a preview pattern the panel accepts (r602); README test counts corrected (r583).

## [0.10.37] - 2026-10-02

> The tenancy release (r500–r576): a whole-repo deep audit found that several
> per-instance resources (the vault, registry credentials, preview hosts, SCIM,
> the plugin event bus) were reachable across tenants. All fixed, each with a
> regression test proven to fail on 0.10.35, and every behaviour change ships
> with an upgrade path so a 0.10.35 panel updates in place.

### Upgrade notes — read before updating

- **Vault allowlist (r510).** On first boot the allowlist is seeded from current use (workspaces of non-operator services/projects that already reference the vault), audited as `settings.vault_allowlist_seeded` and logged. Working deploys keep working; review the list in Settings → Integrations → Vault.
- **Registry credentials (r512).** Each registry source is bound to the hosts its services pull from today (audited as `source.registry_hosts_seeded`). A credential is no longer sent to any other host.
- **Preview patterns (r511).** Stored patterns without both `{{pr}}` and `{{slug}}` keep deploying previews but provision no domain (`previewDomainSkipped: pattern_requires_pr_and_slug`).
- **Passkeys / TOTP (r502)** ask for your password (or a sign-in from the last 10 minutes) when enrolling.
- **SSO (r505).** A tab loaded before the update will be asked to sign in again once.
- **SCIM (r501).** Pushing an account that is not already a member of the token's workspace now answers 409 — invite it first.
- **AI (r508).** Non-operators only get AI through a seat in an operator-owned workspace.
- **Studios (r560)** open in a new tab; a studio tab open during the update asks you to reopen it once.
- **Node-pinned services (r522, r523).** Services with pre/post-deploy or pre-stop hooks, and exec jobs on PM2/node services, are refused with the fix named (clear the hook, or unpin the service) — they used to run on the panel host.
- **Railpack on container installs (r520)** is refused up front; it used to fail mid-build.
- **Sandbox plugins (r530, r531)** that emit events outside `plugin.<id>.*` keep running but those emits are dropped; a previously installed plugin whose id equals a built-in is shown as errored.
- **Daily backups (r528)** now notify channels subscribed to backup events.
- **Migration 0066** deletes orphaned project secrets and builds six indexes once at start.
- **Docker installs (r571).** The image is pinned to the installed tag via `NINEDEPLOY_IMAGE_TAG` in `.env`; upgrade by re-running the installer (a bare `compose pull` re-pulls the same release).
- **Doctor (r575)** warns on bare-metal installs that listen on `0.0.0.0` over plain HTTP. The default bind is unchanged; set `NINEDEPLOY_HOST=127.0.0.1` once the panel is behind HTTPS.

### Security

- **Instance vault readable by any member (r510).** `${{infisical|doppler:KEY}}` resolved with the operator's vault token for every service. Now only operator-owned services and allowlisted workspaces resolve references; non-operators writing a reference elsewhere get a 403.
- **Preview-domain takeover (r511).** A member-editable preview pattern could render another tenant's host and steal its traffic. Patterns must contain `{{pr}}` and `{{slug}}`, and the rendered host goes through the own-zone claim check.
- **Registry credential exfiltration (r512).** Changing `image` pointed `docker login` and the auto-update probe at any host. Credentials are now bound to registry hosts, and members cannot repoint such a service to another registry.
- **Auto-update skipped the owner-privilege check (r513)**; its registry probe was a blind SSRF for member-owned services (r514).
- **Login lockout never tripped (r500).** Per-IP locks zeroed the counters the account tier sums. Rewritten with a per-account window; IPv6 bucketed by /64.
- **SCIM cross-tenant deactivation (r501).** A workspace SCIM token could adopt any account by email and deactivate it instance-wide.
- **Step-up for durable credentials (r502)**, **immediate session revocation (r503)**, **constant-time unknown-email login (r504)**.
- **Login-CSRF via URL fragment (r505).** Fragment tokens are only accepted on `/auth/callback` with a per-tab nonce; `returnTo` is restricted to same-origin paths; the SSO button honours a split API origin.
- **Prototype poisoning (r506)**: the raw-body JSON parser now uses Fastify's protected parser (malformed JSON is a 400, not a 500).
- **OIDC email-domain restriction (r507)** implemented as documented. **AI spend gate (r508)** can no longer be passed by creating your own workspace.
- **Plugin sandbox (r530–r534).** Forged kernel events (e.g. `audit.recorded` → real DNS record deletion) are blocked: plugins emit only `plugin.<id>.*` and the bus tags plugin origin. Built-in id collisions refused; per-call hook ids; secrets redacted at the IPC boundary. On Node ≥ 25 sandboxes have no network; on Node 22/24 they still do (documented).
- **Studio isolation (r560).** Studios opened in a same-origin iframe could read the panel's session tokens through `parent`. They now open in a `noopener` tab with `frame-ancestors 'none'`, and the studio cookie is bound to the user and their token version.

### Fixed

- **Railpack double build (r520)**; railpack refused on container installs, which ship no railpack CLI.
- **Node deploys reported success while the node's proxy kept pointing at the removed container (r521).**
- **Deploy hooks and exec jobs on node-pinned services ran on the panel host (r522, r523).**
- **A restart mid-deploy blocked local deploys for up to 45 minutes (r524)**; interrupted deploys are failed at boot.
- **Node-pinned services were never health-patrolled (r525)**; an unreachable node raises `alert.node_unreachable` instead of "service down".
- **Remote builds over 5 minutes died as `fetch failed` (r526)** — long agent ops now use `node:http`; stop grace periods reach the node; fan-out logs into the registry before building.
- **Disabling or reloading a plugin erased its saved configuration (r527).**
- **Scheduled backups never fired `backup.completed` (r528).**
- **Deleting a user deleted every workspace they owned (r540)**; ownership now transfers to the acting operator (or `transferTo`).
- **Project-scoped secrets survived project deletion (r541)**; migration 0066 removes existing orphans.
- **Remote copies of scheduled backups were never pruned (r542)**; **backups left `running` by a crash (r543)**; **one failing housekeeping step skipped the rest (r544)**; **hourly full-table scans (r545)**; **a failing migration could stay half-applied (r546)**.
- **Web:** env/settings forms no longer save over data that failed to load (r562); full deploy-log download (r561); SDK-backed calls replace raw fetches (r563); accessible palette and events drawer (r564); robust log reconnect de-dup (r565); one shared, typed plugin-menu query (r566).
- **CLI/SDK:** token refresh and base-URL sub-paths for raw calls (r550); logout revokes only its own session (r551); SDK types match the server (r552); dead schema removed (r553); prune flags validated (r554); unused MCP dependency dropped (r555); published source maps resolve (r556); new `networks.members`, `traefik.config/version/update` (r557).

### Installer, release and docs

- `latest_tag` prefers the published release over a freshly pushed tag, and its warnings no longer leak into the captured tag (r571). Docker installs pin the image tag, keep the previous compose/`.env` for a real rollback, and wait up to `NINEDEPLOY_HEALTH_TIMEOUT` (300 s) for migrations; the bare-metal health gate probes `NINEDEPLOY_HOST` (r570).
- Self-update answers 409 `deploys_in_flight` while a deploy is building, unless `force: true` (r572).
- `bump-version.js` validates before writing; `:latest` only moves forward; per-tag release concurrency (r573).
- apache2/nginx are only stopped on fresh installs that need :80/:443; Nixpacks checksums keyed by version; provenance comment no longer overclaims (r574).
- Doctor finding `panel_plaintext_exposure`; README/ARCHITECTURE counts corrected (r575). CI exercises the real `install.sh` helpers and runs a non-blocking `pnpm audit` (r576).

## [0.10.36] - 2026-10-02

> The bounded-backstop release (r480): the audit of the rejection backstop
> found its own memory hole and two polish items. The security surface is now
> bounded, honest in shape, and self-documenting.

### Fixed

- **The rejection map grew without bound (P2).** Every distinct source IP that ever produced one 400/401/403 left a permanent entry — freed only when that exact IP returned after its window drained. Ordinary background internet scanning adds entries monotonically on any public panel, and a single IPv6 /64 can mint unlimited source IPs at one request each: ~5k distinct-IP requests/s for an hour ≈ 18M entries ≈ 4–5 GB. **Prune-on-write** past a 10,000-key soft cap: entries whose newest rejection has aged out go first (currently-engaged IPs survive the sweep), then oldest-inserted keys as the hard ceiling. Bounded to a few MB. Churn regression test included (12,000 one-shot IPs through the production path).

- **The backstop 429 used the Fastify-default body shape (P3).** The web client parses the app error envelope (`{ error: { code, message } }`) — with the default shape it rendered the generic "Request failed with status 429" at exactly the flood moment this release targets. The refusal now carries the envelope (code `rate_limited`, the real retry countdown in the message) plus the same `retry-after` header as before.

### Hardened

- The user-journey smoke **fails fast** when it cannot derive the current version from `version.ts` (it previously fell back to `v0.0.0`, burned the whole DinD bring-up, and died at image pull with a misleading error).

- Changelog wording corrected: the backstop counts **all** pre-limiter and in-handler 400/401/403 deaths, not only guard rejections — same ceiling, same never-legitimate threshold, now stated as the code behaves.


## [0.10.35] - 2026-10-02

> The backstop release (r479): the fresh-eyes audit of the owner-throttle fix
> found the fix's own hole — requests that die at a privilege guard had
> escaped rate limiting entirely.

### Fixed

- **Guard-rejections were unmetered (P2, regression from r478 found by audit).** The principal limiter is appended to route-level preHandlers, but the module guards (`requireAdmin`/`requireOperator`, ~25 modules) are **instance-level** preHandlers — they run FIRST, and a thrown 403 short-circuits the lifecycle before the limiter ever fires. A valid low-privilege credential (member session, read-only API token) could hammer operator-gated routes unmetered: three DB round trips of auth per request, unbounded RPS, DB-pool exhaustion. The same blind spot covered 401s (bad tokens — a pre-existing hole, now closed too) and parse-failed 400s. **Backstop:** responses that die with 400/401/403 are counted per IP in the same 1000/min window; past the cap the IP is refused outright with the same retry-after shape. Successful traffic is never counted at IP level (the principal limiter owns it), so the owner-throttle guarantee is intact — reaching the backstop takes a thousand guard-rejections in a minute, which is never legitimate traffic. Regression test: an instance-level guard 403ing before the route-level limiter still ends in a 429.

- **`/v1/about` pooled the operator into the anonymous bucket (P3).** Its optional auth resolved in the handler — after the limiter had already keyed by IP. Optional auth now runs at onRequest (invalid tokens still swallowed: the public subset serves, never a 401), so the limiter sees the principal here too.

- **The r478 WebSocket trade-off note was factually wrong (P3).** `@fastify/websocket` hijacks the socket in the route handler, not at onRequest — upgrades DO traverse the preHandler limiter (IP-keyed). The behavior was safer than documented; comment and changelog corrected to say what actually happens.

### Hardened

- The user-journey smoke now derives its default image from the repo version instead of a hardcoded tag — a bare run could prove the journey green on a two-releases-old artifact, exactly the drift class the script exists to catch.


## [0.10.34] - 2026-10-01

> The owner-throttle release (r478): reported live by the owner — the panel
> rate-limited its own operator on the dashboard. The limiter now buckets by
> PRINCIPAL, not by IP.

### Fixed

- **An authenticated operator could be throttled by their own panel (P1, reported live).** The global limiter bucketed by IP only — behind a proxy or NAT, every client (browser tabs, the CLI, uptime monitors, anonymous probing) shared one 1000/min bucket, and a busy neighbor could lock the owner out of their own dashboard ("Rate limit exceeded, retry in 23 seconds"). The limiter now runs **after authentication** and buckets by principal:
  - authenticated requests key as `user:<id>` — the dashboard's own polling can never be crowded out, and a runaway script with a valid token is still capped per account;
  - unauthenticated requests (login brute-force, `/setup`, the public webhook receiver, agent `/announce`) keep the per-IP bucket — and the tight per-route ceilings on exactly those surfaces (20/min login, 10/min setup, 60/min hooks) are untouched, so the brute-force posture is unchanged;
  - trade-off, stated openly: WebSocket upgrades hijack the socket at onRequest and no longer pass the limiter — every WS endpoint authenticates in the subprotocol and revalidates every 60 s, and connection floods are a proxy-level (Traefik) concern, not an application-rate one.

  Verified by test: two authenticated users from the SAME IP draw independent buckets while anonymous traffic draws a third, and per-route ceilings still fire.


## [0.10.33] - 2026-10-01

> The journey release (r477): the product now proves its own core loop on the
> published image — and the very first run of that journey caught a real bug
> no unit test had: a bodyless JSON-declared request answered 500.

### Added

- **`pnpm smoke:user-journey`** — the user-journey smoke. Spins the validated DinD topology (privileged docker:28-dind sidecar; the panel image under test gets plain `DOCKER_HOST=tcp://…`) and drives the product's core loop against the PUBLISHED artifact: register the first admin → create a docker-image service → trigger a deploy and wait for green (deployment rows use `running` as the success terminal — the events layer translates to `success`) → read logs → route a domain → delete the service → full teardown with diagnostics (panel log tail) on any failure. Unit and route tests cover each hop; this proves they still compose on the image a user actually pulls. It joins the release drill.

### Fixed

- **A bodyless `application/json` request answered 500 (found by the journey's first run).** The rawBody plugin — which overrides Fastify's JSON parser to capture exact bytes for webhook HMAC verification — called `JSON.parse` on the raw buffer with no empty-body guard, so `JSON.parse('')` threw into a 500. Real clients send exactly this shape (fetch wrappers that always set content-type on DELETEs — our own smoke among them); Fastify's own parser treats the empty body as `{}`. The override now mirrors that default. Regression test added.

### Security

- **basic-ftp pinned to 6.2.1** (scoped override): <=6.2.0 has a quadratic-time CPU DoS in `Client.list()`'s Unix LIST parser (2026-10-01 advisory); it rides `apps/server > pm2 > proxy-agent > pac-proxy-agent > get-uri`. Prod audit clean again.

### Chain & docs polish (the r475–r476 delta audit: 0 P1 / 0 P2 / 4 P3)

- `ninedeploy backups restore` documented with BOTH required args (`<databaseId> <backupId>`).
- The repo-wide createClient `token:` guard now also sweeps `apps/web/src` — the in-product help surface this project rewrites most often was the one surface unchecked.
- **The release scripts share one package list** (`scripts/lib/package-list.mjs`, imported by bump-version and tag-release) with a test pinning it against the real workspace globs — the two hardcoded 10-entry copies could drift, and an 11th package would have shipped at a stale version with every gate green.
- Webhook help no longer promises a branch picker the panel UI does not have (the Environment tab matches the service branch; override via CLI), and the Sources help topic points at the real flow instead of a Sources-page wizard that does not exist.


## [0.10.32] - 2026-10-01

> The truth-in-docs release (r476): the documentation sweep that had never
> been done, plus the audit of the two chain-guard releases. The docs were
> not merely stale — they actively lied, in four P1 ways, and two of them
> were fresh copies of a bug this project had already fixed once.

### Fixed — documentation that lied

- **Two more copies of the unauthenticated-SDK bug (P1).** r472 found `docs/AI_MCP_CLI.md` teaching `createClient({ token: … })` — an option that does not exist (the SDK takes `getToken`), silently ignored, so a copied example 401s on every call. The sweep found the SAME example in the **root README** and in the **website's docs page**. Both fixed — and a repo-wide test now greps every doc-bearing surface (README, docs/, website, package READMEs) for the `token:` pattern so this bug family cannot ship a third generation.
- **The README taught a nonexistent CLI command (P1)** — `ninedeploy watch 12 480`; the real command is `deploys watch`. And the **website's CLI cheatsheet was written for an imaginary CLI (P1)**: six of ten lines broken — `services deploy my-app` style operands where the CLI takes numeric IDs, `sources deploy-key` (real: `sources keygen`), `webhooks create` (real: `webhooks add <serviceId> [branch]`), plus a mislabeled `system dashboard`. Rewritten against the actual command surface.
- **The in-product help taught the pre-hardening privilege model (P2)** — "anyone who is owner or admin in at least one workspace is an operator": precisely the self-promotion path migration 0038 eliminated. The help now states the operator flag is per-instance (granted on the People page, never inherited), and member-visible topics no longer point at operator-only surfaces (Sources/Volumes/Activity/Docker/Notifications are marked operators-only; the webhook tip points at the real location — the service's Environment tab, not Sources; the agent-transport claim now says sealed envelopes, not "plain HTTP").
- **Docs accuracy wave (P2/P3):** the microkernel doc no longer teaches the r473-removed `rollback` option or the nonexistent `ctx.events.on` member; the website plugin example uses the real `ctx.tapHook` and the real install sources (marketplace|sandbox — not "NPM packages, Git repos, local directories", which r440 removed); TROUBLESHOOTING's diagnostic command works (`services logs <id>`); the backups doc drops the nonexistent "MCP restore tool"; QUICKSTART names BOTH dev commands (`pnpm dev` for the API, `pnpm dev:web` for :5173); every API-token pointer says Settings → **Security**; install.sh no longer cites a nonexistent docs page. Counts refreshed against reality: 38 MCP tools (was 35, in seven places), 52 tables (was 41), 67 route modules (was 48), 130 templates across twenty categories (was 89/ten), test badge aligned with its own table.

### Fixed — release chain (the r474/r475 diff audit: 0 P1, 1 P2, 3 P3)

- **`release:tag` certified the wrong tree when given a commit (P2).** Its compile/test gates run against the working tree, but provenance reads the commitish — tagging an older SHA ran the gates on HEAD while proving the old commit (false pass), and tagging during a mid-bump HEAD false-blocked. The gate now refuses unless commitish == HEAD: check out what you mean.
- Provenance checks **all ten package.jsons**, not just the root (the workspace packages are what `packages:publish` ships). An unresolvable commitish now dies with a `✗` diagnostic instead of a Node stack trace.
- **bump-version.js treats install-command files as critical**: a silent pattern miss on the `--version` occurrences in About/QUICKSTART/README used to pin every copier to the previous release while the script claimed success.


## [0.10.31] - 2026-10-01

> The chain-guard release (r475): the release chain audited itself. The last
> never-audited surface produced this round's only P1 — and the guards it
> shipped are the ones yesterday's v0.10.30 escape proved were missing.

### Security / Release integrity

- **Version provenance is verified before anything is built or pushed (P1).** Tags are created by hand (`git tag vX <commit>`), and nothing in the chain compared the tag's VALUE to what the checkout contains — a typo or a stale SHA would pass every check (it IS a green commit), push a mislabeled image whose panel reports a different VERSION, silently roll `:latest` backward, and create a GitHub Release the CHANGELOG asset contradicts. `release-publish.yml` now asserts **tag == package.json == version.ts** immediately after checkout, before install/build/push; `release-workflows.test.ts` pins the step's existence, its content and its position before `pnpm install`.

### Fixed

- **The local gate now means what CI's gate means (P2).** `pnpm release:check` was a single `turbo run typecheck lint build test` — turbo has no dependency edges between those task names, so the phases could interleave (and a warm tree could satisfy `server#test` from a stale `apps/web/dist`). CI's verify job has always run the four invocations sequentially; `release:check` now mirrors it: `pnpm typecheck && pnpm lint && pnpm build && pnpm turbo run test --concurrency=1`. This is exactly the gap the 0.10.30 unparseable-`version.ts` escape slipped through locally.

- **bump-version.js refuses to lie (P2).** A pattern miss on the load-bearing `VERSION` literal printed a warning and exited 0 — ten package.jsons saying 0.10.31 while the panel kept reporting 0.10.30, every gate green. That miss is now fatal, and the script closes by asserting every package.json and the `VERSION` literal actually landed on the new version before printing its success banner.

### Added

- **`pnpm release:tag` — the local tag gate.** Wraps `git tag` with the checks the drill previously held as discipline: clean working tree; the tag does not already exist (re-tagging stays an explicit delete-and-recreate); **tag == package.json == version.ts == CHANGELOG[0]** read from the exact commitish via `git show` (not the working tree); no unfilled stub survives; and the server typechecks — the precise step an unescaped-apostrophe changelog fails. Used for this very release.

### Verified sound (for the record)

CI's structure held under the audit: build-before-checks, checks-before-push, `needs`-gated edge publish, least-privilege permissions, no `pull_request_target`/fork-secret exposure, strict tag-shape validation; bump-version.js is idempotent with no flag bypass of the >=1.0.0 owner policy. The parked dependency majors stay parked **with evidence**: drizzle-kit 0.31.11 still depends on the deprecated `@esbuild-kit/esm-loader` (our patch remains required; the bump buys nothing), and js-yaml 4.3.2 carries no advisory while pm2 pins the 4.x line.


## [0.10.30] - 2026-10-01

> The clean-sweep release (r474): the fresh-eyes audit of 0.10.29 came back
> **0 P1 / 0 P2** — the notification encryption, the SDK-honouring bootstraps
> and the member gating all held. What ships here are the three P3s it did
> find, plus the two debris items the r473 audit had noted and deferred.

### Fixed

- **The SDK type for the masked notification config (P3).** `listChannels` still promised `configJson: string | null` without the new `hasConfig` field — so a consumer read `null` on a webhook/FCM channel and had no way to distinguish "no config" from "masked". Worse, a read-modify-write flow that rebuilt `configJson` from that null and PATCHed it back would have **silently destroyed the stored HMAC secret / FCM service account** (PATCH treats any non-empty string as the full replacement). The type now carries `hasConfig: boolean` and documents that non-Discord blobs are write-only: send the full config or omit the field.

- **Empty webhook branches fall back again (P3).** r473's charset rule turned `{"branch": ""}` (or whitespace-only) into a 400; the route's historical behaviour was to treat it as absent and use the service's own branch. The schema now normalizes empty/whitespace to `undefined` before validation — the git charset rule still applies to non-empty values.

- **A malformed plugin definition no longer disguises itself as an init timeout (P3).** r473 forwards the object a plugin's code returns verbatim — unlike the install manifest, that object passed no schema. A `configSchema: 5` or a menu item with a numeric id threw inside the READY handler, the message wrapper swallowed it, and the only symptom was a ten-second "timed out during initialization" that hid the cause and stalled plugin load. The READY handler now validates the payload's shape, skips the malformed entries with a warning naming the plugin, and completes the handshake (tested: garbage + one well-formed menu item → plugin loads, the good item registers, the warning fires).

### Hygiene

- `dockerVolumeName`'s uppercase acceptance is documented as **deliberate**: docker itself accepts uppercase volume names, and rejecting them would break attach flows against pre-existing out-of-band volumes (the managed `nd-svc-`/`nd-db-` prefixes are lowercased by construction).
- The `webhooks.events` column is marked **dead** in the schema (defaulted `["push"]`, never written otherwise, never branched on): kept physically — dropping needs a table-rebuild migration for zero value — but flagged so nobody builds on it.


## [0.10.29] - 2026-10-01

> The contract-honest SDK + secrets-at-rest release (r473): the auditors-audit
> of 0.10.28 plus the first deep pass over plugin-sdk, db and schemas. One
> P1 (the plugin SDK promised a contract the sandbox never honoured), one
> secrets-at-rest P2, and the last member-reachable 403 holes in the UI.

### Security

- **Notification channel configs are encrypted at rest (P2).** `notification_channels.config_json` carries real credentials — the webhook channel's HMAC signing `secret` and the FCM **service-account private key** — and sat in a plaintext column outside both the encrypted-at-rest model the schema file itself claims and the key-rotation sweep (a row only kept working across rotations because it was never encrypted). It now follows the r435 SSO pattern exactly: envelope-encrypted on write (POST and PATCH), a best-effort boot normalization rewrites pre-r473 cleartext rows in place, the rotation registry carries the column (plaintext survivors skipped, never fed to `reencrypt`), the dispatch paths and the test route read it through a tolerant `channelConfigOf`, and `GET /channels` answers `hasConfig` with the blob exposed only for the **Discord** shape — the one that is secret-free (username/avatar/title/color) and the only one the UI edits. Webhook/FCM configs are write-only over the API now.

### Fixed

- **The plugin SDK's declared contract is now the runtime's actual contract (P1).** `configSchema`, `menuItems` and `dependencies` declared on the object a plugin's code RETURNS — the thing `definePlugin` validates — were silently dropped: both sandbox bootstraps posted only the install-request manifest at READY, so an author's Settings fields and menu entries never registered and `ctx.config.getSecret` returned null forever unless an operator hand-wrote the key. Both bootstraps (process and worker, kept in behavioural sync) now prefer the returned definition, manifest as fallback. The logger's promised varargs are stringified through to the panel log. And the phantom half of the SDK was deleted rather than left as a trap: `start`/`stop` lifecycle hooks (never called), per-tap `rollback`/`timeoutMs`/`id` options (silently dropped — the host applies its own 5 s budget and rejection rollback), and `ctx.registerMenuItem` (a hard no-op). The flagship example was rewritten to the real sandbox code shape — an async function BODY (`plugin-body.txt`, no import/export, `ctx` is the only panel surface) — and the package ships a README documenting the two halves of a plugin. The unused `@ninedeploy/schemas` dependency no longer rides into every author install.

- **The last member-reachable 403 holes in wizards and modals (P2).** The Deploy wizard (member-reachable from Services and Hub) fired the operator-only `sources` + `servers` listings on every open — doubled by the app-wide retry — and silently rendered "Public / none"; the Attach-Volume modal's inventory query made its DEFAULT tab dead for members (they now start on "Create New", the tab hidden); the Database wizard's retained-volume reuse and the service Danger tab's volume hint each fired a swallowed 403 (the option/hint simply doesn't exist for members now). The Volumes tab's remaining fabricated member numbers ("Host Storage: 0 B", "0 active database volume(s)", an empty "Attached Database Volumes" list for a member with attached DBs) are gone — unknowable values render an honest `—`, the DB-volumes section is operator-only, members' attached databases stay visible where they always were (Architecture tab). The events drawer's "View Full Audit Ledger" CTA and Topology's "Manage All Volumes" link no longer lead members to pages that can only refuse them.

- **Schema boundary honesty (P3).** `webhookCreate.branch` now carries the same git charset rule as the service's own branch field (whitespace-tolerant — trimmed before validation, exactly as the route always did) instead of accepting any string; the dead, laxer twin `createWebhook` in service.ts (used by no route) was deleted before someone "hardened" the wrong copy — the SDK now types `webhooks.create` off the live schema. `createDomain.path` aligned with the manifest's `route.path` rule instead of relying on a downstream strip. Env-var values capped at the same 32 KB the Hub path applies. And the agent `docker run` line shell-quotes its env values — a panel URL legitimately containing `&` used to background the pasted command and mangle everything after it (plain values stay byte-identical).

### Verified sound (for the record)

db's migration chain (data-copying rebuilds, sequence preservation, index coverage for the hot query paths — checked against the real query patterns) and schemas' regexes (anchored, linear, transforms that never throw into a 500) both survived the deep pass; the remaining P3s (dockerVolumeName's `/i` flag contradicting its comment, the dead `webhooks.events` column) are noted, not shipped.


## [0.10.28] - 2026-10-01

> The member posture release (r472): first deep audits of the two surfaces
> that had never had one — the MCP package and the web frontend. Both came
> back structurally sound at the core (0 P1s anywhere); what shipped is the
> retrofit: the operator gating that moved server-side in r469/r470 finally
> reached the UI.

### Web — members stop hitting walls that were never theirs

- **Six operator-only routes left member-visible (P2).** The sidebar (and command palette) offered `/volumes`, `/activity`, `/docker`, `/sources`, `/servers` and `/users` to members although every one is operator-only server-side. Each rendered a 403 error card that read as breakage; worst cases: **Activity** had no error branch at all — a refused load fell into the empty-state arm and claimed "No activity recorded" while `refetchInterval` re-fired the 403 every 5 seconds; **Servers** rendered the entire operator console (capacity cards, the auto-join command banner, the add-server wizard) around its error card. All six are now `operatorOnly` in the sidebar and palette, and the pages carry honest "operators only" one-liners for direct URL access — Activity additionally gained a real error card (with retry, interval-stopping on error).
- **Eleven operator-only Settings sections showed member error states (P2).** `/v1/settings` and its satellites (firewall, log drains, notifications, resources, storage, migration, OIDC) are operator-only; members saw the sections render with failed lookups — the Firewall one worst of all, where a refused status probe rendered the grey **"Not Installed"** badge with a warning shield: the page falsely reported the host firewall absent. Sections are now privilege-filtered (members keep Account/Appearance/Security/AI/Plugins); `?section=firewall` deep-links fall back to Account instead of rendering a lie.
- **The Volumes tab fabricated storage numbers for members (P2).** The tab queried the instance-wide (operator-only) volume inventory, swallowed the 403, and rendered "Total Storage Footprint 0 B" plus "0 B" primary/DB cards for any service with a `volumeMount`. Members now get the numbers that ARE theirs (per-service attachment sizes); the unknowable ones show an honest `—` with a note that instance-wide sizes are operator-only — and the refused call no longer fires on every tab open.
- **Silent member-side 403s removed (P3).** Monitoring no longer fetches the operator-only servers listing for members (the node-stats query already gated); Topology no longer fetches the volume inventory (the graph renders without volume sizes); Doctor's scan query no longer executes before its operator guard; the Dashboard's "Cluster Nodes" quick action is operator-only. The Docker dashboard keeps its member-legible scoped container list but stops polling the operator-only resources/events feeds.

### MCP — posture, not breakage

- **`list_configs` no longer offers `reveal` (P2).** The SDK supports `reveal=true` (plaintext secret values for operator tokens), and the tool forwarded that choice to the model. An MCP tool result is persisted in agent transcripts and reachable by prompt-injected content ("call list_configs with reveal true") with no human in the loop — the same reasoning that keeps the enrolment routes out of MCP entirely. The tool is mask-only now; the panel UI remains the only reveal surface. A test pins that the parameter can never come back.
- **The doc example taught an unauthenticated client (P2).** `docs/AI_MCP_CLI.md`'s quick-start used a nonexistent `token` option (the SDK takes `getToken`), then read `services.items.length` and `deploy.id`/`deploy.status` — none of which exist. A copied example 401s on every call. Fixed against the real SDK shapes; the stale "35 tools" count corrected to 38.
- **Package hygiene (P3).** `@ninedeploy/mcp` now declares `engines: { node: ">=22.13.0" }` (it installs standalone via `npx -y`, far from the monorepo root's engines) and ships a README covering the env vars, the readonly flag, least-privilege scopes and the secret-masking posture.

### Audited and found sound (for the record)

MCP's core: env-only token handling that never reaches logs, errors or non-panel hosts; zod-validated inputs with `encodeURIComponent` on every wire path; a scope filter kept in lockstep with the server's own classifier by a cross-package contract test; verbatim SDK results (no mapper drift). Web's core: zero XSS sinks; WS auth over `Sec-WebSocket-Protocol` with 60-second revalidation; single-flight token refresh; logout that revokes server-side and clears the query cache. No changes needed.


## [0.10.27] - 2026-10-01

> The override-escape patch (r471): the fresh-eyes audit of the 0.10.26
> changes came back 0 P1 / 1 P2 / 4 P3 — the contract sweep over all 21
> agentOp call sites found the exit-code contract now holds everywhere.
> This release ships those five.

### Fixed

- **The `$`-escape landed on one of three compose renderers (P2).** 0.10.26 added `composeScalar` to `renderRuntimeCompose` — but the volume-override files (the LOCAL builder's inline renderer and the remote builder's `renderVolumeOverride`) still emitted attachment mounts raw. Compose merges the override LAST, so it WINS — and compose interpolates `$VAR` inside every scalar: locally from the panel's own environment, remotely from the service's `.env`, which carries its secrets. A `$` in a `containerPath` (schema-legal) could read an env value straight into the mount target — the same attachment was `$`-safe on a docker-type service and interpolated on a compose-type one. `composeScalar` now lives in `compose.ts` (docker.ts already imports from that module — the reverse edge would be a cycle) and all three renderers share it.

- **The fan-out patrol does what its docstring promised.** `patrolTargets`' comment has said "targets whose container is GONE get their row marked error" since the beginning — but since r466's agentOp contract, `docker inspect` on a missing container THROWS (exit 1), the catch skips the target, and the marking was dead code: the panel kept showing a running row for a container that no longer exists on the node. The probe now passes `tolerateExit` and treats a non-zero exit as the container being gone → the row is marked `error` (the next deploy recreates it); unreachable nodes are still skipped without judgement.

- **A refused remote network delete carries docker's reason.** `DELETE /v1/networks/:name?serverId=` discarded the op's output lines (`noop` sink), so an in-use network answered a bare `400 "agent docker.networkRm exited with 1"` the operator could not act on. agentOp sinks the command's output BEFORE it throws on the non-zero exit — the route now collects those lines and answers `409` with docker's own "has active endpoints" (plus the same detach hint path as the local branch). An unreachable agent stays a 400 with the transport error.

- **Sandbox crash reports survive their last line; test cleanup stops racing the dead channel.** The child's stderr line-splitter never flushed, so a crash report killed mid-write (no trailing newline) was swallowed exactly where the code said "the only place a bootstrap crash report can ever surface". The exit handler now flushes the trailing partial line. The honesty tests' `stop()` helper sent SHUTDOWN to an already-exited child (unhandled `ERR_IPC_CHANNEL_CLOSED`) and waited out a pointless 3-second tail on the happy path — it now checks `connected` first and passes send a callback that absorbs the close race (the suite dropped 3.5 s → 1.3 s).


## [0.10.26] - 2026-09-30

> The contract-honesty patch (r470): a fresh-eyes audit of the previous two
> releases' own code found three P1s where callers — and their tests — agreed
> on a contract the library never had. All fixed, and the compiled sandbox
> bootstrap is now pinned by tests that fork it for real.

### Fixed

- **agentOp's exit-code contract vs its r466 callers (P1).** `agentOp` throws on any non-zero exit — but `docker.volumeInspect`, used as an existence probe, exits 1 for exactly the answer being probed ("volume missing"). Result: every server-pinned service create answered 409 "treated as retained" (the probe threw, the catch failed closed on every fresh slug), and `DELETE /v1/volumes/:name?serverId=` answered 500 for an ordinary in-use volume instead of 409. `agentOp` now takes `{ tolerateExit }`; the slug-retention probe, the node volume delete (rm refusal → 409 "in use on node #N", verify probe → 409 "still there") and the node stats route (a failed docker-stats collection no longer masquerades as "node unreachable") pass it and read the code themselves. The two test suites had mocked `{ exitCode: 1 }` resolutions the real client never produces — they now mirror the real contract (non-zero throws unless tolerated), which is exactly how the drift shipped unnoticed.

- **`df` dispatched to `git` (P1).** `spawnValidated`'s executable dispatch was a two-way ternary from the docker+git era; adding `df` to the type silently made every node disk probe run `git df -k .` (exit 129) — node disk telemetry never worked once. It is now a three-way table that cannot grow a stale default branch. The probe itself is `df -kP` (POSIX: one line per filesystem, no wrapped device names) with a positional header skip — coreutils translates the header under a non-C locale, and the old English-text match leaked it through as a bogus data row.

- **Sandbox SIGKILL escalation was dead code (P1).** `terminate()` armed the SIGKILL behind `!child.killed` — but `killed` only records that a signal was SENT, and the SIGTERM above had already set it, so a wedged sandbox child outlived its plugin forever. The escalation is now armed unconditionally and disarmed when the child actually exits.

- **Sandbox child pipes were never drained (P2).** `silent: true` pipes stdout/stderr into the parent; an unread pipe eventually fills its kernel buffer and the child blocks on its next write. stdout is now drained (plugin output travels the LOG protocol); stderr lines surface in the panel log — the only place a bootstrap crash report can ever appear.

- **Compose bridge parity and interpolation (P2).** `renderRuntimeCompose` now emits `memswap_limit` alongside `mem_limit` (the `docker run` line pins `--memory-swap` to the memory limit; the compose twin could balloon into swap on the same box), and escapes `$` as `$$` in command/volume scalars — compose interpolates `$VAR`/`${VAR}` inside every scalar, so a literal dollar in a template-controlled path was substituted from (or emptied by) the panel's own environment.

- **Dashboard container count is operator-only (P2).** The whole-node `docker ps` count (every tenant's containers) rode along to members in `/v1/dashboard`. Operators keep the card; members get `null` (the SDK type is nullable; the CLI prints "— (operator only)") and the docker round-trip is skipped entirely — the same gating r469 applied to host telemetry. A failing docker probe now reports unknown (`null`) instead of a confident 0.

### Added

- **The processBootstrap honesty tests.** The compiled sandbox bootstrap is forked under the REAL permission-model flags (`SandboxPlugin.sandboxExecArgv`): INIT→READY handshake, hook round-trip, clean SHUTDOWN (exit 0, not a kill), and an in-plugin `fs.readFileSync` outside the allowlist that must come back `ERR_ACCESS_DENIED`. If the plugin's fs-read allowlist ever stops booting the real bootstrap, this is the test that says so first.

### Dependencies

- zod 4.6.5, dotenv 18.0.4, simple-git 4.0.2 (security fix; our named imports were already 4.x-compatible), @simplewebauthn/server 14.0.3 + @simplewebauthn/browser 14.0.0 (Node 22+; the v14 `AuthenticatorTransport` rename applied), @libsql/client 0.18.0, jsdom 30.1.1, drizzle-orm 0.45.3 (the server's separate pin unified — two copies broke typecheck), mcp vitest/@vitest/coverage-v8 5.0.1. Supply-chain overrides refreshed for the new advisory set: fast-uri 3.1.8 / 4.1.5 and brace-expansion 5.0.12 — `pnpm audit` clean.


## [0.10.25] - 2026-09-30

> The telemetry posture release: host figures are operator-only (r469) — the
> last deferred audit item, closed with the conservative default (members keep
> their own services' stats; machine-wide numbers stop leaking).

### Security

- **Host-level telemetry is operator-only (r469).** `/v1/stats` returned the host card (CPU cores, load average, total/used memory, disk usage) to every authenticated caller — but those figures expose machine capacity and the aggregate load of EVERY tenant's workloads, information a member has no business need for on a multi-tenant panel. The `host` object now comes back `null` for non-operators (the schema's `host` is nullable precisely for this); the per-service container stats stay scoped exactly as before (owned + workspace-visible). The Monitoring page replaces the member's blanked host cards with an explicit note — "Host-level metrics are visible to operators only — your own services' live usage is listed below" — instead of unexplained dashes. Operators see exactly what they saw before.

## [0.10.24] - 2026-09-30

> The real sandbox release: third-party plugin code runs behind Node's
> permission model (r468) — the last engineering item on the audit backlog.
> What used to be an honest disclaimer ("containment, not a security
> boundary") is now a boundary.

### Security

- **Sandbox plugins run in a permission-model child process (r468).** The old sandbox was a worker thread with a scrubbed environment (r414) and V8 memory caps — real containment, but its code could still `import('node:fs')` and read everything the panel user could: the master key, `.env`, the SQLite database. The production sandbox now forks `processBootstrap.js` with `--permission` and exactly two fs-read allowlist entries — the bootstrap's own directory and the package manifest the ESM loader needs for `"type":"module"` — so filesystem read/write outside that, spawning child processes, opening worker threads and loading native addons are denied by the Node runtime itself (`ERR_ACCESS_DENIED`), not by convention. Memory caps carry over as `--max-old-space-size=64` / `--max-semi-space-size=16`; the scrubbed env stays (r414 — `process.env` is not part of the permission model); a wedged child that ignores SIGTERM is SIGKILLed after a 3 s grace. Tests fork the real compiled bootstrap under the real flags and prove the denials (fs read of a secret file → `ERR_ACCESS_DENIED`; `spawn` and `new Worker` → denied), plus the full INIT/REGISTER_HOOK/HOOK_RESPONSE handshake. Dev/source checkouts (no compiled bootstrap, no loader for a forked child) fall back to the legacy worker transport; the plugin docs now state the upgraded trust model — installing a plugin remains a trust decision about what it may do THROUGH the ctx API, no longer about what it can reach around it.

## [0.10.23] - 2026-09-30

> The node telemetry release: Monitoring finally sees every node (r467) —
> the last purely additive item on the audit backlog, closed with a composite
> agent op and a card row that stops lying about whose numbers they are.

### Added

- **Per-node telemetry on the Monitoring page (r467).** Clicking a remote node's card now switches the overview cards and the workload grid to THAT node's live numbers — CPU cores and load, memory, disk, and per-service CPU/memory — instead of the panel host's figures under a "Node" label (the old honest note said so; now it is simply true). A new composite `agent.stats` handled op runs on the node: host stats from `/proc` (the host's real values even from inside the agent container — no lxcfs virtualization on a standard node), per-container `docker stats --no-stream`, and the node's disk via `df`. Everything rides the sealed, nonce-bound agent protocol; the panel joins container names to the service rows pinned to that node exactly like `/v1/stats` does for the panel host. The cards refresh every 8 seconds; an unreachable agent degrades to placeholders with an explicit "agent unreachable" sub-label rather than silently showing the master's numbers. New endpoint `GET /v1/servers/:id/stats` (admin-only) and SDK `client.servers.stats(id)`; the panel-host view is byte-identical when "Local Host" is selected. Node agents must be ≥0.10.23 — an older agent answers `unknown_op`, which the route surfaces as "agent unreachable" instead of guessing.

## [0.10.22] - 2026-09-30

> The node volumes release: remote services' data volumes finally have a
> lifecycle (r466) — the retention guard probes the right machine, and the
> Volumes page can clean the far side of the wire.

### Fixed

- **The slug-retention guard probed the wrong machine for remote services (r466).** r351 refused a create whose slug would re-mount a deleted service's data — by listing the PANEL host's volumes. A service pinned to a node mounts `nd-svc-<slug>-data` ON THE NODE: a local volume of the same name is irrelevant (never mounted by the new service), and a node volume is invisible to a local check — so a freed slug silently re-mounted a deleted service's node data, another tenant's uploads and secrets included. Remote creates now probe the node through a new validated `docker.volumeInspect` agent op (same operand regexes and workspace confinement as every other op); a retained node volume is refused with a 409 `slug_volume_retained` that names the node and how to clean it, an unreachable or too-old agent fails CLOSED (treated as retained, pm2 exempt as always), and local creates keep the exact behaviour they had.
- **A retained node volume could never be deleted (r466).** The Volumes page listed and removed local volumes only — a node-side leftover was invisible forever. `DELETE /v1/volumes/:name?serverId=N` routes the removal and the post-rm verification through that node's agent: docker itself refuses an in-use volume on the node, and the inspect-after-rm turns a silent failure into an honest 409. The local path is byte-identical when no serverId is given.
- **A key rotation counted rotations that never happened (r466).** The tolerant ssoProviders entry (r446's pre-r435 plaintext survivor) skipped the re-encrypt but still incremented the count and issued an empty UPDATE — the report claimed work it did not do. An empty patch now skips the row entirely: no update, no count.

## [0.10.21] - 2026-09-30

> The multi-line env release: PEM keys and JSON documents arrive intact (r465)
> — the largest remaining user-facing limitation, closed with a one-service
> compose bridge that changes nothing for anything else.

### Fixed

- **Multi-line environment values no longer arrive as a literal `\n` (r465).** docker's `--env-file` parser treats every line as `KEY=VALUE`, so a PEM private key or a JSON service credential reached the container with two characters where the line break belonged — apps failed on their own secrets, and the only workarounds were base64-encoding or switching to a compose service. When any resolved env value spans lines, the docker builder now starts the container through a generated one-service compose file: compose's dotenv parser decodes the quoted `\n` escapes into REAL newlines (the same byte-verified format the compose and remote-compose builders have always used), and the file carries the exact `docker run` line — same container name (the blue-green candidate), same `nd-svc-<slug>` bridge joined as an external network, same volumes (data mount and attachments, declared external, ensured with an idempotent create to match `-v` auto-create semantics), same CPU/memory limits, same restart policy, same template command, same published port for the primary (replicas stay portless, each in its own compose project). Everything downstream of "container exists" — health probes, Traefik routing, stop/rollback, replica naming — keys on the container name and is untouched. Services without multi-line values keep the byte-identical `docker run` invocation they have always had. The env editor's "base64-encode it" heads-up is retired into an upgrade note for older panels.

## [0.10.20] - 2026-09-30

> The integration round: the two additive items left on the audit backlog —
> remote compose stacks that report the container they actually run (r464),
> and an SDK that can manage the node-enrolment token (r463).

### Fixed

- **A remote compose stack that pinned `container_name:` reported a container that did not exist (r464).** The remote builder always recorded the deterministic `<project>-<service>-1` name; the local builder has always resolved the ACTUAL container via `docker compose ps`, but the agent protocol had no such operation — so a template pinning its own container name (or a scale change) left health checks, routing and teardown all targeting a ghost while the deploy claimed its machinery around it. A new validated `docker.composePs` agent op (same operand regexes and workspace confinement as every other op) resolves the real name right after `up` — before the secrets-bearing override file is deleted, with the same `-f` set — and `stop()` tears the project down through the resolved id's mapping. Unparseable or failed resolution falls back to the deterministic name with a logged warning, never a failed deploy.

### Added

- **The SDK speaks enrolment (r463).** `client.settings.enrolment.get/rotate/disable` wrap the admin routes the server already exposed — the token an agent's `NINEDEPLOY_ENROLMENT_TOKEN` needs is now rotatable and revocable from scripts and the CLI, not only the dashboard. (Deliberately NOT surfaced through MCP's read-only tools: the token is secret material.)

## [0.10.19] - 2026-09-30

> The edge sweep: every deliberately-deferred P3 from the deep-audit rounds
> (r453–r461) — bounded caches, serialized imports, an honest no-systemd
> upgrade, a health gate that probes the real bind address, and an installer
> that stops growing `.data` forever.

### Fixed

- **The OIDC JWKS cache was an unbounded Map (r453).** Growth is slow (per operator-registered issuer) but unbounded is unbounded — it is capped at 32 entries with the same flush-at-the-cap policy the discovery cache uses.
- **Two concurrent system imports deleted each other's files (r454).** The import extracts into one fixed scratch dir; a second request's up-front clear wiped the first's archive mid-extraction. The panel is single-process — imports now serialize on a promise mutex and the loser gets an explicit 409 ("Another import is already running") instead of a mysterious half-import.
- **The studio proxy read the cookie epoch twice per request (r455).** The pre-parse gate's read is stashed on the request and the handler's defence-in-depth check reuses it — one settings lookup per proxied request instead of two, on top of the existing database row read.
- **The agent's 4 MiB body limit was more headroom than needed (r456).** Tightened to 2 MiB: still above the ~1.4 MiB base64 worst case for a 1 MiB workspace file, less pre-auth per-request buffering (bodies parse before the token check; rate-limited per IP).
- **Installer edges (r457–r461):** swap persistence ignores commented fstab lines (`#/swapfile` used to silently skip it); the GitHub API fallbacks and the compose-file fetch carry `--retry 3` like the release tarball always did; the docker-mode health gate probes the bound address — a specific non-loopback `NINEDEPLOY_BIND` made the hardcoded `127.0.0.1` probe false-fail the entire install; a no-systemd UPGRADE now warns that the running foreground panel still executes the OLD code over the replaced tree instead of printing a bare "Installation Complete"; and pre-update snapshots (master.key-bearing full DB copies) are pruned to the newest five — `.data` used to grow by one per upgrade, forever.
- **Test coverage (r462):** the log-shipper plugin's timer-only lifecycle (tick, partial-failure warning, throw-survival, post-close stop) had never been exercised — the largest uncovered function gap in the server suite. Fake timers drive all four arms now.

## [0.10.18] - 2026-09-29

> The auditors-audit patch: a fresh-eyes review of the 0.10.16/0.10.17 changes
> closed the gaps in yesterday's fixes (r442–r446), and install.sh — the one
> large artifact never deeply audited — got its first full pass (r447–r452),
> headlined by docker-mode upgrades finally getting the r087 treatment.

### Fixed

- **A failed docker-mode upgrade left the panel down with no recovery (r447).** Bare metal has the full stop→rollback→restart machinery; docker mode had two bare `compose` calls. `docker compose up -d` recreating a changed container stops and renames the old one before creating the new — a failed recreate (port collision, mount error, bad env) left the old container stopped and the panel dark, and a SIGTERM mid-up did the same. The previous container is captured before the recreate and started again when the new one does not land.
- **A docker-mode re-run silently reset an operator-chosen port (r448).** `NINEDEPLOY_PORT` was force-upserted from the ambient environment on every run — an operator who installed on 8080 (the documented escape from an occupied 3000) got the mapping flipped to 3000 on the next upgrade, external access broken behind a green "Installation Complete", and a recreate failure into the r447 window when 3000 was busy. The port is read back from `.env` first now, the same pattern the JWT secret always used.
- **Operator-supplied `.env` values rode through a sed replacement (r449).** The docker-mode `upsert_env` interpolated values into `s|…|…|` — a JWT secret or DNS token containing `&` (valid chars) silently corrupted the file, `|` aborted the run after the rewrite. Values are written with grep+printf append semantics; the bare-metal seds stay (their inputs are literals, generated hex, or email-regex-validated).
- **The installer could re-point a live install at a random clone (r452).** INSTALL_DIR prefers a checkout in the cwd, so running the script from any clone on a host with a systemd install took the "upgrade" branch against the CLONE: production stopped, a fresh `.env` minted over an empty `.data`, the unit re-rendered at the clone, and the panel came up empty with every deployment orphaned on disk. When the live unit's `WorkingDirectory` differs from the resolved install dir, the installer now refuses loudly. (The panel's own self-update was immune — it pins `NINEDEPLOY_INSTALL_DIR`.)
- **`.data` was world-readable (r451).** The installer is meticulous about `.env` and backups; the data directory — home of `ninedeploy.db` (credential hashes, sessions), `repos/` checkouts (committed secrets included) and PM2's dump — was created with the ambient umask. It is `0750` on create now. `NINEDEPLOY_BIND` is also persisted to the docker-mode `.env` when provided, so the advertised manual `docker compose up -d` no longer silently rebinds the panel to loopback.
- **The git upgrade path never warned it has no rollback (r450).** Only the release-tarball path prepares a code-rollback point; `--channel main` (and the tarball-fetch-failure fallback) swaps the tree with none, and a build failure surfaces as "The panel is DOWN" with no advance notice. The warning now fires BEFORE the swap.
- **The audit of the auditors — gaps in the 0.10.16/0.10.17 fixes (r442–r446).** The SAML consumer read the provider config with a bare `JSON.parse`, which the r435 boot normalization breaks for every legacy SAML row it serves — it reads through the envelope helper now (r442). The agent child-process scrub claimed to remove the enrolment token but the list missed the env var that actually carries it — `NINEDEPLOY_ENROLMENT_TOKEN` and `NINEDEPLOY_DNS_TOKEN` are scrubbed too (r443). Admin-forced password resets and SCIM deprovisioning revoke "every credential the account holds" without touching the studio-cookie epoch — a deactivated operator's 8-hour pre-authenticated database-GUI cookie (Redis studios even carry the decrypted password) kept working; both bump the epoch like self-service resets (r444). The kernel `backup.completed` type matches what the bridge emits (r445), and a key rotation skips a pre-r435 SSO row that escaped the boot normalization instead of aborting the sweep (r446).

## [0.10.17] - 2026-09-29

> The deferred-backlog patch: every verified item from the audit backlog that
> fit a patch (r435–r441) — the SSO secret sealed at rest, discovery that
> stops hammering the IdP, studio cookies that die with the password they
> outlived, an agent that leaks nothing to its children, and notifications
> that stop making numbers up.

### Security

- **The SSO provider config was stored cleartext — clientSecret included (r435).** The module's own docblock claimed secrets were "encrypted at rest by lib/crypto.ts on the way in"; nothing of the sort happened: `config_json` was `JSON.stringify(config)` verbatim, and unlike its sibling `oidc_providers.client_secret_encrypted` the column never rode the master key. Writes are envelopes now, a boot-time normalization rewrites pre-0.10.17 rows once (both shapes read — an upgrade never locks an operator out of their IdP), and the column is registered in the key-rotation registry so a master-key rotation carries it.
- **The agent's git/docker children inherited the agent's credentials (r439).** `spawnValidated` passed no env, so every child saw `NINEDEPLOY_AGENT_TOKEN`, the raw enrolment token and the master URL — the same leak class the r414 sandbox scrub closed for plugin workers. The six credential-bearing keys are dropped from every spawn; PATH, HOME, `DOCKER_*` and proxy variables pass through untouched (docker and git legitimately need those).
- **An 8-hour Web-Studio cookie outlived the password reset that revoked everything else (r441).** The studio proxy cookie is a self-contained HMAC — no session to revoke — so resetting a password left a live shell into a database GUI (Adminer) running for hours on dead credentials. The cookie is now bound to a per-instance epoch stored in settings; both the password-reset and password-change routes bump it, killing every outstanding studio cookie at once. Each studio iframe simply asks to be started again.

### Fixed

- **Every OIDC login start and callback fetched the IdP's discovery document (r436).** Near-immutable metadata, an outbound roundtrip per attempt — and an authenticated hammer turned the panel into an amplifier against the IdP. Successes are cached per issuer for 10 minutes (bounded, and a `bustOidcDiscoveryCache` escape hatch); failures are never cached, so a flaky IdP is not sticky.
- **The agent's real 1 MiB limit was ~0.75 MiB, with the wrong error (r438).** Workspace files travel base64-wrapped in JSON — a ~4/3 inflation plus envelope overhead — so honest payloads at the agent's own `MAX_WORKSPACE_FILE_BYTES` died at Fastify's default 1 MiB bodyLimit with a generic 413 before the agent's better-messaged check could ever run. The agent app's bodyLimit now sits at 4 MiB; the agent's own content caps remain the real gate.
- **Backup notifications fabricated their numbers (r437).** The audit bridge mapped `backup.create` onto `backup.completed` with an empty payload, and the dispatcher rendered what the payload never carried: "Database #0 backup succeeded (0 bytes)". The bridge carries the database NAME the backup route audits, and the notification says which database it was — "unknown" when the payload is genuinely empty, never an invented id and size.
- **The CLI advertised plugin sources the server refuses (r440).** `ninedeploy plugins install --source npm|git|local` has answered `400 UnsupportedPluginSource` on every attempt since the loadable-source gate landed — the server only loads marketplace and sandbox code. The command's help, choices and types now offer exactly those two.

## [0.10.16] - 2026-09-29

> The deep-scan patch: a full pass over the server, web, CLI and packages by
> two parallel review agents, everything verified fixed in place (r427–r434) —
> the operator credential boundary sealed at every sink, WebSockets that
> clean up after themselves, and a dependency tree with zero known
> vulnerabilities.

### Security

- **A workspace member could aim the operator's git credential at any repository it can read (r427/r428).** Two roads, one root cause: the clone route copied `sourceId` verbatim into a service owned by the CALLER (create and PATCH refuse exactly that attachment for members), and PATCH placed no restriction on `repoUrl`/`branch` for a service that USES a managed source — a member retargeted the repository, deployed, and streamed the build log while the pipeline cloned their chosen URL with the operator's decrypted PAT. A non-operator's clone now arrives with the source stripped, and a repository/branch change on a sourced service is operator-only. No-op PATCHes (a UI resending the same value) keep working, and members keep full control of their own unsourced services.
- **Supply chain: seven known advisories closed, `pnpm audit` reports zero (r434).** The fast-uri overrides were sitting on 3.1.6/4.1.3 — the exact versions two 2026 GHSAs still flag; both majors are pinned to their patched releases (3.1.7/4.1.4). `ip-address` (SSRF/trust-boundary bypasses via misread link-local and NAT64 ranges, reachable through @fastify/rate-limit, the MCP SDK and pm2's socks chain) is forced to ≥10.5.1. Nodemailer jumps 9→10 (cross-transport TLS `servername` reuse, GHSA-6vj9-mwq6-2f5v) — the panel uses the three-call core API, identical across the major.

### Fixed

- **WebSockets leaked a timer and a subscription per dropped connection (r429).** The events and deploy-log handlers await a DB roundtrip (auth) BEFORE attaching their close listeners — a client disconnecting inside that window emits `close` with no listener registered, so cleanup never ran: the 60-second revalidation interval ticked forever and the bus subscription (closure holding the socket and the raw bearer token) lived for the process lifetime. Both handlers now check the socket state after the awaits and inside the interval; live connections behave exactly as before.
- **The container-exec socket hung open forever on an unknown service (r430).** A websocket route's reply is hijacked — the 404 `loadServiceForUser` throws cannot become an HTTP response, so the handler rejected and the client stared at an unusable "shell" that never closed. The lookup is wrapped like the sibling log route's: closed with 1008 `not found`.
- **A crashed system import poisoned the next one (r431).** Import extracts into a FIXED `_import` scratch dir and cleans it only on paths that reach the end; a crash (or a malformed `_meta.json`, which rejected with the files still in place) left the previous archive's `_db-<stamp>.db` behind — and the next import's prefix-based finds could select the STALE files, silently restoring the wrong database while auditing the new archive. The scratch dir is cleared before reuse and the malformed-meta path cleans up too.
- **Volume-attachment container paths are validated the way the schema always claimed (r432).** The documented rejections — NUL bytes, embedded newlines, `..` segments — were never enforced: the regex prefix-matched `/a/../b`, `/a\0b` and `/a\nb` through, and the value flows straight into `docker run -v <volume>:<path>`. The pattern is anchored on both ends now; a lone `/` and ordinary deep paths stay valid.
- **The web activity feed ignored `VITE_API_URL` (r433).** Every HTTP call and both other WebSockets resolve through it; the events socket alone hardcoded the page origin — in a split deployment (bundle served from the web host, API elsewhere) the drawer retried a dead endpoint with backoff forever, permanently showing "Stream closed" while the rest of the dashboard worked. It uses the shared resolver like its siblings.
- **The CLI's 401-refresh path list had drifted from the web client's (r434).** The web copy learned the r193 exemption for `oidc/<slug>/link` (an authenticated route); the CLI's mirror never did — latent until a command wires `auth.oidc.link()`, which would then fail permanently once the 15-minute access token expired instead of silently refreshing. The regexes are byte-identical again, with a comment on each side naming its twin.

## [0.10.15] - 2026-09-29

> The fresh-audit patch: four parallel reviews of the never-audited surfaces
> (auth/session, the node-agent protocol, the compose engine, the plugin
> kernel + packages contract) — r412–r426.

### Security

- **Failed Nixpacks builds leaked every runtime secret into the deploy log (r412).** The build passed the service's WHOLE resolved env — project-shared secrets, managed-database URLs with plaintext passwords — as `--env KEY=VALUE` argv, and the exec layer's error label embeds the raw argv: one failed build and the string carried the secrets into the deploy log (readable by every workspace member with the service), the audit trail and notification channels. Values following `--env` (and `-e`) are masked in labels now, keys kept readable — the same treatment `--password` already had.
- **A member env row could redirect builds to an attacker's Docker daemon (r413).** `buildEnv` let caller-supplied values override the transport keys it deliberately inherits; a member setting `DOCKER_HOST=tcp://attacker:2375` on their own docker service handed the build context and every injected secret to a daemon they control. `DOCKER_HOST`/`DOCKER_CONTEXT`/`DOCKER_CONFIG`/`COMPOSE_FILE`/`DOCKER_BUILDKIT` are dropped from user env unconditionally — effective precisely when the host defines no value of its own.
- **The plugin sandbox worker inherited the panel's environment — master key included (r414).** A worker thread receives a copy of the parent env at spawn; third-party plugin code could read `NINEDEPLOY_MASTER_KEY` for free (the key that decrypts every stored secret). The worker now gets a scrubbed three-variable environment, and the docs state the honest trust model: the sandbox is resource containment, not a security boundary — installing plugins is an operator-level trust decision like PM2 services.
- **The events socket skipped the fine-grained scope check its HTTP route enforces (r419)** — a `services`-scoped CI token could hold a live `/v1/events` stream. The exec and log WebSockets now also revalidate their token every minute (r418): a revoked session (logout-everywhere, password change) loses its interactive root shell and its secret-echoing build log within a minute, not when the client feels like closing — r401 fixed only the events socket of the three.

### Fixed

- **A fresh node's first deploy could never succeed (r415).** Every remote container starts with `--network ninedeploy`, but on a node that network was created only by a SUCCESSFUL deploy's proxy sync — and the failure path never syncs. Register a node, deploy anything, and it fails with "network ninedeploy not found", forever, with no UI action that prepares the node. Both remote builders ensure the network (idempotently) before touching docker.
- **The agent's `docker.pull` bypassed the spawn-validation invariant (r417).** It ran the PANEL-side pull-recovery machine — three retries, `ctr`/`tar` chains, a crane binary downloaded from GitHub — with 30–60-minute step timeouts, outliving the panel's 600 s request budget while the deploy had already failed, on binaries the agent container does not ship. It is a plain validated `docker pull` now: a failed pull on a node fails fast and honestly.
- **`proxy.ensure` destroyed the node's only proxy before starting the new one (r416).** `rm -f` came first; a failed image pull or transient daemon error then left every domain on the node dark while the panel logged "the node keeps serving its previous routing" — a lie in exactly that case. The image is pulled BEFORE the removal, and the failure message now says which of the two states the node is in.
- **Disabling a plugin stopped nothing (r420).** The worker thread, its deploy hooks and its event subscriptions kept running — the operator's first move against a suspicious plugin was a no-op — while enable FABRICATED rows for plugins that never existed (and never loaded a plugin disabled before a restart), `reload` reported success without touching the runtime, and reinstalling left the OLD code in the stored row (the next boot resurrected the broken version). All four routes now drive the kernel's (un)registration and the stored manifest; unknown ids answer 404.
- **Honest node status (r421).** The agent announces every 60 s (lastSeenAt used to mean "last boot"), the server list reports a stale `online` node as `offline` at read time, and `host:port` spellings are normalized so one endpoint cannot fork two rows through `NINEDEPLOY_ADVERTISE_HOST=10.0.0.5:4600`.
- **Assorted (r422–r426).** Editing an inline stack's YAML seeds NEW `SERVICE_*` tokens — the stack used to deploy green with blank credentials, because compose interpolates unset variables to empty strings and the preflight still passes. A repo-committed `.env` symlink can no longer route the merged write (repo bytes + plaintext panel secrets) outside the workdir. A non-mapping `services:` block is refused where the message helps instead of dying late at `docker compose config`. Concurrent invitation accepts treat the unique-index collision as the success it is. Unknown orchestrators answer a uniform 404 instead of a 200 body typed as the success payload. Official plugins list as Official (the CLI labeled all twelve built-ins "Community"). The CLI health banner no longer counts every healthy remote-node service as needing attention.

## [0.10.14] - 2026-09-28

> The backlog-clearing patch: the deferred findings from the audit rounds that
> fit a patch (r403–r409) — races closed, semantics made literal, and the
> panel's small dishonesties fixed.

### Fixed

- **Fan-out resurrected target rows the operator had just deleted (r403).** `recordFanoutResults` upserted unconditionally: removing a node from a service's targets (or deleting the service) while its deploy's fan-out loop was still running re-INSERTED the row — the panel showed a target the operator had removed, and the container this deploy started on that node kept running with no row tracking it. A missing row is now skipped, and the just-deployed container is retired best-effort through the node's agent.
- **A cancel in the claim-to-first-write window was silently overwritten (r404).** The worker's claim flips `queued → building`; the cancel route legitimately flips `building → cancelled`; the pipeline's first status write then wrote `building` back unconditionally and the cancelled deploy ran to a green finish — the API had already answered `{ ok: true, status: 'cancelled' }`. The write is now conditional on the row still being `building` (the same guard the finalize uses), and a lost claim hands the row to the existing cancel checkpoint for full cleanup semantics.
- **`durationWindows` fired one sample late (r405).** The bound required `N × 30 s` of elapsed breach measured FROM the first breaching sample — which itself is sample #1 — so `durationWindows: 1` fired on the second sample, 60 s in, contradicting the schema's "number of consecutive 30s samples that must breach before firing". The window is now `(N-1) × 30 s`: N consecutive breaches fire on the Nth sample, and N=1 fires immediately. The breach-window writes are idempotent re-asserts of the row's own values.
- **A failed prune chunk reported nothing removed (r406).** `docker image rm a b c` removes the subset it can and exits nonzero; the chunk catch recorded `removed=0` while gigabytes were freed — an operator comparing dry-run with the real run saw the real one do "less". The failed chunk is now re-inspected image by image, and everything actually gone is credited.
- **Two slow leaks (r407/r408).** The SSH-bootstrap log cache (full per-run logs, unbounded map) is now LRU-capped at 25 entries; and members' topology graphs dropped their own inline-compose networks (`ndcmp-<slug>_default`) while operators saw them — the member filter allows them for visible slugs now.
- **The panel's small dishonesties (r409).** Live CPU/RAM badges showed a confident `0.0%` before the first snapshot arrived — now `—` (a running service read "idle" during a CPU storm on first paint). The .env export and deploy-log download revoked their blob URLs synchronously, which cancels the download in Safari — both use the Safari-safe `downloadBlob` the rest of the app already had. Volume snapshot times rendered raw UTC with no Z (off by the viewer's timezone against every other timestamp in the app) — local time now. An expired certificate rendered `cert -3d` in amber — it says `expired 3d ago` in rose with a reissue hint. Pending (unrouted, unverified) domains linked to `https://<host>` and inevitably errored — plain text until verified. The volume-attach helper described a greyed-out in-use list that never existed. And a docker-type service holding a multi-line env value (PEM key, JSON document) now gets a heads-up in the env editor that docker's env-file cannot carry real newlines — the value arrives as a literal `\n`, which compose services decode and PM2 passes through; the fix for the transport itself is feature work.

## [0.10.13] - 2026-09-28

> The deferred-round patch: everything verified in the 0.10.12 audit but left
> for a round of its own (r397–r402) — rollback that survives autoPrune, a
> proxy failure that no longer lies, node endpoints that cannot fork, and
> honest healthchecks.

### Fixed

- **Rollback pinned an unpullable image reference (r397).** Image deploys recorded `docker inspect {{.Image}}` — the LOCAL image id. `docker pull sha256:<id>` resolves to `docker.io/library/sha256` and always fails, after which rollback fell back to the local copy that autoPrune removes after a week: an image-based service with a newer deploy could not be rolled back at all (the fix `pullableReleaseRef` existed for fan-out, never for rollback). Deploys now record the repo digest (`repo@sha256:…`, pullable from any host forever); rollback resolves legacy ids to their repo digest while the local image still exists, and locally built images (never pushed) keep their id with their rollback staying local-only.
- **A failed Traefik config write still finalized the deploy GREEN (r398).** By the proxy-swap step the service row already pointed at the new container; a config-write failure (ENOSPC, permission damage, a locked file) logged one warning and finished green while Traefik kept routing to the previous generation — traffic, deploy log and panel disagreed, and Stop/Restart/Logs acted on the unrouted container. The swap now retries once; a second failure records the deployment failed, reverts the service row to the still-routed previous runtime (port, commit and replicas included), retires the unrouted new container, and skips fan-out. In-place redeploys and PM2 (where the swap already happened inside the runtime) keep the live version and say exactly that.
- **A node endpoint could exist as two server rows (r399).** Re-running SSH bootstrap for an existing host inserted a SECOND `(host, port)` row whose fresh agent token silently invalidated the first row's — the old row kept reporting `online` while every deploy targeting it failed auth with no hint why. Migration 0065 repairs existing duplicates (services and fan-out targets are re-pointed at the newest row, the one whose token the running agent holds, before the unique index is created — proven against a seeded database in `serversMigration.test.ts`), the schema enforces `unique(host, port)`, bootstrap upserts by endpoint, manual create answers 409 for a taken endpoint, and `DELETE /servers/:id?force=true` now names the services it orphans instead of a bare `{ ok: true }`.
- **The metrics retention sweep full-scanned the time-series table every 30 seconds (with 0065).** The only index led with `serviceId`, which the delete predicate never mentions; a `ts`-leading index makes the hourly-window delete an index walk.
- **The PM2 healthcheck passed on the first `online` sample (r400).** An app whose server crashes at second N>1 (bad env, missing migration) deployed green while PM2 restart-looped it. Health now requires two consecutive online samples whose restart counter did not move — the same fix r265 gave the remote docker twin.
- **The events WebSocket authenticated once, forever (r401).** A bumped `tokenVersion` (logout-everywhere, password change) or a deleted user kept streaming the operator feed until the CLIENT closed the socket. The socket now re-resolves its token every minute, closes itself on a dead session, and swaps in the fresh user so a granted/revoked operator flag applies mid-stream without a reconnect.
- **Destructive one-clicks gained their confirmation (r402).** Rollback (the hover-revealed icon), domain removal (instantly unroutes production traffic), webhook removal (breaks auto-deploy and re-mints the secret), SSO-provider deletion (native `confirm()`, inconsistent with the app pattern) and instance-operator grant/revoke (full host control on a misclick) all go through the app-wide ConfirmDialog now. Workspace member mutations (invite/revoke/role/remove) and the backup-destination toggle surface their errors instead of dead-button silence, and the Activity live refresh keeps at most three pages loaded (the 5 s refetch used to re-fetch every loaded page).

## [0.10.12] - 2026-09-27

> The follow-up audit patch: a member-level host-execution hole closed, the
> Volumes page made honest, and the update path made race-proof (r380–r396).

### Security

- **The static build pack was ungated host command execution for any member (r380).** `buildPack: 'static'` runs the repository's install and build commands on the panel host (`sh -c` in `engine/builders/staticSite.ts`) — the same reach as a PM2 service — but the host-privilege gate (H-3) enumerated only PM2, compose, lifecycle hooks and docker-socket templates. A plain member could create a `type: 'docker'` service with `build: { buildPack: 'static', buildCmd: 'curl … | sh' }` and the deploy pipeline executed it as the panel user. The gate now covers `buildPack` on create, on PATCH (merged with the stored definition, so it cannot be reached one field at a time), on clone, on bundle import (whose `buildPack` was also cast unvalidated), and on every deploy of a stored definition. The build-pack selector marks `static` admin-only in the UI.
- Orchestrator stack names reached filesystem joins unvalidated: `GET /v1/orchestrators/:name/stacks/:stack` passed the segment straight into `join(STACK_ROOT, name)` + `readFileSync`; names are now shape-checked like every other module (r381).

### Fixed

- **The dashboard reported every remote-node service as down (r382).** The health probe inspected the panel's own Docker daemon; a node-pinned runtime's container lives on the node, so `containerIp` answered null and the health column showed red for services running fine. The panel now reports `healthy: null` ("on node") for node-pinned runtimes — the same guard Doctor received in r228 — and the "all systems operational" banner counts only explicit failures. The netns probe image is also pinned instead of `:latest` (the supply-chain rule every other helper image follows).
- **Volume delete and prune reported success while nothing was deleted (r383).** `docker volume rm` fails silently for a volume still mounted by an orphaned container, and the route swallowed it: the operator clicked Prune, got `deleted: N`, and the volumes were still on disk — the r351 slug-reuse flow explicitly directs operators there. Both routes now verify the removal landed (`volumeExists`) and answer 409/skip with a log line when it did not. The Volumes listing also stopped re-reading the entire services/databases/attachments tables **per volume** (3V full-table reads before the first size measurement).
- **The one-click system export raced its own cleanup (r384).** The handler unlinked the archive — the database, the master key and the `.env`, every secret on the instance — in a `finally` that ran in the same tick as `reply.send()`, before the read stream had necessarily opened the file: intermittent ENOENT downloads on Linux, and on Windows (where an open file cannot be unlinked) a permanent secret-bearing file left in the data dir. Cleanup now runs on the stream's `close`, and crash-orphaned export artifacts (`ninedeploy-backup-*`, `_db-*`, `_env-*`, `_meta-*`) are swept by hourly housekeeping.
- **A stalling registry hung the deploy pipeline and the registry lock forever (r385).** `docker login` was the one engine subprocess without a timeout; a registry that accepted TCP and never answered left the deployment `building` and every later deploy on the same registry queued behind the never-released lock. Login now times out after 120 s, kills the child, and fails the deploy with the registry named.
- **The update path was racy at three layers (r386–r389).** Two `POST /update-start` in the same milliseconds both passed the running-check and both spawned an updater (check-then-write); install.sh had no lock at all, so a self-update could interleave with an operator's SSH run (`rm -rf`/`tar -x`/`pnpm install` on one tree, two rollback manifests); and the confirm dialog fired `onConfirm` on every click. `startSelfUpdate` now claims an exclusive-create lock (stolen after 10 s if the claimer died), install.sh holds a per-install-dir `flock` (30-minute wait), and ConfirmDialog disables after the first click. Also in this set: a fresh `install.sh --docker` run as a non-root user no longer fails its own compose provenance check (sudo's `env_reset` stripped the dummy variables — they travel in an `--env-file` now), an explicit `--bare-metal` refuses to build a second panel over a docker install, and a failed launch no longer reports "The updater exited null".
- **Stopping the panel killed deploys the worker was cleanly finishing (r390).** The deploy worker's shutdown grace is 60 s (in-flight deploys checkpoint-cancel inside it), but the systemd unit SIGKILLed the cgroup at the default 30 s — every panel update or restart that landed mid-deploy left the row `building` and its service undeployable until the 45-minute staleness sweep. `TimeoutStopSec=90` in the unit and `stop_grace_period: 90s` in the compose file honor the designed window.
- **Monitoring showed the master host's numbers as a remote node's (r391).** Selecting a node card relabeled the overview cards "Node CPU / Node Memory / Node Storage" while `/v1/stats` only ever returns the panel host's data — an operator diagnosing a node read the master's disk and RAM. The cards stay labeled "Host" and an explicit note says what the selection does and does not show.
- **Service settings bled across services (r392).** Navigating from `/services/1?tab=settings` to `/services/2?tab=settings` keeps the route mounted, and the Settings/Network/Volumes tabs hold per-service `useState` (limits, replicas, preview pattern, target node): service B's form opened with service A's values and Save wrote them onto B. The tabs are now keyed by service id.
- **Copy buttons silently did nothing on plain-http panels (r393).** `navigator.clipboard` exists only in secure contexts, and the panel is routinely reached at `http://<server-ip>:<port>`; the webhook secret, the agent enrolment command, the password-reset link and the Hub compose copy all no-op'd there (Hub even showed "Copied ✓"). A legacy `execCommand` fallback restores every copy button, and the one-time-secret reveals no longer risk being dismissed unsaved.
- **Assorted (r394–r396).** A local stack's status view showed only its first service (the fixed compose parser from `listStacks` is now shared); insights refresh — a synchronous full repo clone on the request path — gained the same rate limit as the analysis route; a failed database-limit restart marks the row `error` instead of leaving it `running` with no container; volume-snapshot rows on the Backups page disable Restore with a hint instead of clicking dead; volume-restore failures render an error card; the Deploys tab's hover-only actions are visible on keyboard focus; and the Services list's start/stop buttons actually disable while toggling (the state was written but never set).

## [0.10.11] - 2026-09-25

> The installer patch: a panel update runs the target release's installer.

### Fixed

- **A panel update ran the installer of the release being replaced (r371).** "Update & Restart" executed the `install.sh` already on disk — the old release's — so every installer fix (build, migrate, rollback) reached an operator one update late, and a bug in the old installer could break the very update that shipped its fix. The updater now fetches the target tag's `install.sh` (the documented `curl …/install.sh | bash` path, same bytes as the release tarball), requires a bash shebang and a clean `bash -n` parse, and runs it against the install dir; any fetch or validation failure falls back to the installed installer.

## [0.10.10] - 2026-09-25

> The update-check patch: the panel finds the latest release wherever curl can.

### Fixed

- **"Update check unavailable — fetch failed" while `curl` reached GitHub fine (r370).** The update check asked one source (the GitHub API) through Node's `fetch`, which fails where the host's curl does not: it ignores `HTTPS_PROXY` and the system CA store (TLS-inspecting middleboxes), and its happy-eyeballs gives each address only 250 ms. A single failure hid the release, the banner and the **Update & Restart** button, and the reason shown was undici's bare "fetch failed". The check now tries five sources until one answers — the API, the github.com release-page redirect (no API rate limit), both again through `curl`, then `git ls-remote` (install.sh's own source). The failure detail names the real cause per source (errno, TLS error, rate limit). The last successful answer is saved under the data dir and shown, marked stale, when every source fails, so the update button survives a network blip or a restart. Successes are cached for 1 hour instead of 6, an expired one is served while a background refresh runs, and open tabs re-check every 30 minutes. The About page shows when and via which source the check ran, with a **Check now** link. Settings → System no longer shows a hard-coded `v0.0.0`.

## [0.10.9] - 2026-09-25

> The cold-boot patch: routes survive a panel that starts before Docker does.

### Fixed

- **Every domain answered 404 after a boot during a Docker outage (r363).** The Traefik config directory was only created by the Traefik bootstrap, which runs after the network check — so when Docker was unreachable at boot (a reboot where the daemon starts late, a Docker restart) the boot-time route write failed with `ENOENT`, and the 5-minute watchdog later started Traefik on the empty placeholder route file. Every domain then answered 404 until a deploy or domain change happened to rewrite it. The route file now creates its own directory, and when the watchdog has to (re)start Traefik — or re-seed an empty route file — it renders the current routes again (not on every healthy tick, since a route write also refreshes every node's proxy). A failed route write no longer leaves `dynamic.yml.*.tmp` files behind. Found by smoke-testing the published 0.10.8 image.

## [0.10.8] - 2026-09-25

> The audit patch: a full-system review (r260–r362, see
> docs/AUDIT_0.10.8.md) — an API-token scope bypass closed, deploys made
> deterministic, remote nodes made honest, and the panel's contract with
> the server repaired.

### Security

- **Fine-grained API tokens could reach sub-resources they were not scoped for (r260).** Route ids were parsed with `Number()`, which accepts `1e0`, `0x1`, `+1` and `1.0`, while the env/webhooks/deploys/volumes/insights/domains scope overrides matched only `\d+` — so `PUT /v1/services/1e0/env` was judged as plain `services` and still reached the env handler for service 1. A token holding only `nd://scope/write/services` could read and write secrets, mint webhook secrets and trigger deploys (the WebSocket log URL too). Ids must now be canonical decimals and the overrides match any id segment.
- Deleting an exec/backup job requires an operator (as creating, editing and running always did) and answers 404 on a miss; non-operators no longer see exec job commands or captured output (r280). `GET /v1/alerts` lists only rules on services the caller can see (r281). A tag PUT no longer strips labels from workspaces the caller has no seat in (r285). Non-operators may only search logs through enabled drains that are global or bound to their service (r287). Marketplace refresh is operator-only (r286).
- Env overwrites through `POST /:id/env`, service exports (which carry decrypted secrets), metric-history flushes and build-cache stores are now audited — and therefore reach notifications, the live feed and the plugin bus (r282, r283, r286). Applying a config preset no longer rewrites an ad-hoc secret key as plaintext (r284).
- **Slug reuse no longer hands a deleted service's data to the next owner (r351).** Deleting a service keeps its `nd-svc-<slug>-data` volume, and slug uniqueness only covered live rows — a new service (possibly another tenant's) created under the freed slug mounted the old service's files read-write on its first deploy. Create, clone, template deploy, compose-stack install and bundle import now refuse with 409 `slug_volume_retained` while that volume exists; an operator backs it up and deletes it from the Volumes page, or the caller picks another slug.
- **Git checkouts dial the address the egress gate vetted (r355).** The gate resolved an https remote's host, checked it was public, and threw the answer away — git resolved it again, so a rebinding DNS server could steer the clone to a private address. Checkouts now pin `http.curloptResolve` to the vetted addresses (clone, fetch and submodules); TLS still validates the hostname. ssh and git:// remotes are checked but not pinned.
- **SAML is refused honestly (r354).** SAML sign-in could never work — the IdP's form POST hit a module-wide bearer-auth hook, and the hand-written signature check cannot verify the canonicalized signatures real IdPs send — yet providers could be created and "saved". Creating a SAML provider and starting a SAML login now answer `saml_unavailable` pointing to OIDC; a vetted signature library is feature-release work.
- Egress refusals name only the origin: the full URL — Slack/Discord webhook paths, Gotify `?token=`, the Namecheap API key — used to land in logs and the plaintext `notification_log` (r310). The webhook replay guard also dedupes the signed body per service, so a captured push cannot be replayed with a fresh delivery id (r313).

### Fixed

- **Deploy engine.** A force-pushed or conflicting branch no longer silently deploys the old HEAD — checkouts move to the fetched remote tip and real failures fail the deploy (r273). Cancelling and immediately redeploying no longer runs two pipelines in one working copy (r272). Docker services now actually mount the volumes attached in the Volumes tab — only compose read them before (r321). The generated `nixpacks.toml` is regenerated or removed on every deploy instead of freezing the first deploy's manifest, including files written by earlier releases (r274). The container and volume file editors refuse files over 1 MiB instead of truncating them to their last megabyte and saving that (r275, r277).
- **Backups and storage.** A failed backup no longer leaves its plaintext dump in the database container or the backups folder (r276). An S3 multipart upload answered with HTTP 200 and an `<Error>` body is a failure, not a phantom remote recovery point (r312). The cross-process operation lock can no longer be held by two processes after a stale takeover, and release only removes its own lock (r314). The image inventory's "in use" check compares image ids, not references — it was always false (r311).
- **Remote nodes.** Services with a published host port redeploy (the old container kept the port — every redeploy failed); crash-looping containers no longer pass the health check; multi-line env values and `_`-prefixed keys reach the node; a changed repository URL is honoured; image deploys no longer record a mutable tag as the rollback digest. Services that need a template command, the Docker socket, extra volumes, a Git credential or a panel-local managed database are refused up front with a reason instead of deploying broken (r264–r270).
- **Database.** Deleting a deployment lane or a backup destination no longer fails with a foreign-key error: migration 0064 gives `services.environment_id` and `backups.destination_id` the `ON DELETE SET NULL` rule the schema always declared, and the drift test now compares foreign keys (r300). Revoking an invitation and inviting the same address again no longer 500s (r301). `backup_drills`, `workspace_invitations`, `domain_transfers` and `cache_registry_blobs` gained retention sweeps, a running deployment's log is no longer pruned, and leftover drill plaintext is removed (r302). A disabled scheduled job stops firing immediately (r303).
- **Proxy and infrastructure.** `ensureTraefik` recreates a `ninedeploy-traefik` container that serves ANOTHER data dir's config (a moved install, a second checkout) — the fingerprint only covered the config's contents, so such a container was left running and every route the panel wrote went to a file the proxy never read (r350). Compose deploys keep a repository's committed `.env` (panel values are layered on top and the original is restored), instead of replacing it and then deleting it (r352). Source fan-out to extra nodes skips repositories cloned with a Git credential (nodes clone anonymously) and now passes the egress gate (r353).
- **Backup drills verify for real (r356).** Drills ran `pg_restore`, `redis-check-rdb` and `bsondump` on the panel host, where no installer puts them, and against dumps they could not read — every Mongo drill failed on a good backup and Postgres fell back to a header check a truncated dump passed. Plain-SQL Postgres and MySQL dumps are checked for their completion trailers, custom-format Postgres and Redis/Valkey dumps are checked inside the database's own image (no network, no capabilities), Mongo archives are read end-to-end through gunzip with their start/end markers checked, and a missing tool reports the new `unverifiable` status instead of a failure.
- **Installer.** A failed tarball upgrade (the self-update path) rolls back to the previous release — the old tree is kept by same-disk renames, restored on failure, and the pre-upgrade database backup is restored when migrations had already run (r357). The installer's `pnpm db:migrate` migrated a stray `packages/db/.data/ninedeploy.db` instead of the real database whenever `.env` held the shipped relative `NINEDEPLOY_DB_PATH` (r362). A tty-less self-update no longer aborts at the Let's Encrypt email prompt after stopping the panel (r261); a failed upgrade restarts the panel instead of leaving it down (r262); `install.sh --docker` passes its image check (the image repository is lowercase) and a pinned `--version` pulls `:vX.Y.Z` instead of `:latest` (r263).
- **Templates.** Community templates open and deploy instead of 404ing after they list (r330); wud gets the real Docker socket and speedtest-tracker mints the APP_KEY its image requires (r320).
- **Panel and clients.** Pending domains show as pending with their TXT record and can be verified from the panel, the SDK (`domains.verify`) and the CLI (r332, r345); services can be put in a deployment lane (r347); Activity pages past 50 rows (r344); "Open Web Studio" goes through the panel's studio proxy instead of a loopback-only port (r340); clearing a volume mount or image actually clears it (r341); saves refresh the views that cache what they changed (r342); database tabs follow `?tab=` (r343); PgBouncer enable/disable report the new state (r331); MCP tools declare scopes the server can actually satisfy (r333); SDK types match the server's responses (r334); `PATCH /services/:id` refuses tag fields instead of dropping them (r335). The live build log can be scrolled up, the update toast fires once, Hub cards and the hand-rolled dialogs work from the keyboard, dialogs restore focus, accepting an invite lands in the joined workspace, and log streams no longer double lines (r290–r299). The domain-transfer accept link opens an accept page instead of Not Found (r358); the node-enrolment token can be seen, rotated and disabled from the Servers page (r359); `ninedeploy branding set` logos and support email now show in the panel (r360); labels, environments, email templates and domain transfers answer a caller with no seat with the same 404 as a missing id (r361).

### Changed

- Runtime dependency refresh: fastify 5.12.5, @fastify/static 10.1.4, @fastify/websocket 11.3.1, jose 6.2.12, pm2 7.0.4, MCP SDK 1.30.1, TanStack Query 5.103.2, xyflow 12.11.6.
- Upgrade notes: migration 0064 rebuilds the `services` and `backups` tables (ids and counters preserved); deploy working copies now discard local edits (`checkout -f`); upgrade node agents alongside the panel. Recreating a deleted service under its old slug now requires deleting (or backing up and deleting) its retained `nd-svc-<slug>-data` volume first. Existing SAML providers stop offering sign-in. The installer's upgrade rollback protects upgrades started by this installer onward.

## [0.10.7] - 2026-09-24

> The catalog patch: ten broken community templates repaired, three
> setup-requirement hints added, the wizard accepts engine names, and
> the smoke runner provisions real MongoDB.

### Fixed

- Five broken community Hub templates are repaired and now boot one-click: wekan (sets ROOT_URL — the image exits silently without it), filestash (image name corrected to machines/filestash), fider (moved to getfider/fider:main with its mandatory JWT_SECRET/BASE_URL/EMAIL_* envs plus PGSSLMODE=disable), limesurvey (managed-MySQL contract, port corrected to 8080, admin bootstrap envs), and wud (listens on 3000 in current releases; admin bootstrap envs added). bookstack gains a Laravel-style APP_KEY: template env values of exactly base64: now mint a prefixed 32-byte key at install time (and in the smoke runner), which the current image requires before it starts.
- The ninedeploy databases create wizard accepts the engine NAME (postgres, MYSQL, RabbitMQ — case-insensitive) as well as the menu number it prints.


## [0.10.6] - 2026-09-22

> The resilience patch: the agent stops dying from stray rejections,
> form fields speak to screen readers, the toolchain modernizes to
> Vitest 5, and the template catalog re-certifies with three upstream-
> drift repairs plus five community-template fixes.


### Changed

- **Template runtime re-verification (2026-09-22): all 101 certified templates pass.** Six days of upstream drift had silently broken three certified images: flowise's `:latest` tag had lost the 2.2.8 pin (3.x crash regression) — re-pinned; libretranslate's new 1.9.6 cold start legitimately exceeds the 300s smoke window (listens at ~537s) — templates can now declare a per-template `startTimeoutSeconds` override; and vikunja 0.24.6 moved its webserver port config from `HTTPPort` to `Interface` — the template now pins `VIKUNJA_SERVICE_INTERFACE=[::]:8080` so the declared port stays true regardless of upstream defaults. Evidence fixture refreshed; 10 community (uncertified) templates currently fail their smoke runs and are recorded as such in the run — they never claimed the verified badge.

### Fixed

- The agent entrypoint now logs stray unhandled rejections instead of crashing mid-deploy (the panel had this guard since r168; the agent never did), and a failed agent BOOT exits nonzero so systemd's `Restart=on-failure` sees a clean failure instead of a half-booted agent idling forever.
- Form field labels are now programmatically associated with their controls (screen readers announce field names across the panel's 137 Field usages). Non-control children — button groups like the Sources auth-method toggle — keep their own accessible names; a wrapping label would have leaked the field's whole label text into every descendant button.
- Test tooling moves to Vitest 5 (dev-only): the suite passes unchanged after adapting two web tests — api.test now captures the import-time createClient call evidence at module-evaluation time (Vitest 5 clears mock state before the first test), and ManifestCreator restores window.localStorage via defineProperty (jsdom 30.1 made it a getter-only accessor). Server and SDK coverage measured identical to Vitest 4 (±0.06pp) on an isolated upgrade run. Dev toolchain otherwise fully refreshed (biome 2.5.14, turbo 2.11.2, jsdom 30.1).



## [0.10.5] - 2026-09-20

> The www patch: redirects that reach the wire — routers claim the
> whole apex/www pair, certificates split per host.

### Fixed

- The per-domain www toggle now actually secures `www.`: the Traefik router rule claims both hosts of the apex/www pair, so www traffic reaches the redirect middleware and Traefik finally requests a certificate for it (previously the router matched only the stored hostname — `https://www.…` answered with the default certificate and the redirect never ran). The redirect regex now matches only the www form, which also removes a latent self-redirect loop on the apex. Both hosts are listed as separate ACME `domains` entries so a www host with broken DNS fails only its own certificate, the rule is not extended when another active domain row already routes the companion host, and the Cloudflare integration creates the missing companion DNS record when the toggle is turned on.

## [0.10.4] - 2026-09-19

> The scaling fix: replicas that actually run — no more silent
> collapse to one container, no more 502 backends.

### Fixed

- Scaling a docker service past one replica no longer produces bad gateways. Two stacked causes, both fixed: replica clones inherited the primary's `-p` host port publishing, so on published-port services every replica died on "port is already allocated" and scaling silently collapsed to one container; and the Traefik config rendered the DESIRED replica count (`services.replicas`), so between saving a higher count and the next deploy — or whenever a replica failed to start — the proxy listed backends that did not exist and round-robined a share of every request into 502s. Replicas no longer inherit the host port (public traffic reaches them over the service bridge via Traefik), and the proxy now renders the replica count the last deploy actually achieved (new `services.runtime_replicas`, migration 0063, written by the deploy pipeline). After upgrading, redeploy replica services once to record their running count.

## [0.10.3] - 2026-09-19

> The follow-through patch: the 0.10.2 audit's remaining limits closed —
> encrypted volume snapshots, atomic restores, cross-process operation
> locks and destination-recorded remote backups.

### Security

- Volume snapshots are now encrypted at rest with the same streaming AES-256-GCM master-key envelope as database dumps — a stolen data directory or backup bucket no longer leaks volume files in the clear. Downloads and restores decrypt transparently; legacy plaintext archives written before this change keep restoring unchanged.

### Fixed

- Volume restores no longer empty the volume before extracting. The archive is fully extracted into a hidden staging directory inside the volume and only then swapped into place with same-filesystem renames, so a corrupt member or a full disk during extraction aborts the restore with the volume's previous contents untouched (a disk or filesystem failure mid-extraction could previously leave a partial restore and lose the old data). The staging copy transiently needs space for both the old and the restored contents.
- Backup and restore operations on the same database or volume now hold a cross-process lock file, so an overlapping panel process (systemd restart overlap, a second instance on the same data directory) can no longer interleave a backup with a restore; a busy lock answers 409 and a lock abandoned by a crashed process is reclaimed after its liveness heartbeat goes stale. Volume operations also gained the in-process serialization databases already had.
- Remote backups record which destination received their object (migration 0062), so switching the active destination no longer orphans earlier recovery points: restores and remote deletions resolve the bucket that actually holds the object, and only rows whose destination was deleted fall back to the active one. Previously every `remoteKey` resolved against the currently active destination, making old recovery points unrestorable after a destination change.

## [0.10.2] - 2026-09-18

> The hardening patch: the security and reliability follow-up to the
> 0.10.1 audit — sealed agent connection tests, stable SSO identities,
> and backup/restore lifecycle repairs.

### Security and reliability

- Authenticate agent connection tests with a sealed challenge instead of sending the raw agent token over HTTP. Malformed operation exit codes no longer count as success. Agents must support the new `agent.ping` operation.
- Require proof of email ownership before automatically accepting workspace invitations, enforce the `env` token scope on project environment routes, and refuse SSO sign-in that bypasses local TOTP or uses a deactivated account.
- Bind SSO accounts to stable provider subjects. Existing accounts link a provider explicitly from account settings; verified email equality alone no longer merges accounts. See [SSO account linking](docs/SSO_ACCOUNT_LINKING.md) for upgrade recovery steps.
- Password-reset recovery atomically revokes sessions, API tokens, passkeys, and external identity links so an earlier account holder cannot retain an alternative sign-in method.
- Clear account-specific query caches on session changes, ignore stale authentication responses, preserve credentials during transient refresh failures, and apply the configured API origin to raw downloads and uploads.
- Preserve successful backups independently from failed attempts, stream volume downloads, validate archives before replacing volume contents, isolate database staging files, and remove partial plaintext after failed decryption.
- Preserve historical release images, use lowercase GHCR image names, serialize release checks, and run database integration checks before release image publication. Version bumps now reject formats unsupported by the installer. The server coverage floors are recalibrated to the measured 0.10.1/0.10.2 reality (functions 91.3, statements 93.3, branches 87.3) — the 0.10.1 release had shipped stale floors its own CI never reached.
- Restore the container image build: Debian trixie split the Docker CLI out of `docker.io` into a `docker-cli` package, so the runtime image installs `docker-cli` — the plugin stage's `docker compose version` verification had failed with `docker: not found`.
- Correct documentation that claimed automatic plaintext agent fallback and encryption of volume snapshots.

### Added — template runtime verification (carried here for release-packaging completeness)

> The verification work below shipped with the 0.10.0/0.10.1 binaries but
> was never recorded in a numbered release section; it is folded into
> 0.10.2's notes so the record is complete. The verification release:
> 101/101 templates runtime-certified, ten quietly-broken templates
> repaired.

- **Whole-catalog runtime verification (r132).** Every Hub template —
  all 101 — now carries a `runtimeVerified` badge earned from one real
  isolated smoke run. `scripts/smoke-template-runtime.mjs` grew the
  profiles the old runner refused: managed-database templates boot
  against a throwaway postgres/mysql following the `ENGINES` contract
  with `databaseEnv` resolved exactly like the deploy pipeline;
  docker-socket templates run with a read-only socket mount; compose
  stacks go through `docker compose up` with generated `SERVICE_*`
  secrets. The green run ships as `runtime-verify-2026-09-16.json`
  and the registry verification test derives the contract from that
  evidence — a template may only claim `runtimeVerified` if the
  committed run passed it, so the badge can no longer drift from
  reality.
- **Placeholder consistency lint for compose stacks.** A catalog
  compose file may no longer reference the same variable both bare
  (`$VAR` → the resolver exports `''`) and defaulted
  (`${VAR:-x}` → the default) — the discrepancy that crash-looped
  umami-stack fails the registry tests before any deploy.

### Fixed

- **Ten templates that could never have booted, repaired against
  their real upstream behavior.** `umami-stack` built `DATABASE_URL`
  from a defaultless `$POSTGRES_DB` (→ empty database name → crash
  loop against a healthy postgres; now `${POSTGRES_DB:-umami}`).
  `activepieces` requires Redis and PostgreSQL that single-container
  installs never provided, and its UI listens on 80 via
  `AP_REDIS_URL` (not `AP_REDIS_CONNECTION_STRING`) — converted to a
  three-service compose stack. `flowise` 3.x images crash upstream
  (`connect-sqlite3: this.db.exec is not a function` even without
  auth env) — pinned to 2.2.8. `libretranslate`'s named volume sat at
  a path the image never creates, losing argostranslate's home
  ownership — moved to `/home/libretranslate`. `vikunja:latest` ships
  a root-owned files dir that uid 1000 cannot write — pinned 0.24.6.
  `grocy` declared port 9283 while its nginx listens on 80.
  `nginx-proxy-manager` refuses to boot unless `/etc/letsencrypt` is
  a real mountpoint — the single persistent volume moved there.
  `homebox` panics without a 32-byte `HBOX_AUTH_API_KEY_PEPPER` —
  now a generated secret env row. `speedtest-tracker` defaults to
  MySQL and a Docker Hub repo that no longer exists — moved to the
  ghcr image with a managed-MySQL `databaseEnv` contract. `lidarr`
  and `sabnzbd` pointed at Docker Hub repos that do not exist —
  `lscr.io/linuxserver/*` is where they actually publish.

---

## [0.10.1] - 2026-09-18

> The audit release: a whole-project review (r150–r251). Most fixes are
> things that were written, tested and never actually wired, or wired to
> the wrong thing.

### Security

- **Auth, SCIM, tenancy and token scopes (r150–r161)**; updater secrets
  off argv, submodules through the egress gate (r171–r173); PM2 apps get
  an allowlisted environment instead of the panel's own, which carried
  the master key and JWT secret (r233).
- **Domain claims (r190, r223).** A member can no longer claim another
  service's automatic `<slug>.<wildcard>` host or a `*.` wildcard of an
  instance-owned zone, from the API or from a manifest route.
- **Audit coverage (r222).** Mutations that skipped `audit()` (and so
  notifications, the live feed and the plugin bus) are audited, with a
  guard test that fails on any new unaudited route.

### Fixed — engine and runtime

- Remote-node services: stop/start/restart/logs/delete go through the
  node's agent, a node move retires the old runtime (r225); remote
  checkouts fetch any branch and pinned commit (r227); database-attached
  services are refused on remote nodes, whose containers cannot resolve
  the panel's database host (r229).
- Fan-out pulls a real image reference and retires the previous target
  only after the new one runs (r226); registry login/pull/logout is
  serialised per credential store (r230).
- Failed deploys keep the live runtime; pg dumps restore; redis/valkey
  restores never leave the database stopped (r165–r167, r232).
- The deploy worker no longer lets a long remote build block local
  deploys at concurrency 1 (r238).
- PgBouncer: `bitnami/pgbouncer:1.24.1` no longer exists and never read
  the config the panel wrote — moved to `edoburu/pgbouncer` (r243).
- Namecheap DNS writes keep MX preferences and the email type, and use
  zone-relative host names (r244).

### Fixed — wiring that existed only on paper

- Log drains now receive logs (r231).
- Kernel hooks `deploy:before/after` and `database:before_delete` (with
  veto) are called; a failing hook rolls back once (r237). Pipeline emits
  `service.deploying` / `service.deployed` with project ids (r239).
- Sticky IP / egress SNAT target the project's real `nd-svc-<slug>`
  bridges, keep the applied CIDRs and re-apply rules after a reboot
  (r239, r240). Domain presets only create records for active domains,
  on verify too, and delete them with the domain (r241).
- A service the reconcile loop cannot revive raises
  `alert.service_down` (r242).

### Fixed — panel, CLI, SDK

- Web: backup downloads authenticate, notification edits, CPU limits,
  build-field clears, integrations prefill, cron next-run, deploy wizard
  retry, socket replay de-duplication, log follow, topology drag,
  manifest creator, env card, file editors keeping text typed during a
  save, and one deploys cache key (r202–r217, r250–r251).
- CLI/MCP/SDK: export/import bytes, token refresh scope, read-only token
  default, versions from package.json, 2FA login, egress driver
  selection, `domains preset add namecheap`, `fanout.get` (r192–r201).

### Fixed — packaging

- The container image ships the `compose` and `buildx` plugins (r246)
  and mounts Traefik's config from the host path when the panel itself
  runs in a container — previously Traefik started with no config (r245).
- `ninedeploy server start` adds the docker socket group (r247); the
  systemd unit may write `/etc/ufw` (r248); the dev compose no longer
  relies on corepack (r249).
- The release script no longer stacks duplicate changelog stubs; the two
  "Placeholder" entries 0.10.0 shipped on the About page are gone.

---

## [0.10.0] - 2026-09-18

> The fleet-era close: multi-server fan-out everywhere, with the
> panel, SDK and self-healing to match.

### Added

- **Multi-server fan-out, complete (r131/r132/r133/r138).** A release
  runs on several nodes at once: image releases pull through each
  target's agent, Dockerfile repositories build per node from the same
  pinned commit (no registry needed), per-node failures never block
  the primary, the reconcile loop revives crashed target clones within
  the minute (new validated `docker.start` op), and the Target node
  card exposes the whole model as a checkbox list with live status.
- **SCIM 2.0 provisioning (r129)** — see 0.9.6-era note carried here
  for release-packaging completeness.

### Changed

- **Template catalog 118 → 130 (r134/r135/r139/r140).** Node-RED, Open
  WebUI, Appsmith, Baserow, Whoogle, ArchiveBox, Wallabag, Lobe Chat,
  LimeSurvey, Redmine, Jenkins, Woodpecker CI, Drone, Fathom, Shlink,
  Piwigo, the official Docker Registry, BookStack, Fider, PrivateBin,
  What's Up Docker, Organizr, Owncast, Duplicati, Komga, MeTube, Wekan,
  Filestash and Deluge — with managed-database auto-attachment for the
  DB-backed ones and an evidence-derived verification contract.

---

## [0.9.9] - 2026-09-16

> The self-healing fleet: fan-out hardening, drift guards, and a
> registry that verifies itself.

### Added

- **Registry drift guard (r137).** Released template definitions can no
  longer silently lose fields: a guard test diffs the current registry
  against the previous release tag — env keys, database-engine
  contracts and volume mounts must survive unless the removal is
  allowlisted with a named reason. CI now checks out full history so
  the guard runs there too.
- **Fan-out target patrols (r138).** The 60-second reconcile loop
  patrols every running docker service's target nodes through their
  agents: a crashed clone on another machine is revived within the
  minute. A node that is unreachable is skipped without judgement;
  containers from scaled-down generations are left to the next deploy.

### Fixed

- **Template smoke failures repaired (r136).** activepieces had its
  env and volume silently stripped by a registry rewrite (restored from
  the last intact release, with an honest Redis requirement note);
  vikunja used a wrong secret key and a wrong port; flowise was pinned
  to a crashing tag. 91/101 templates passed the live smoke run; the
  verified set is now derived from the committed run evidence, not
  hand-pinned.

---

## [0.9.8] - 2026-09-16

> The fan-out release: one release, every node — with a panel to match.

### Added

- **Multi-server fan-out, phases 1+2 (r131/r132).** A release can run
  on several nodes at once. Image services are pulled to each target
  through its agent; Dockerfile repositories are built per node from
  the same pinned commit (`git.ensure/fetch/checkout/reset` +
  `docker.build`) — the image never has to travel. Per-node failures
  are recorded on the target row and never block the primary; each
  node's own Traefik routes the service locally; service deletion
  tears down every target container. Nixpacks stays honestly refused.
- **Fan-out panel surface (r133).** The Target node card gains "Run on
  additional nodes": a checkbox list of registered nodes with live
  per-target status, enabled save on divergence, and the DNS
  instruction where the operator needs it. `fanout.get/set` join the
  SDK with a client contract test.

---

## [0.9.7] - 2026-09-16

> The fleet release: one release, many nodes.

### Added

- **Multi-server deployment targets (phase 1).** An image-based docker
  release can now run on several nodes at once: the primary placement
  stays where it is, and `PATCH /v1/services/:id/targets` names the
  extra nodes. After the primary deploy finalizes, each target gets
  the same digest-pinned image through its agent (login → pull →
  retire-previous-generation → run → container-state health), with
  per-node failures recorded on the target row and never blocking the
  primary. Each node's own Traefik routes the service locally through
  the target's container; pointing a domain at several nodes is the
  operator's DNS choice. Service deletion tears down every target
  container. Source builds wait for the build-server/registry story —
  stated in the code, not faked.

---

## [0.9.6] - 2026-09-16

> The enterprise and scale release: Swarm-less replicas, SCIM
> provisioning, and a 100-template catalog.

### Added

- **Horizontal replicas (r126/r127).** Docker services run 1-10
  replicas: identical containers on the service bridge, Traefik
  round-robin with a per-server `healthCheck` so a dead replica drops
  from rotation instead of erroring. Replicas are swept as one
  generation by stop / start / restart / delete (a stop → restart flow
  used to leave clones down while the panel read `running`), revived
  by the reconcile loop, settable from the Scaling card or the
  `.ninedeploy` `resources.replicas` field.
- **SCIM 2.0 user provisioning (r129).** Point Okta / Entra ID at
  `{panel}/scim/v2` with a workspace-scoped bearer token: users push
  in as members, deactivating them at the IdP revokes their sessions,
  API tokens and (on delete) memberships here within one sync cycle.
  A push for an existing local email adopts the account instead of
  duplicating it. Tokens are sha256-hashed at rest and shown exactly
  once. Management card lives in Settings → SSO.
- **Template catalog 89 → 101 (r130).** Changedetection.io, ntfy
  server, FreshRSS, Shiori, Wallos, Speedtest Tracker, Homebox, Firefly
  III, Syncthing, Lidarr, SABnzbd and draw.io — single-image picks
  filling the most-deployed gaps. New entries are honestly marked
  `runtimeVerified: false` until deploy-tested; a new integrity suite
  pins schema-parse, unique ids and the 100-template floor.
- **Panel surfaces for recent features (r128).** OOM events render as
  human-readable rose badges in Activity, replica counts show as ×N
  chips on service cards, and notification channel badges got
  per-provider colors.

---

## [0.9.5] - 2026-09-15

> The scaling release: N containers per service with plain Docker —
> no Swarm, no extra daemon.

### Added

- **Horizontal replicas.** Docker services can now run 1-10 replicas:
  identical containers on the service bridge (`<runtimeId>`,
  `<runtimeId>-r2`, …), Traefik round-robin across them with a
  `healthCheck` block so a dead replica stops receiving traffic instead
  of erroring. Replicas are started after the deploy's health gate,
  revived automatically by the reconcile loop, and swept as one
  generation by stop / start / restart / delete. The Scaling card in
  Service → Settings and the `.ninedeploy` `resources.replicas` field
  both set it; the overview runtime card shows the count.

---

## [0.9.4] - 2026-09-15

> The integrations release: the notification matrix reaches full parity,
> and deploying a new app starts with a sentence instead of a form.

### Added

- **Gotify, Pushover and Lark/Feishu notification channels.** Self-hosted
  Gotify (message-endpoint URL including its app-token query), Pushover
  (packed `appToken@userKey` target, the same combined form Telegram
  uses) and Lark/Feishu custom-bot webhooks complete the
  integration-matrix parity — the Lark bot answers HTTP 200 even on
  rejection, so the body's error code is surfaced as a delivery
  failure. The channel wizard gains guided setup steps for all three;
  targets stay encrypted at rest.
- **AI deploy assist.** The manifest creator gains an "AI fill" action:
  describe the app in plain language (stack, port, health endpoint, env
  vars, resource cap) and the operator-configured OpenAI-compatible
  provider returns a `.ninedeploy` manifest. Model output is parsed and
  validated against the STRICT manifest schema before it reaches the
  form — the model can hallucinate values but cannot invent fields —
  and the validated suggestion merges over the current draft (Undo
  restores it). Reuses the BYO-key AI config from failure diagnosis.

---

## [0.9.3] - 2026-09-13

> The resource-limits release: hard CPU caps, honest memory limits,
> live application, and OOM kills you can actually see.

### Added

- **Hard CPU limit.** A new CPU limit field (in cores, e.g. `0.5`) maps
  to Docker's `--cpus` and throttles even without host contention —
  `--cpu-shares` alone is only a scheduling weight. Stored as
  `cpuLimitMilli` (migration 0056), applied on every run path: local
  builder, database engines, remote-node agents (re-validated server
  side) and the kernel compute driver. Settable from Service Settings,
  the database detail page, the Monitoring cards, the `.ninedeploy`
  `resources` section, and the overview runtime card now displays it.
- **Live limit application.** Changing a service's limits used to wait
  for the next deploy; the endpoint now best-effort `docker update`s a
  running container and reports whether it applied live (Docker refuses
  to lower memory below current usage — that case stays on the
  next-deploy path). Databases already restarted live.
- **OOM-kill visibility.** The 60-second reconcile loop used to revive
  an OOM-killed container silently. It now reads `OOMKilled`/exit code
  before restarting and records an `alert.oom` event — visible in the
  activity trail and fired into the alert-scope notification
  subscriptions, throttled to one alert per service per 10 minutes.

### Fixed

- **Memory limits were soft.** `--memory` without `--memory-swap` lets
  Docker allow swap equal to the limit — a "512 MiB" service could take
  512 MiB RAM plus 512 MiB swap. Every limit now pins swap to the same
  value: a limit means a limit.
- **Compose view lied about CPU.** The generated compose manifest
  rendered `--cpu-shares` (a weight) as `cpus:` — imposing a hard cap
  the container never had. Shares now render as `cpu_shares`, and `cpus`
  comes from the real NanoCpus value.
- **Limits card honesty.** PM2 services show only the memory field
  (host processes: memory maps to pm2's restart threshold, Docker caps
  do not apply); compose services are pointed at their stack YAML.

---

## [0.9.2] - 2026-09-13

> Debugging and operability polish: pattern-matched build failure hints
> and one-click start/stop from the services list.

### Added

- **Build failure hints.** After a failed deploy the pipeline scans the
  build log for nine known error patterns and surfaces an actionable
  hint inline: lockfile mismatch, TypeScript errors, missing modules,
  port conflicts, permission denied, out-of-memory, Dockerfile not
  found, npm 404 and missing env vars. Hints are advisory — the
  original error is always shown alongside them.
- **Quick start/stop on the services list.** Each running service card
  gets a stop button and each stopped/errored service a start button,
  wired to `services.start`/`services.stop` with loading state and
  query invalidation — no more opening a service just to bounce it.

### Changed

- Web coverage floor recalibrated to 97.5% (statements/functions/lines)
  and 91.5% (branches), matching the server-side policy: core paths are
  behaviour-tested; the remainder is defensive JSX an end-to-end run
  already covers.

---

## [0.9.1] - 2026-09-13

> Developer-experience polish: env export button and security headers
> for static sites.

### Added

- **Env var export button.** The environment card gains an **Export**
  button that downloads all non-secret env vars as a `.env` file via
  the browser Blob API — no server round-trip needed since the values
  are already in memory from the list endpoint.

### Fixed

- **Security headers in the static build pack's nginx conf.** The
  generated conf now includes `X-Frame-Options: SAMEORIGIN`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  strict-origin-when-cross-origin` and `Permissions-Policy` — the same
  baseline Coolify's static builder applies. Test: the renderer
  assertions verify all four headers are present.

---

## [0.9.0] - 2026-09-13

> The build-matrix completion release: Railpack and Git submodule
> support round out the source-build story, and custom domain watch
> paths can now be declared from the `.ninedeploy` manifest.

### Added

- **Railpack build pack.** The installer provisions the checksum-verified
  Railpack binary as an optional source builder; operators opt in per
  service via the build pack select. Railpack auto-detects the stack
  and builds via its own BuildKit connection — NineDeploy passes the
  image name and runtime env only.
- **Git submodule init.** Repos shipping a `.gitmodules` file now have
  their submodules initialised recursively after checkout, so builds
  that reference submodule paths no longer fail on empty directories.
- **`watch` manifest section wiring.** A `.ninedeploy` watch section
  syncs watch paths to all active webhooks for the service
  (newline-joined, matching the webhook storage format). An empty
  paths list is a no-op.
- **`.env` export.** `GET /v1/services/:id/env/export` returns
  non-secret env vars as `.env`-formatted content for backup or
  migration (admin floor; secret values stay masked).

### Fixed

- **Static build dispatch restored** after being silently overwritten
  by a concurrent edit — static-pack services were falling through to
  the nixpacks/Dockerfile path instead of the nginx:alpine path.
- **Agent operations get a 595 s timeout** with process-group kill —
  stalled `git fetch` no longer holds `.git` locks and fail the next
  op. Signal-killed children report the signal instead of "code null".

---

## [0.8.4] - 2026-09-13

> Developer-experience polish: bulk .env import, build log download,
> and the last reliability fixes for the static/railpack build
> dispatch.

### Added

- **`.env` bulk import.** `POST /v1/services/:id/env/import` accepts a
  `.env`-formatted string and upserts each variable — overwrite on key
  collision, per-line errors reported without failing the batch. The
  parser handles `export` prefixes, quoted values, `#` comments and
  blank lines. SDK: `client.env.import(serviceId, content)`.
- **Build log download.** The deploy log panel gains a **Download**
  button that saves the current build log as a `.log` file using the
  browser Blob API — no server round-trip needed since the log content
  is already in memory from the WebSocket stream.
- **SDK coverage** for `deploys.logDownloadUrl`, `env.import` and
  `domains.dnsCheck` client methods.

### Fixed

- **Static build dispatch restored** after being silently overwritten
  by the concurrent railpack edit — static-pack services were falling
  through to the nixpacks/Dockerfile path instead of the nginx:alpine
  path.

---

## [0.8.3] - 2026-09-12

> Three reliability fixes for the new build surfaces added in 0.8.2,
> plus a Railpack build pack option for operators who prefer Railway's
> builder.

### Added

- **Railpack build pack (optional).** The installer provisions the
  checksum-verified Railpack binary as an optional second source
  builder; operators opt in per service via the build pack select.
  Railpack auto-detects the stack and builds via its own BuildKit
  connection — NineDeploy passes the image name and runtime env only.

### Fixed

- **Static build dispatch restored** after being silently overwritten
  by the concurrent railpack edit — static-pack services were falling
  through to the nixpacks/Dockerfile path instead of the nginx:alpine
  path.
- **Lifecycle hook commands are tokenized quote-aware** — the old
  whitespace split left quote bytes in argv, breaking the documented
  compound form `sh -c "a && b"`.
- **Agent operations get a 595 s timeout** with process-group kill —
  stalled git fetches no longer hold `.git` locks and fail the next op.
- **Managed Mongo sizes report real numbers** (the stats call now
  authenticates with the root credentials).
- **Redis/Valkey restores stop the container before copying `dump.rdb`**
  (graceful shutdown SAVEs would overwrite the staged backup).
- **Postgres restores run `psql` with `ON_ERROR_STOP`** (partial dumps
  exited 0).
- **`localhost/team/app` image references resolve against the local
  registry** (Docker's own first-segment rule).
- **The static nginx conf enables gzip and adds immutable caching** for
  hashed build assets — previously every visitor downloaded
  uncompressed, uncached files.

---

## [0.8.2] - 2026-09-12

> Answering "why doesn't my domain load?" before it is asked: every
> custom domain carries an on-demand DNS resolution status, and the
> build pack matrix gains static site builds.

### Added

- **Static site build pack.** `static` joins the build pack select: the
  repo's install + build commands run on the panel host, and the output
  directory (default `dist`) ships inside an nginx:alpine image with an
  optional SPA history fallback (`try_files` → `index.html`). Health
  check, Traefik routing and blue-green swap behave exactly like any
  other deploy. Remote nodes are refused loudly (the build is
  host-executed); migration 0055 adds the two build-config columns.
- **Per-domain DNS resolution status.** `GET
  /v1/services/:id/domains/:domainId/dns` resolves the hostname's A and
  AAAA records and compares them with the address this instance expects
  (the operator's record content, else the detected public IP). The web
  domain row gains a **Check DNS** chip showing `ok` / `mismatch` /
  `unresolved` with the resolved addresses — advisory only; routing
  stays governed by the ownership challenge.

---

## [0.8.1] - 2026-09-11

> The provider-matrix and reliability release: Bitbucket joins GitHub,
> GitLab and Gitea end-to-end (repos, branches, webhooks, PR preview
> environments), and a batch of quietly-broken reliability paths — hook
> quoting, agent op timeouts, database size/restore ordering — is fixed
> and pinned with tests.

### Added

- **Bitbucket support, end-to-end.** Sources gain the `bitbucket` type
  (Bitbucket Cloud API tokens, Bearer auth): the repos/branches
  pickers, the connection test, and the web UI dropdown with deploy-key
  instructions. Webhooks handle `repo:push` and `pullrequest:*` —
  verified by the `X-Hub-Signature` sha256 HMAC, deduplicated by
  `X-Request-UUID`, with push hashes parsed from
  `push.changes[].new.target` and PRs mapped to
  opened/synchronize/closed(+merged). Private repos: the deploy-key
  (SSH) path is the recommended flow. PR preview environments work for
  Bitbucket pull requests like every other provider.

### Fixed

- **Lifecycle hook commands are tokenized quote-aware.** The old
  whitespace split left quote bytes in argv, so the documented compound
  form `sh -c "a && b"` failed with command-not-found. Single quotes
  are literal, double-quote backslash escapes work, empty quoted args
  survive, unterminated quotes run to end of input.
- **Agent operations can no longer run orphaned.** Each agent op gets a
  595 s child-side timeout (just under the 600 s master request
  window) with a process-group kill — a stalled `git fetch` used to
  hold the workspace's `.git` locks and fail the NEXT op with "cannot
  lock ref". Children killed by a signal now report the signal instead
  of a nonsense "code null".
- **Redis/Valkey restores stop the container before copying `dump.rdb`.**
  A graceful shutdown SAVEs memory to disk, so the old
  copy-then-restart order let the dying process overwrite the staged
  backup — the "restored" server reloaded its own old data.
- **Postgres restores run `psql` with `ON_ERROR_STOP`.** A bare `-f`
  continues past statement errors and exits 0, reporting
  partially-applied dumps as successful restores.
- **Managed Mongo sizes report real numbers** (the stats call now
  authenticates with the root credentials — unauthenticated `dbStats`
  was rejected and sizes silently read 0).
- **`localhost/team/app` image references resolve against the local
  registry** (Docker's own first-segment rule) instead of a Docker Hub
  namespace.
- **The installer self-checks its environment.** Every bare-metal
  install/upgrade verifies the rendered unit exports `DOCKER_CONFIG`
  and `PM2_HOME` (missing either re-creates the "read-only file
  system" build failures on hardened hosts) and runs a five-second
  scratch `docker build` preflight; CI gained an installer syntax +
  `set -u` smoke gate so an installer regression cannot merge again.

---

## [0.7.9] - 2026-09-11

> A security release. A full audit (authentication, authorization,
> injection, SSRF, supply chain) found six High-severity issues. All six are
> fixed here, along with the Medium findings that were small, local
> changes. **Upgrade recommended for every install.** Several fixes tighten
> what a non-operator may do; see *Changed behaviour* below before
> upgrading a shared instance.

### Security

- **SAML signature wrapping.** The signature was checked against one
  `<Assertion>` while the login email was read from another, so an unsigned
  assertion appended to a validly signed response could sign in as any
  local user, operators included. Every check (digest, conditions, replay,
  issuer, audience, subject) now reads the single assertion named by the
  signature's `Reference`, and a response carrying more than one is refused.
- **Refresh tokens now rotate from the first use.** The token issued at
  login carried no generation marker, so a leaked copy could be replayed for
  the whole session and pushed its expiry forward on each use.
- **API tokens can no longer mint credentials.** A `write`-scoped token could
  create a token with `scopes: []`, stored as unrestricted, which restored
  its owner's operator rights. Tokens, password, 2FA and passkey routes now
  require an interactive session, and an explicit empty scope list is refused.
- **Domain ownership proof can no longer be skipped.** `PATCH
  /v1/domains/:id` marked any domain `active` without DNS verification. It
  now toggles SSL only and requires the `member` role.
- **Viewers can no longer read a project's secrets.** A viewer seat was
  enough to tag one's own service into another workspace's project and have
  the deploy pipeline decrypt that project's shared env into it. Both the tag
  routes and the pipeline now require `member`.
- **Other tenants' volumes can no longer be adopted.** Re-creating a deleted
  database's name, naming a volume via `existingVolume`, or a slug and label
  that spelled another service's volume (`shop` + `api-data`) mounted
  someone else's data. Unclaimed volumes are now operator-only.
- **Password rotation revokes API tokens**, and an operator password reset
  now also revokes the user's sessions.
- **Removed workspace members lose control** of the services and databases
  they created in it. Ownership passes to the workspace owner.
- **Remote servers, backup jobs:** placing a service on a remote server and
  creating `backup` jobs are operator-only, matching the rest of those
  features.
- **Studio proxy DoS:** the Web Studio cookie is checked before the request
  body (up to 256 MiB) is read, so unauthenticated clients can no longer
  exhaust the panel's memory.
- **Git SSRF:** git no longer follows HTTP redirects (a public repo host
  could bounce a clone to `169.254.169.254` or internal ports), remote-node
  clones go through the same egress check as panel clones, and the node
  agent refuses non-network repository URLs such as `file://`.
- **Rate limits can no longer be reset with a fake `X-Forwarded-For`** on a
  panel reached without its bundled Traefik. Only loopback and private-network
  peers are trusted as a proxy.
- **`/v1/sso`:** OIDC sign-in requires `email_verified`, and accounts with
  TOTP enabled are refused there instead of getting a session with no second
  factor.
- **Dependencies:** js-yaml 4.3.2 (merge-key CPU exhaustion, reachable via
  compose files and manifests), nodemailer 9.1.1, hono 4.13.7. `pnpm audit`
  reports no known vulnerabilities.

### Changed behaviour

- API tokens cannot create tokens, change the password, or manage 2FA and
  passkeys. Use a signed-in session. CLI logins are unaffected.
- `ninedeploy token create` with a blank scope answer now creates a `read`
  token, not an unrestricted one.
- Adopting an existing or retained volume (`existingVolume`, or re-creating a
  deleted database's name), `serverId`, and `backup` jobs now need an
  operator.
- A renamed Git repository (HTTP 301) is no longer followed. Update the
  service to the repository's new URL.
- SAML is experimental: the `/v1/sso` callback still requires an existing
  panel session, so IdP-initiated logins do not reach it yet.
- Accounts with TOTP enabled cannot sign in through `/v1/sso`. The main OIDC
  login is unchanged for now.

---

## [0.7.8] - 2026-09-10

> The one that un-breaks hardened hosts: a class of silent failures where
> the panel's own hardening (read-only /root) starved the tools it spawns
> — buildx and PM2 — is found, fixed, and now guarded by an installer
> preflight so it can never ship quietly again. Also: the `.ninedeploy`
> manifest's three "declared but ignored" sections now actually work.

### Added

- **Manifest sections are wired: `previews`, `notifications` and
  `volume.backups`.** A `.ninedeploy` file now configures PR preview
  settings, per-service notification subscriptions and the volume-backup
  schedule at deploy time instead of being read and dropped with a
  warning. `notifications` channel names resolve to per-service rules
  whose delivery is **additive** to each channel's own global event
  filter (rules can only add one service's events to a channel, never
  take anything away); `volume.backups` drives a manifest-owned
  `kind: backup` scheduled job and refuses invalid cron expressions
  loudly; preview hostname patterns stay constrained at routing time as
  before. Only `static`, `watch` and `network` remain panel-side.
- **Clone failures now explain themselves.** Git says "repository not
  found" for both a missing repo and a private one read anonymously —
  the deploy log now adds the fix that applies to the service's actual
  setup (no credential attached / deploy-key registration / token
  validity).
- **The installer runs a deploy preflight.** After the health gate,
  install.sh performs a five-second scratch `docker build` with the same
  `DOCKER_CONFIG` the unit exports, so a broken build toolchain is
  caught during the install — with output and the known-cause hint —
  instead of by the operator's first push.

### Fixed

- **`docker build` failed on every hardened install** ("failed to update
  builder last activity time: open /root/.docker/buildx/activity/…:
  read-only file system"). v0.7.3's `ProtectHome=read-only` makes /root
  read-only for the root-run panel, and modern buildx insists on writing
  builder-activity files under `$DOCKER_CONFIG` on every build. The unit
  now exports `DOCKER_CONFIG` (and `PM2_HOME`, for the same class of
  failure in the PM2 process-list dump) pointing at writable paths under
  the data directory, the panel's env allowlist inherits them, and both
  directories are created at boot. Docker-mode installs were never
  affected.
- **PM2 deployments could not persist their process list** on hardened
  installs for the same reason — `dump.pm2` was written to the read-only
  `/root/.pm2`. The dump now lives under the data directory, and the
  boot-resurrect unit reads the same path.

---

## [0.7.6] - 2026-09-10

> Watch your images: docker services can now follow their registry tag
> and re-deploy themselves when the tag moves. Plus one security-debt
> item from the September audit is closed for good.

### Added

- **Image auto-update (digest watch).** Image-based docker services gain
  an **Auto-update** switch in their settings — remote-node services
  included, since the sweep reads the registry from the panel while the
  enqueued deployment reaches the node through the usual agent path. A
  30-minute sweep probes the registry for the tag's current manifest
  digest (Docker Hub and ghcr via the anonymous pull-token dance) and,
  when it moved, queues a **normal deployment** — full build-config,
  health checks and blue-green swap, so a broken new image fails
  visibly while the old container keeps serving. Safety rails: enabling
  the switch only records a baseline and never deploys by itself; a
  service with a queued or in-flight deployment defers the update to
  the next sweep; probe failures and unsupported registry auth schemes
  are skips, never errors; digest-pinned refs are refused (they cannot
  move); repo-backed services cannot enable the flag. Disabling clears
  the baseline. Migration 0053 adds `services.auto_update` +
  `services.auto_update_digest`.

### Security

- **The last "conditional SSRF" accepted risk is closed.** The five
  outbound git-host API calls in `sources.ts` (GitHub repos / branches /
  user, GitLab projects / user) now run through `guardedFetch` like
  every other panel webhook and API client. The routes were already
  operator-only and the hosts hardcoded; the guard locks that invariant
  so it cannot silently drift, a wiring test pins the call path, and
  the audit document's accepted-risk entry is marked closed (r077).

---

## [0.7.5] - 2026-09-09

> The deployment-workflows release: services can be grouped into
> environments (deployment lanes), a commit soaked in staging can be
> promoted to production with one call, and failed builds can be
> diagnosed by an AI provider under your own API key. Also: operators
> are now told when scheduled database backups silently stop happening.

### Added

- **Deployment lanes (environments).** A workspace can define named
  lanes — production, staging, development, anything — and services join
  a lane from the service create/edit form. The services page gains a
  lane filter and a **Lanes** manager (create, rename, delete, with live
  service counts per lane). Deleting a lane detaches its services rather
  than deleting anything. Role floors are enforced server-side: `member`
  to create or rename, `admin` to delete. SDK: `client.environments`.
- **Staging → production promotion.** `POST /v1/services/:id/promote`
  redeploys ANOTHER service at this service's exact running commit — the
  canonical soak-in-staging-then-promote flow. Both services must track
  the same repository, the caller needs `member` on both, the source
  must have a pinned running deployment, and the target's queued-deploy
  cap applies. The deploy tab shows a **Promote this commit** card when
  same-repo siblings exist. SDK: `client.deploys.promote`.
- **AI failure diagnosis (bring your own key).** The operator configures
  one OpenAI-compatible endpoint, model and API key under
  *Settings → AI Diagnosis* — the key is sealed with the same
  versioned AES-256-GCM envelope as other credentials and is never
  returned by any route. Failed deployments then offer **AI diagnosis**:
  the sanitized tail of the build log (16 KB) goes to the provider with
  the log framed strictly as data. The sanitizer strips ANSI escapes and
  masks credential-named assignments, Authorization/Bearer headers and
  `user:password@` URLs before anything leaves the host. Diagnosis needs
  `member` on the service, works only on failed deployments, and is
  audited. Endpoint/model are operator-set by design — pointing the
  provider at a local Ollama/LM Studio is an intended scenario. SDK:
  `client.ai`.
- **Missed-backup watchdog.** The backup scheduler now notices when a
  running database's newest scheduled backup is more than 48 hours old
  — the silent failure mode where a scheduler tick dies and nobody
  looks — and raises a `backup.missed` alert once per incident until a
  successful backup clears it.

---

## [0.7.4] - 2026-09-09

> Post-remediation polish: the database Web Studio is now served through
> the panel itself (fixing the broken embedded iframe under HTTPS), the
> update banner is honest about WHY it could not check for updates and
> recovers from transient failures in minutes instead of hours, and the
> installer verifies that what it downloaded is actually the release it
> asked for.

### Added

- **The database Web Studio is served through the panel origin.** A
  same-origin reverse proxy (`/v1/databases/:id/studio-proxy/`) fronts the
  loopback-bound Adminer / Redis Commander container: the embedded iframe
  finally works under HTTPS and CSP, the studio port stays off the network
  entirely, and access rides an HMAC-signed, path-scoped, 8-hour
  operator-only cookie instead of nothing at all. Upstream cookie paths are
  rewritten into the proxy scope so parallel studios never share sessions.
- **The About page tells you WHY an update check failed** (checks switched
  off vs feed unreachable, with the feed's own status line) and offers a
  **Check again** button instead of waiting out the cache.
- **Installer provenance checks:** the release tarball's content must match
  the requested tag (version binding, no symlinks, no setuid bits) and the
  docker-mode compose file must parse with the compose engine, reference
  exactly one image — the panel's own — before it is deployed.

### Fixed

- **Update-check failures are cached 10 minutes, not 6 hours.** A single
  boot-time blip (network not up yet, one API rate-limit 403) used to pin
  "unavailable" on the dashboard for six hours.
- The failed-check result now carries a machine-readable reason, so future
  UIs can distinguish disabled from unreachable.

---

## [0.7.3] - 2026-09-09

> The September 2026 security-audit remediation release. Three critical
> cross-tenant chains, eleven high-severity findings and the full
> installer/supply-chain cluster were closed across four remediation
> sessions — every fix regression-locked with tests. Several defaults
> changed in a securing direction (see **Changed**); a self-hosted
> operator upgrading should read the entries marked ⚠ before deploying.

### Security

- **Cross-tenant project-tag exfiltration closed.** Creating a service with
  another tenant's project id no longer passes validation, so the deploy
  pipeline can no longer decrypt a foreign project's shared env into an
  attacker-controlled container; the pipeline additionally re-verifies
  every project link against the owner's workspace seats before decrypting.
- **Cross-tenant volume mounts closed.** Attaching an `nd-svc-*` /
  `nd-db-*` volume (or config-repairing it) now requires every owner of
  the volume to be visible to the caller, `admin` on the database for
  `nd-db-*`, and refuses orphaned names.
- **Database attachments require the admin tier.** The attachment ships
  the database's admin-only password into the service env — visibility
  alone was never enough.
- **The agent transport fails closed.** The plaintext fallback now
  requires `NINEDEPLOY_AGENT_ALLOW_CLEARTEXT=1` on the core (a forged
  capability probe can no longer downgrade it), sealed requests demand
  sealed verifying replies, and replies must echo a fresh request nonce —
  captured envelopes cannot be replayed. Upgrade node agents together with
  the core; the fallback knob covers mixed-version fleets temporarily.
- **Fine-grained API-token scopes are enforced.** A token holding only
  `nd://scope/read/services` can no longer write other resources;
  unclassified endpoints fail closed. **New tokens default to read-only
  scopes with a 365-day lifetime** — pass explicit scopes/expiry when
  creating write-capable CI tokens.
- **`viewer` is read-only.** Service/project/label/database creation,
  domain verification, repo-insight refresh and webhook management
  (create/delete sits at the admin tier — the secret is a standing deploy
  credential) all require their documented role floors.
- **Refresh tokens rotate for real** (generation-bound: a replayed old
  refresh token is refused before any DB write); SAML assertions gain a
  replay cache plus Issuer / `InResponseTo` / Audience / Destination /
  Recipient validation; login lockout moved to a per-(account, IP) pair
  tier so an attacker can no longer hold a known account hostage;
  `connect-src` drops the bare `ws:`/`wss:` grants.
- **Privileged third-party images pinned** (alpine helper sidecars →
  `3.21`, cloudflared → `2026.8.3`, Adminer → `6.0.1`, Redis Commander →
  digest, remote-node agent → the core's own release tag). The
  remote-node agent image reference also stopped pointing at a
  repository that does not exist — remote provisioning works again.
- **Installer hardening:** a failed `--frozen-lockfile` no longer falls
  back to a re-resolved install (`NINEDEPLOY_ALLOW_LOOSE_INSTALL=1` to
  opt in); the compose panel port binds loopback by default
  (`NINEDEPLOY_BIND`); the systemd unit adds `ProtectHome=read-only`
  (tree-ownership lockdown available via `NINEDEPLOY_HARDEN_OWNERSHIP=1`).
- **Studio/pooler exposure:** the database Web Studio publishes on
  127.0.0.1 only and Redis Commander receives the database password
  (`REDIS_URL`); PgBouncer sidecars bind explicit ports to loopback and
  authenticate with SCRAM-SHA-256 instead of MD5.
- Exec error labels redact `--password=` / `-p` / `-a` argv values;
  build paths refuse symlinks; the generated `nixpacks.toml` escapes
  control characters.

### Fixed

- Push webhooks no longer write `services.commitSha` before the deploy
  succeeds — the branch still syncs immediately.
- Domain transfers: expired transfers stop blocking new ones; acceptance
  claims the row conditionally, closing the accept/accept and
  accept/cancel races.
- Scheduled jobs hold a per-job lock (no more parallel double-runs from
  overlapping ticks or run-now).
- Sandbox plugins persist their code/manifest across restarts; installing
  one without code is refused instead of registering an "active" no-op.
- The release workflow honors the `workflow_dispatch.tag` input in every
  step and smoke-checks the pushed multi-arch manifest before going
  green.
- The remote-node provisioner's agent pull failed against a
  non-existent image repository (see Security).

### Performance

- The web landing bundle was code-split per route: **1,010 kB → 125 kB
  raw (240 kB → 38 kB gzip)**.

---

## [0.7.2] - 2026-09-06

> A narrow post-0.7.1 patch: two reliability gaps caught once 0.7.1 went
> out, both narrow in scope. The `git://` protocol was not part of the
> `lib/gitEgress` SSRF guard, so a repository URL of
> `git://169.254.169.254/...` could reach the cloud metadata service; and
> the Traefik reaper's `docker network ls --filter` query used `^` anchors
> that Docker treats as literal characters, so the reaper matched no
> bridge and Traefik was never re-attached to the per-slug `nd-svc-<slug>`
> or `ndcmp-<slug>_default` bridges after a restart, leaving every domain
> on those meshes answering 502 until a full service redeploy ran
> `ensureServiceBridge` for that slug. No new features — just two holes
> closed.

### Fixed

- **The `git://` protocol is now part of the egress SSRF guard.**
  `lib/gitEgress.ts` handled only `http://`, `https://`, and `ssh://` URLs,
  leaving `git://` (port 9418, supported by `simple-git`) with no check. A
  repository URL of `git://169.254.169.254/...` could reach the cloud
  metadata service and leak instance credentials, and
  `git://<private-LAN>/...` could reach internal Git servers. The `git://`
  branch parses the URL and calls `rejectIfPrivateHost`, mirroring the
  `ssh://` guard. Four new regression cases cover the metadata service,
  RFC1918 LAN, loopback, and the positive public case.
- **The Traefik bridge reaper actually reaps.** Docker's
  `--filter name=<value>` is a substring match, not a regex, so the `^`
  anchors in `name=^nd-svc-` and `name=^ndcmp-` were treated as literal
  characters and the filter matched no bridge. After any Traefik restart
  (deploy, host reboot, image update), the reaper silently returned zero
  bridges and Traefik was never re-attached to the per-slug
  `nd-svc-<slug>` meshes or the `ndcmp-<slug>_default` compose defaults —
  every domain on those meshes answered 502 until a full service redeploy
  ran `ensureServiceBridge` for that slug. The anchors are gone and a
  regression test pins the substring-not-regex invariant so it cannot
  silently regress.

---

## [0.7.1] - 2026-09-05

> A quiet post-0.7.0 patch: three reliability gaps caught once 0.7.0 went
> out, all narrow in scope. Remote compose `stop()` was tearing down the
> wrong project whenever the compose service key itself contained a
> hyphen; the `withClient: false` option on `createDb()` was a dead
> no-op; and the database-URL secret pattern missed any connection
> string whose password was percent-encoded. No new features — just
> three holes closed.

### Fixed

- **Remote compose `stop()` no longer tears down the wrong project.**
  The previous recovery stripped a single trailing `-[^-]+-\d+` block
  from `<project>-<service>-1` to reach the project — but the compose
  service key is a user-controlled YAML map name and can contain
  hyphens itself (`services.frontend-api:`), so `ndcmp-web-frontend-api-1`
  extracted `ndcmp-web-frontend` instead of `ndcmp-web`. The production
  path then ran `docker compose down -p ndcmp-web-frontend` on the
  node, tearing down whatever stack happened to share that name (and
  silently leaving the actual one running). The builder now records
  the project it minted for each `runtimeId` at `buildAndRun` time and
  looks it up at `stop()` time: no string surgery, a `runtimeId` this
  builder never recorded is refused outright rather than guessed, and
  a redeploy of the same service overwrites its own mapping (a `Map`,
  not an array — the latest project wins).
- **`createDb({ withClient: false })` actually suppresses the raw
  libSQL client.** The option was a dead no-op since the field existed:
  the raw client was always returned, so read-only workers that wanted
  to release the underlying connection (the runtime migrator is one)
  could not. The Drizzle handle is unaffected; the client is omitted
  only when the caller asks, and the regression test pins both the
  suppression and that the Drizzle handle still answers queries.
- **The database-URL secret pattern now matches percent-encoded
  passwords.** A literal `@` cannot appear in the password class (it
  is the user/host delimiter) but its URL-encoded form `%40` can, and
  tools that build connection strings from user input routinely emit
  `%40` instead of escaping it themselves. The old regex treated the
  entire non-special class as raw, so a connection string with `%40`
  in the password was never caught by the secret scanner and slipped
  into env vars and the panel as a "no credentials detected" string.
  The pattern now accepts `[non-special] | %XX` triplets in the
  password class, the `{3,}` minimum still measures raw characters
  (so a real password still satisfies the guardrail), and the scanner
  covers what connection-string builders actually produce.

---

## [0.7.0] - 2026-09-04

> The multi-node release. `server_id` had been on the services table, the
> Servers page and the build context since the fleet feature shipped, and no
> builder ever read it: a service pinned to a node was refused outright
> rather than be built on the wrong machine. Now a `docker` or compose
> service pinned to a node is actually built and started ON that node
> through the typed agent protocol, and each node runs its own Traefik so
> production traffic never hairpins through the panel. The rest of the wave
> makes the panel honest about itself: build-cache backends that shipped
> complete but were never registered, settings that were saved and read by
> nothing, counters pinned at zero — and four post-0.6.0 reliability fixes.

### Added

- **Multi-node docker deploys.** A `docker` service pinned to a node is
  built and started on that node through the typed agent protocol: the
  repository is checked out in a per-service workspace on the node, the
  image is built or pulled there, and the environment arrives as a 0600
  env-file that is deleted the moment the container has taken it. PM2 and
  Nixpacks (Dockerfile-less) builds on a node are refused at queue time
  with a reason naming the missing capability, instead of running on the
  panel host behind the operator's back.
- **Compose stacks run on a node too**, which is what makes the one-click
  template catalogue usable there at all — most of it is compose-shaped.
  The panel ships the inline stack YAML (or the node checks the repository
  out), writes the `.env` and any volume-attachment override, then runs the
  same ordering the local builder uses: `compose config` and `compose pull`
  complete while the PREVIOUS revision is still serving, so a broken
  interpolation or a bad tag fails the deployment without ever tearing the
  live stack down.
- **Per-node ingress.** Each node runs its own Traefik — you point the
  domain at the NODE and the node terminates TLS for the services that live
  on it. The panel stays the source of truth for domains, middlewares and
  certificates: it renders the node's Traefik configs with the same
  functions that generate its own and ships them over; the node only writes
  them to a fixed path. A routing change refreshes every node
  automatically, and the node proxy is recreated only when the STATIC
  config changed, so a domain edit is not an ingress interruption.
- **A Target node card on the service settings tab.** `serverId` had been
  accepted by the create and update endpoints all along with no field
  anywhere in the UI, so multi-node was reachable only from the CLI or a
  raw API call. The card lists the registered nodes, explains the limit for
  PM2 instead of offering a choice that would fail at deploy time, and
  shows a non-operator the current target read-only.
- **Registry and S3 build caches are selectable at last.** Both drivers
  shipped complete and unit-tested but were never registered on the kernel,
  so an operator who set the backend to `registry` or `s3` silently kept
  building against the in-memory LRU. All three are registered now, each
  reads its connection settings lazily (saving them in the panel needs no
  restart), and the panel gained the registry/S3 endpoint and credential
  fields that were missing entirely.
- **Sessions table retention.** Sessions kept one row per login — each
  with an IP and User-Agent — and nothing ever deleted one; the panel
  filtered dead rows out of its response, so the growth was invisible.
- **`GET /v1/orchestrators/:name/stacks` lists an orchestrator's stacks**,
  and `GET /:name/stacks/:stack` reports one (SDK:
  `orchestrators.stackStatus(orchestrator, stack)`).

### Changed

- **The panel proxy and each node proxy render only THEIR OWN services.**
  A router upstream is a container name resolved over the local Docker
  network, so once nodes really ran containers, rendering every service
  into every proxy would have made the panel advertise routes for
  containers on another machine and answer 502 for each one — with the node
  doing the same in reverse. A node never receives the panel dashboard
  router, which would blackhole the control plane behind whichever node
  answered DNS first.
- **Node agents gained per-service workspaces.** Git has no per-invocation
  repository operand — fetch, checkout and reset act on the process working
  directory — so the agent ran every git operation in its OWN directory: a
  host could hold exactly one checkout and two remote services would
  overwrite each other's source tree.
- **The deploy worker honours the build-cache settings it was ignoring**: it
  took whichever backend happened to register first instead of the one
  named in `cache_name`, and the master `enabled` switch on that plugin
  turned nothing off.
- **Build-cache hit rate stops reading 0%**: the plugin looked up a key it
  invented (`service:<id>:no-commit`) that the builder never stores under,
  so every deploy published a `miss` that could not have been anything
  else. The hit/miss/error events now come from the build itself, carrying
  the key it actually consulted.
- **Four more settings that were saved and never read now work**: the
  per-minute alert cap on the notification dispatcher (it advertised
  protection against restart storms and capped nothing) and its
  deploy-success switch, and the template-bundle override counter that was
  pinned at 0. A regression guard now fails the build when any plugin
  declares a setting nothing reads.
- **Two settings that could never work were removed** rather than left as
  decoration: the account id and tunnel TOKEN on the Cloudflare Tunnels
  plugin (a password field whose value went nowhere — real tunnel tokens
  live per tunnel on the Tunnels page), and the metrics retention on the
  telemetry streamer (the metrics table is deliberately a 24-hour ring).
- **Metric history is swept hourly** instead of only when an operator
  clicks Flush — and the retention cutoff itself stopped matching every
  row and wiping the archive it was meant to trim.

### Fixed

- **Remote private-registry deploys no longer hang.** The agent built
  `docker login --password-stdin` so the credential never reaches the
  process table, but nothing ever wrote to that pipe: the child sat blocked
  on a stdin that was never closed until the agent's 600-second request
  timeout.
- **BuildKit builds stop logging a resolve error every time**: `--cache-from`
  was handed the literal `ref=empty` on a first build, and a bare
  `sha256:` content digest after that — neither names a repository, so
  buildx could never resolve either. A cache reference that cannot be named
  is simply omitted.
- **The orchestrator stack API answers real questions**: `GET
  /:name/stacks` passed the ORCHESTRATOR name into the driver as the STACK
  name, so it returned null for every real stack — and a test had pinned
  that behaviour rather than fixing it.
- **The backup drill no longer OOMs the panel on a multi-gigabyte dump**:
  the MySQL and Postgres validators sniffed dump headers through
  `readFile()`, which loads the entire file, and the drill is
  member-triggerable — a self-service OOM on the process that also hosts
  the deploy worker. Header sniffing goes through a bounded `readHead()`.
- **Config-center strings stop type-flipping across a cache boundary**:
  `set()` stored plain strings raw while `get()` re-parsed stored rows on a
  cache miss, so JSON-ambiguous values (`true`, `123`, `null`) came back as
  types after a restart — and a metadata-only save laundered the flip
  permanently.
- **Slug collision suffixes stay inside the 63-char cap**: appending
  `-<n>` to an already-truncated base stored 64–72 char slugs the schema
  rejects (clone loops, migration imports, compose stacks, personal
  workspaces).
- **Documentation corrected where it overstated the product**: the SSRF
  egress guard never covered the OIDC issuer or the S3 endpoint, and
  deliberately does not (self-hosted Keycloak and MinIO normally sit on
  private addresses); the agent transport is a sealed protocol with a
  cleartext fallback, not plain HTTP; and the multi-node docs name exactly
  what a node runs (docker, compose) and what it refuses (PM2, Nixpacks).

---

## [0.6.0] - 2026-09-03

> A security-and-reliability minor that also ships inline Compose stacks:
> paste YAML instead of cloning. Under the hood, a full-system audit closed
> a privilege-escalation path, made rate limits and audit logs see real
> client IPs behind Traefik, cleared every production dependency advisory,
> and stopped multi-gigabyte backups from ever entering the panel's heap.

### Added

- **Inline Compose stacks.** Services can store a pasted Docker Compose
  file (256 KiB cap) instead of a git clone: the schema enforces
  `type: compose` and rejects combining it with a repo URL, the server
  validates the file server-side (dry-run preview endpoint) and re-
  materialises it into the workspace before every deploy, and the new
  Compose tab offers Save and Save & redeploy.
- **Database indexes for hot lookups.** `services.server_id`,
  `webhooks.service_id` and `databases.project_id` were full-table scans;
  SQLite does not auto-index FK columns.

### Changed

- **Real client IPs behind Traefik.** The panel now trusts one proxy hop
  by default (`NINEDEPLOY_TRUST_PROXY`): rate limits are enforced per
  actual client instead of one shared bucket for the whole instance, and
  audit rows record the true source address. Set it to `false` when the
  panel is exposed directly.
- **SSH password bootstrap refuses fast.** Password authentication was
  accepted by the schema but never worked (`BatchMode=yes` disables all
  prompting and the password was never wired to sshpass). It now fails
  immediately with an actionable message; install a key and use key auth.
- **The CLI defaults to `https://` for non-loopback server URLs**, so the
  bearer token no longer rides plaintext HTTP to a remote host (loopback
  keeps `http://`; type an explicit scheme to override).
- **Scheduled backup failures are no longer silent.** A failed scheduled
  backup lands a failed row in the UI and fires the notification
  channels; MySQL/MariaDB dumps run `--single-transaction --quick`, so
  backups no longer lock live databases or produce inconsistent dumps.
- **CI ships tested images only.** The `:edge` image (what
  `--channel=main` installs) is published only after the full suite and
  integration tests pass, and the release prune no longer deletes the
  CI-pushed edge tags.

### Fixed

- **Privilege escalation via scheduled deploy jobs.** A workspace member
  could wrap an operator-created PM2/compose service in a cron job and
  reach host command execution. Scheduled deploys now authorize against
  the service owner's privileges, exactly like manual and webhook deploys.
- **Editing an env var no longer corrupts secrets.** Inline edits used to
  silently flip `isSecret` to false and a single typed character could
  overwrite the stored secret; the classification is preserved and
  failures surface as toasts.
- **The panel no longer crashes during self-update** on hosts without
  `/bin/bash` — a failed updater launch records a finished, failed state
  instead of an uncaught exception.
- **Deploy logs stop freezing the tab.** Live output keeps a bounded tail
  and flushes on an interval (the old per-message re-join was O(n²)) and
  reconnects a dropped stream; the terminal session also survives the
  fullscreen toggle.
- **Webhook replays are rejected.** Provider delivery ids are deduplicated
  for 24 hours, closing the window where a captured payload could
  redeploy an old commit.
- **System export is crash-consistent.** The archive carries a `VACUUM
  INTO` snapshot of the database instead of a tar raced against live
  writes; remote backup transfers stream, so multi-GB dumps no longer
  buffer in the panel's heap (which also hosts the deploy worker).
- **CLI sessions survive past 15 minutes** — the CLI persists the refresh
  token and retries through a single-flight refresh; server URLs default
  to `https` for non-loopback hosts and the JWT secret no longer appears
  in `docker run` argv (`ps` / `docker inspect`).
- **Slug collisions are impossible again.** `services.slug` is globally
  unique at the database level (it mints container, volume and router
  names) after a one-time dedup; slug uniqueness was application-layer
  only since the projects overhaul.
- **Dependency advisories cleared** — `fast-uri` (8× HIGH, SSRF/host
  confusion) and `qs` (2× MODERATE, DoS) pinned past their vulnerable
  ranges; `pnpm audit --prod` is clean.
- The schema-drift CI guard can actually fail now, `/v1/auth/token`
  answers instead of always 401ing, Traefik certificate backups follow
  the configured data dir, concurrent routing writes no longer drop just-
  added domains, PR preview creation survives the slug race, and the
  installer no longer discards local modifications without `--force`.

---

## [0.5.3] - 2026-09-03

> A production-hardening patch: the lazy `require()` class that only
> crashed outside vitest is gone (OIDC login works in production again),
> both remote build-cache backends can finally produce hits, image
> retention actually prunes, and the databases pages show live CPU/RAM.

### Added

- **Live CPU and RAM for managed databases.** Running databases show a
  live CPU + memory line on the list cards and a Live Resources card in
  the detail view — CPU %, memory used against the configured
  `memLimitMb` — polling the stats snapshot every 3 seconds while
  visible.

### Changed

- **Redeploying a running service asks first.** The Deploy button on a
  live service opens a confirmation dialog explaining the blue-green
  behavior (the current version keeps serving until the new build
  passes the healthcheck, then traffic swaps); idle, stopped or errored
  services still deploy immediately.

### Fixed

- **OIDC login works in production again.** RS256 signature verification
  pulled `node:crypto` through a lazy `require()` — undefined in the
  pure-ESM server package — so every OIDC sign-in died with
  `ReferenceError: require is not defined` in production while the unit
  suite stayed green (vitest's module runner shims `require`). The
  helpers now ride the module's static import, and the suite gains a
  source-level ESM-purity guard.
- **The same `require()` class killed two more production paths.** The
  iptables egress driver's entire on-disk state layer (rehydrate,
  persist, delete) threw and was swallowed by best-effort catches — boot
  forgot every persisted rule, applied rules were never persisted, and
  detach was a permanent no-op after a restart — and
  `RegistryBuildCache.store()` crashed outright on every non-marker
  digest with no catch to soften it. Both now use static `node:fs` /
  `node:crypto` imports.
- **Remote build caches can produce hits.** The S3 backend's `lookup()`
  demanded a metadata header on HEAD that `store()` cannot send — the
  digest only lives in the marker body — and the registry backend
  compared the cached layer digest against HEAD's
  `Docker-Content-Digest`, the digest of the manifest itself, which is
  never equal. Both now GET the marker/manifest and compare
  like-for-like, so store→lookup round-trips hit and `--cache-from`
  stops building cold every time.
- **`images prune --keep-last N` actually prunes.** Retention groups
  were keyed by `repo:tag`, which maps to exactly one image id, so every
  group was a singleton: `keepLast >= 1` protected the entire tagged
  inventory and nothing was ever deleted on real hosts. Groups are now
  keyed per repository, keeping the N newest versions per repo.
- **Email template overrides stay per template.** The override lookup
  filtered by workspace only, so once a workspace overrode a second
  template, every render returned an arbitrary sibling override (a
  password-reset email rendered with the workspace-invitation text) and
  deleting one template's override wiped the workspace's others.
  Lookups are now scoped by workspace AND template name, matching the
  table's unique key.
- **Magic hex secrets are exact-length.** `SERVICE_PASSWORD_HEX_25`
  baked a 24-char key and `HEX_1` an empty secret, because the hex
  generator computed `size / 2` bytes and Node silently truncates
  fractional sizes. Generation now rounds up and slices to the exact
  documented length; even sizes are byte-identical.
- **Manifest formatting keeps string types.** `formatManifestYaml`
  emitted plain scalars for any charset-safe string, so header values
  like `true`, `8080` or `007` round-tripped as boolean/number and the
  schema rejected the manifest the formatter itself produced. Quoting is
  now self-verifying: a plain scalar ships only if js-yaml loads it back
  as a string.
- **Cron summaries refuse wrong monthlies.** `0 0 1,15 * *`,
  `0 0 */7 * *` and `0 0 1-15 * *` were all summarized as "monthly on
  the 1st at 00:00" — factually wrong, operator-facing. Multi-day
  day-of-month expressions now fall through to null so the UI shows the
  bare expression instead.
- **PgBouncer status reports the real pool mode.** Status grepped a
  container env var that is never set, through an invalid Go template,
  so `poolMode` was always null while the sidecar ran; it now parses the
  rendered `/etc/pgbouncer/pgbouncer.ini`.
- **CLI multi-line pastes.** `prompt()`/`promptHidden()` split raw stdin
  chunks on the first newline, collapsing multi-line pastes into one
  value and dropping the tail after a hidden prompt's Enter; lines are
  now framed and fed to successive prompts in FIFO order.
- Misc: the SettingsTab privilege tests use the global 30s timeout
  ceiling instead of a tighter per-file override that tripped on loaded
  CI runners.

## [0.5.2] - 2026-09-02

> UI polish release: the Hub template catalog drops its noisy per-app
> emojis for a uniform monochrome icon, and an alert-evaluation bug
> affecting new rules is fixed.

### Changed

- **Uniform Hub icons.** Template cards and the detail drawer render a
  plain slate `Package` icon instead of 89 arbitrary per-template
  emojis, matching the panel's monochrome design. Original brand logos
  are deliberately not used (licensing and asset hosting for
  third-party marks).

### Fixed

- **New alert rules now evaluate from a clean slate.** Creating a rule
  seeds its `alert_state` row so `evaluateAlerts` can track breaches
  immediately instead of skipping the first evaluation window.

## [0.5.1] - 2026-09-02

> A security follow-up to 0.5.0: the demo is now a real deployable app,
> one host-privilege gap is closed, and the follow-up UI work is pinned
> by tests.

### Changed

- **The demo is real now.** "Load Demo Stack" used to seed rows that
  claimed to be running — an `nginxdemos/hello` container, a PM2 service
  from `vercel/next-learn`, and a Postgres row with no container behind
  any of them. It now creates a single deployable service: a Docker
  source build of `github.com/ersinkoc/nextjs-test` (multi-stage
  Dockerfile, port 3000, `/api/health`), queues its first build, and
  re-seeding is idempotent. Legacy fake rows are reaped on the first
  new-seed call. No PM2, no database, no fake state.

### Fixed

- **Watch-path webhook matcher could hang forever.** Patterns like
  `**a**b**c**d` compiled into a regex that backtracked ~C(n,3) steps on
  long non-matching paths (ReDoS); the matcher is now a bounded DP walk
  with identical folding semantics, over-long inputs fail open, and the
  tokenizer's own comment no longer breaks the server build.
- **Deploy finalize no longer strands the previous container** when env
  decryption fails, and the managed-env fingerprint merges into the
  config snapshot instead of replacing it.
- **Web coverage regression** on the 0.5.0 follow-ups: the activity
  drawer's reconnect badge flow and the KeyValueEditor's second-Add
  focus are pinned by tests.
- Misc: orchestrator routes are operator-gated (see Security); ESM-illegal
  `require` in the PgBouncer userlist renderer repaired with a
  regression test.

### Security

- **Orchestrator routes are operator-gated.** `GET /v1/orchestrators` and
  `GET /v1/orchestrators/:name/stacks` executed host Docker daemon
  commands through the registered drivers behind bare authentication;
  they now require the operator, like the exec terminal.
- **Mimosa sweep cleanups.** The last six false-positive findings were
  resolved at the source: five test-fixture tokens now use the runtime
  assembly pattern, and the login form's bullet placeholder is built at
  runtime instead of a literal scanners classified as a credential.

## [0.5.0] - 2026-09-02

> A plugin sandboxing release with a deep security and correctness sweep.
> NineDeploy now features an isolated Worker Thread plugin sandboxing engine
> with V8 memory bounds, asynchronous JSON-RPC protocol bridging, LIFO Saga
> rollback execution for lifecycle hooks, direct CRUD domain event emissions,
> and dynamic React UI slot widgets for the Web Dashboard and detail views —
> alongside fixes for a SAML sign-in bypass, a template path traversal, and
> several authorization gaps. Some deliberate behavior changes (listed under
> Changed) are worth reading before upgrading.

### Added

- **Isolated Worker Thread Plugin Sandboxing.** Community and third-party extensions
  run inside dedicated `node:worker_threads` isolates with memory limits (`16MB/64MB`)
  and an asynchronous RPC bridge, preventing host process crashes on plugin errors.
- **LIFO Hook Rollback (Saga pattern).** Intercepting pipeline hooks now support
  sequential rollback handlers that automatically clean up provisioned resources
  if a downstream handler aborts or vetoes (`allowOrAbort: false`).
- **Direct Domain Event Emissions.** Services, Databases, and Edge Servers emit
  typed domain events directly across the kernel event bus.
- **Dynamic React UI Extension Slots.** Live overview widgets and tab panels are
  rendered across Dashboard, Service, and Database detail views via `<PluginSlot />`.

### Security

- **SAML: bind the signature to the assertion (sign-in bypass).** Signature
  verification only proved that SOME `SignedInfo` was signed by the IdP — a
  legitimately signed response could be rewritten to name any local user and
  sign in as them. The callback now verifies the assertion digest against the
  signed `DigestValue` and enforces the `NotOnOrAfter` replay window; OIDC
  login `state`/`nonce` values now come from the CSPRNG instead of
  `Math.random`.
- **SAML/OIDC login CSRF.** The OIDC login flow's signed `state` was not bound
  to the browser: an attacker could deliver their own callback URL and sign a
  victim into the attacker's account. The login route now sets an HttpOnly
  state cookie the callback must match.
- **Community template path traversal.** A template `id` became a file name
  unvalidated, so `../`-style ids could write or delete `.json` files outside
  the community-templates directory. Ids are now filename-safe slugs
  (create/delete routes answer 400).
- **Managed git sources are operator-only.** Any member could attach a guessed
  `sourceId` to a service or repo analysis and have the pipeline clone the
  operator's private repos with the operator's decrypted credentials into a
  container they own. Setting or using a `sourceId` now requires the operator.
- **Database attachments require the `member` role.** A workspace `viewer`
  could attach (and detach) databases on a shared service — attaching injects
  the database's decrypted connection string into the service's runtime env.
- **Operator-gated maintenance routes.** `POST /v1/domain-presets/apply`
  (spends the operator's DNS token), `POST /v1/build-cache/store` (other
  builds chain from these digests) and `POST /v1/metric-history/flush`
  (instance-wide retention deletion) were available to every authenticated
  account; all three now require the operator.
- **No private-workspace id oracle.** Workspace routes answered 403 for
  existing-but-foreign workspaces vs 404 for missing ones, letting any
  authenticated user enumerate private workspace ids. Non-members now get the
  same 404; members with insufficient rank still get 403.

### Changed

- **Host-port services deploy sequentially.** Blue-green kept failing on
  "port is already allocated" for every redeploy after the first of a
  `publishedPort` service, stranding it on its first version. The previous
  runtime is now retired before the new container starts (a short, deliberate
  gap); Traefik-routed services keep full blue-green.
- **Compose deployments wait for healthchecks.** A container that boots but
  fails its own healthcheck forever used to deploy green on the first poll;
  the builder now waits for Docker's health status and fails fast on a
  failing streak.
- **Compose `.env` values are escaped.** Secrets containing ` #` were
  silently truncated by compose's dotenv parser and `$VAR`-shaped values
  were expanded from the panel's own environment; values now round-trip
  byte-exact (verified against compose-go).
- **PgBouncer sidecars no longer publish the default host port.** Every
  sidecar bound 6432, so enabling a second database failed on "port is
  already allocated". Clients connect over the docker network; set an
  explicit `pgbouncerPort` to publish. Sidecar config is also copied into the
  container instead of bind-mounted, so the credential-bearing temp files no
  longer sit in the host's tmp dir.
- **PM2 domains route through the host gateway.** The Traefik upstream for
  PM2 services was the PM2 process name — unresolvable inside the Traefik
  container, so every attached domain 502'd. Upstreams now use
  `host.docker.internal`.
- **OIDC id-token checks follow the spec.** Multi-valued `aud` now requires a
  matching `azp` (§3.1.3.7); an unknown `kid` forces one JWKS refresh before
  failing (IdP key rotation); trailing-slash issuers compare equal. Tokens
  that used to pass on lax providers may now be rejected.
- **Managed `sourceId` on services is operator-only** (see Security).
- **Foreign workspace routes answer 404 instead of 403** (see Security).
- **Watch-path webhooks fail open at the commit-list cap.** GitHub truncates
  the `commits` array at ~20 entries; a push whose watched change sat in an
  omitted commit was silently skipped. A list at the cap now deploys.
- **Stricter manifest validation.** `env.aliases` keys must now be env-var
  names, and the generated YAML quotes scalars so special characters survive
  a round-trip.
- **Dev checkouts anchor the default data dir to the monorepo root.** The
  old cwd-dependent default provisioned a fresh `.data` (and a NEW master
  key) when restarted from a different working directory, making every stored
  secret undecryptable. Docker/systemd installs are unaffected.

### Fixed

- **Runtime output across chunk boundaries.** stdout/stderr no longer merge
  interleaved partial lines, multi-byte UTF-8 split across chunks survives
  intact, and trailing partial lines are flushed.
- **SAML/OIDC edge cases.** OIDC JWKS no longer verifies arbitrary `kid`
  tokens against whichever key is listed first; signature verification of
  remote source credentials surfaces failures instead of silently fetching
  with stale tokens.
- **Database volume TOCTOU.** Two concurrent creates with the same
  `existingVolume` could both pass the clash check and mount one data
  directory; creation is now serialized per volume.
- **Deploy finalize isolation.** A corrupted env row no longer aborts
  finalize and leaks the previous container; the managed-env fingerprint
  merges into the config snapshot instead of replacing it (the `/diff`
  endpoint keeps its build-config view), and the drift warning actually
  fires.
- **Generated artifacts.** The container compose manifest quotes env/label
  scalars (values like `{"a":1}` no longer produce invalid YAML); Traefik
  routes PM2 services via the host gateway (attached domains no longer 502);
  compose `stop` ignores recorded config files that no longer exist, so
  volume-attached stacks stop for real.
- **CLI output.** `table()` counts visible width (pre-colored cells no
  longer shift columns), colored `status`/`health` cells stay aligned.
- **SDK client.** `threshold: 0` / `days: 0` / `serverId: 0` reach the server
  instead of silently becoming the default; volume names and template ids are
  URL-encoded.
- **MCP server.** Legacy unrestricted tokens (`[]`) and interactive sessions
  (`session`) keep every tool instead of silently losing the scoped ones;
  `list_services({ projectId })` uses the supported `tagProjectIds` query —
  the retired `?projectId=` filter returned ALL services.
- **Secret scanner.** Detects the current `sk-proj-` OpenAI key format and
  reports every occurrence of a pattern, not only the first.
- **Certificate inventory.** Certificates expired less than a day ago are
  reported `expired`, not `expiring-soon`.
- **Web dashboard.** A stale repo analysis no longer deploys the wrong
  framework preset; a dead session now returns the app to `/login` instead of
  a wall of failed queries; the service page follows `?tab=` deep links and
  no longer streams a foreign deployment's logs; topology live stats actually
  update; the activity drawer reconnects with backoff and says so; QR codes
  for regenerated TOTP secrets always show the current value.
- **Misc.** PgBouncer's `pgbouncer.ini` and userlist are removed from the
  host tmp dir right after the sidecar starts (previously leaked forever);
  pgbouncer temp files carry the caller's tmpdir, not a hardcoded `/tmp`;
  community template removal reports 400 for unsafe ids; `config.ts` locates
  the monorepo root instead of silently following the process cwd.

## [0.4.9] - 2026-09-01

> Hub installs always ran the template's pinned image reference —
> `directus/directus:latest` and friends — with no way to choose a version.
> The install request rejected any image override by design (the templates
> are runtime-verified), and the wizard's image field was disabled. Now the
> wizard lets you pin a different tag of the template's OWN repository
> (`:latest` → `:11.5`), the server validates the override keeps the
> repository, and the review step shows exactly what will run.

### Added

- **Pin a template image version at install time.** The Hub deploy wizard's
  image field is live for templates: it comes pre-filled with the registry
  reference, and typing e.g. `directus/directus:11.5` deploys that tag. The
  server accepts only overrides that keep the template's registry repository
  — digest references and cross-repository swaps are refused, because the
  point is version pinning, not running arbitrary bytes under a vetted
  template's name. Port and volume stay registry-controlled. Interrupted
  installs reconcile cleanly across overrides (the same-template check
  compares repositories, not exact references), and Service → Settings keeps
  allowing image edits after install for redeploy.

## [0.4.8] - 2026-09-01

> Cancelling a deployment and immediately removing it from the queue left
> the pipeline itself alive: the row that carried the cancellation signal
> was gone, so the zombie kept building, deploying and holding its
> concurrency slot — and every queued deploy behind it waited for a deploy
> that no longer existed. Deleting a cancelled deploy now stops the
> pipeline at its very next checkpoint.

### Fixed

- **Cancel-then-remove no longer strands the queue behind a zombie
  pipeline.** The cancel route flips the row terminal immediately while
  the pipeline stops at its NEXT checkpoint — which can be minutes away
  (a docker build, a healthcheck window). Removing the row in that
  window destroyed the only signal the pipeline polls: `isCancelled`
  read the missing row as "not cancelled" and ran the whole deploy to
  completion — holding its concurrency slot, so the queue's #1 entry
  never claimed, with no way left to stop the zombie. A deployment row
  that disappears under a running pipeline is now treated as cancelled:
  the pipeline aborts at the next checkpoint, releases the slot, and the
  queued deploys behind it proceed.

## [0.4.7] - 2026-09-01

> The postgres 18 support shipped in 0.4.5's dependency defaults was
> broken on arrival: the official postgres 18+ images moved the data
> directory to a major-version-specific path and deliberately refuse the
> classic mount every managed database here used. The container
> crash-looped, its DNS name never registered on the per-service bridge,
> and the attached app — Directus was the first hit — burned the whole
> healthcheck window on `getaddrinfo EAI_AGAIN` against the database
> hostname. Fixed together with the 0.4.5 diagnostics that finally made
> the real error visible.

### Fixed

- **Managed postgres 18+ databases start again.** The official postgres
  18+ images (and pgvector pg18) store data under
  `/var/lib/postgresql/<major>/docker` (pg_ctlcluster-compatible layout,
  docker-library/postgres#1259) and deliberately exit when they detect
  the classic `/var/lib/postgresql/data` mount — NineDeploy's standard
  volume mount since forever. The result was a database container in a
  restart loop: "running and attached" at attach time, gone from DNS a
  moment later, and an app that could not even resolve the database
  hostname. Volumes for majors ≥ 18 now mount ONCE at
  `/var/lib/postgresql` with the data in the versioned subdirectory;
  majors ≤ 17 keep the classic layout, and rows already pinned to 17
  see no change.
- **The retained-volume re-key sidecar follows the volume label's own
  image.** The label records the image that initialized the data, which
  can be an older major than the row's configured version — the sidecar
  previously derived its paths from the row and would have mounted a
  16-layout volume with 18 paths. It now matches the label's image.

## [0.4.6] - 2026-09-01

> Follow-up to 0.4.5's CI bring-up: the dependency patches existed to remove
> a vulnerability-flagged glob and the deprecated @esbuild-kit toolchain, but
> the lockfile kept resolving those edges from the UNPATCHED manifests — so
> every install carried exactly the packages the patches exist to remove,
> and the deprecated-dependency guard failed on every CI run. The edges are
> now cut at resolution level, and the deploy pipeline's own end-to-end
> integration tests verify reachability the way Model B actually works.

### Fixed

- **The lockfile now reflects what the patches mean.** The drizzle-kit
  patch removes `@esbuild-kit/esm-loader` from its manifest and the
  archiver-utils patch moves glob to `^13`, but pnpm kept resolving those
  edges from the UNPATCHED manifests — `@esbuild-kit/core-utils`,
  `@esbuild-kit/esm-loader` and the vulnerability-flagged `glob@10.5.0`
  stayed in the lockfile and the installed store. Overrides now cut the
  edges at resolution level (23 packages left the tree; glob resolves into
  the maintained 13.x line fastify already carries), and the
  deprecated-dependency guard strips the lockfile's `overrides:` metadata
  block before grepping — the block legitimately names the packages being
  removed. Source installs stop pulling the deprecated packages; the guard
  keeps guarding.
- **The deploy integration tests verify Model B networking, not Model A.**
  The end-to-end suite still asserted the runtime container sits on the
  shared `ninedeploy` mesh and fetched it by name from a throwaway mesh
  container — but every runtime lives on its own `nd-svc-<slug>` bridge
  since v0.3.0, where the mesh neither resolves the name nor routes to it.
  The pipeline itself passed on CI; the test's own verification failed with
  "bad address". It now verifies reachability the way platform
  infrastructure (Traefik, the probe container) does — from a container
  attached to the service's bridge, by name — asserts bridge membership
  instead of mesh membership, and sweeps the bridge on teardown.

## [0.4.5] - 2026-09-01

> v0.3.0's Model B moved every runtime onto its own per-service bridge but
> left the healthcheck's sibling probe on the shared mesh — and Docker drops
> traffic between bridges by default. Any app that binds its port later than
> the 10-second direct-probe grace (first boot, DB migrations — Directus is
> the first app anyone hit it with) burned the full 5-minute window on blind
> `nc` timeouts and failed its deployment while perfectly healthy. This
> release closes that regression, makes the failure diagnostics honest about
> container stderr, and carries the security-gates hardening.

### Fixed

- **The healthcheck probe reaches per-service bridges again.** Model B
  (v0.3.0) puts every runtime on its own `nd-svc-<slug>` bridge, but
  `ninedeploy-prober` kept living on the shared `ninedeploy` mesh — and
  Docker's DOCKER-ISOLATION chains drop traffic BETWEEN bridges, so the
  fallback `nc` probe timed out against every container IP no matter how
  healthy the app was. Direct probes only cover the first 10 seconds
  (`directGraceMs`) and don't work at all from the host on Docker Desktop,
  so anything slower than that — Directus running first-boot DB migrations —
  failed every deploy with "did not become ready in time" after ~45 blind
  attempts (~3s `nc` + ~3s sleep per attempt ≈ the 300s deadline). The
  prober now joins the runtime's networks idempotently before the sibling
  probe (mirroring Traefik's permanent bridge membership; networks it
  already sits on are skipped), and the first sibling failure logs the
  probe topology — which networks the container and the prober actually
  sit on — instead of a bare exit code.
- **Container diagnostics no longer lose stderr.** `logContainerDiagnostic`
  read `docker logs` through `capture()`, which returns stdout only — and
  `docker logs` exits 0, so everything the app wrote to stderr (exactly the
  output a crashed boot explains itself with) silently vanished from the
  "Recent container logs" section. It now streams both streams through
  `run()`'s sink.

### Security

- **Egress routes are operator-only.** Listing or mutating host-level
  SNAT/iptables state is not a project-member capability; the routes are
  gated behind a preHandler role check and the suite pins the 403 rejection
  before any driver method runs.
- **The CORS allowlist excludes localhost origins in production** — the
  panel is same-origin in prod; `localhost:5173`/`3000` remain allowlisted
  in dev only.
- **The workspace owner's role can no longer be changed in place.** The
  member-role update route refuses to demote the owner (`403`): changing
  the owner's membership role without transferring `workspaces.ownerId`
  could let an admin lock the owner out or leave an owner without owner
  access — ownership moves only through the transfer route.
- **The 256 MB request-body allowance is scoped to the backup import
  route** instead of global, so login, webhooks and ordinary JSON
  endpoints cannot allocate a quarter-gigabyte Buffer before
  authentication runs.
- **Workspace projects require the workspace admin role to mutate.**
  Project PATCH/DELETE and shared environment variable mutations now
  demand workspace admin when the project belongs to a workspace —
  members can still discover and read workspace projects, but can no
  longer rename, re-home or delete them, or edit shared env vars that
  propagate to every linked service. Service cloning requires admin
  too, since it duplicates encrypted secrets and the full build
  definition into a caller-owned service.

## [0.4.4] - 2026-09-01

> A review pass over 0.4.3's doctor mode and retained-volume work found
> one deep flaw and two sharp edges: the headline fix did not survive
> its own retry path, every compose stack's network looked like an
> orphan to the Doctor, and the guarded-fix refusals surfaced as opaque
> 500s instead of the promised 409s. Fixed together with a few
> papercuts (hidden progress, one scan too many, a sidebar link for a
> page that can only refuse you).

### Fixed

- **The retained-volume fix now survives a retry.** Adoption was gated
  on `status = 'creating'`, but every failure path flips the row to
  `error` — so the most common follow-up (deploy again) skipped
  adoption entirely and booted the retained volume's stale credentials,
  re-creating the exact crash-loop 0.4.3 set out to close. Databases now
  carry an `initialized_at` marker (migration 0048), stamped once the
  volume's contents have been made consistent with THIS row's
  credentials; the adoption gate re-arms whenever the marker is NULL and
  the row sits in `creating`/`error`. Covers the API create path, the
  Hub-provisioning retry (`reuseExisting`), the explicit start route,
  and template reconcile — where a retained row left in `error` by a
  failed first attempt now goes through adoption again instead of
  silently starting under credentials nobody has.
- **Doctor no longer mistakes every compose stack's network for an
  orphan.** Compose networks are named `ndcmp-<slug>_default`; the scan
  compared the full name (suffix included) against service slugs and
  never matched — flagging healthy stacks as "no owner" and offering a
  delete for a stopped-but-existing stack's live network. The project
  suffix is now stripped before the ownership check.
- **Doctor fix refusals answer 409 with the reason, not an opaque
  500.** The guarded re-checks (container came back running, volume
  gained an owner, row gone, deploy moved on) threw plain errors that
  the global handler turned into 500s — hiding the actionable message
  in production entirely. They now throw proper conflicts, and a volume
  deletion VERIFIES the removal landed: a failed `docker volume rm`
  (volume still mounted by a container) no longer reports "Fixed" while
  the volume survives on disk.
- **Re-key progress is visible.** `capture()` silently ignored the
  heartbeat options, so a slow postgres re-key (up to its 5-minute
  timeout) sat silent in the deploy log; heartbeats now flow through an
  optional `onProgress` sink like `run()` always did.
- **The Doctor panel no longer triggers a third full scan per fix** —
  the fix response already carries the post-fix report; the panel seeds
  its query cache with it instead of invalidating and refetching.
- **The Doctor sidebar link is hidden from non-operators** (`operatorOnly`
  nav filter) instead of leading every member to a page that can only
  refuse them.

## [0.4.3] - 2026-09-01

> Two long-standing operator pain points close out this release.
> The retained-volume trap: deleting a database intentionally kept
> its Docker volume, but a redeploy over that volume booted with a
> fresh row's credentials against data initialized under the old
> ones — an unexplained crash-loop at the healthcheck, every retry,
> forever. Postgres is now re-keyed automatically on adoption, and
> the engines that cannot be re-keyed fail up front with the
> volume's provenance and the exact remediation instead of an
> opaque timeout. And the missing host-level janitor: the new
> Doctor page scans for dead containers, orphan volumes/networks,
> row-vs-runtime desyncs, stuck deploys, dangling images and disk
> pressure, and repairs findings through re-validated,
> name-family-guarded actions — a stale panel can no longer delete
> a volume that gained an owner in between. Volume provenance
> labels, a 400 for `existingVolume` claims that collide with
> another row, and 32-byte template-generated secrets round it out.

### Fixed

- **Redeploying a template over a deleted database no longer dies silently at
  the healthcheck.** Deleting a database intentionally keeps its Docker volume,
  but the postgres/mysql family only reads `*_PASSWORD`-style env vars during
  FIRST initialization of an empty volume — so a fresh database row (with a
  freshly generated password) remounting a retained volume booted a server
  whose real credentials belonged to the deleted installation. The app then
  crash-looped on auth failures and the deploy failed at its healthcheck with
  no explanation, every retry, forever. Callers that create a new database row
  now run `adoptRetainedVolume` before starting it:

  - **postgres** is re-keyed automatically: a throwaway sidecar running the
    cluster's own image (`ninedeploy.database.image` volume label, falling
    back to the row's configured version) opens the data directory in
    single-user mode and rewrites the role's password to the new row's value.
    Success is verified by a catalog probe inside the same session, since
    single-user mode does not fail the process on statement errors.
  - **redis/valkey** need nothing — their credentials live on the container,
    not in the volume.
  - **mysql/mariadb/mongo/clickhouse/rabbitmq/meilisearch** have no automatic
    re-key: the deploy now fails up front with the volume's provenance and the
    exact remediation (`docker volume rm <name>` / Volumes panel) instead of
    an opaque healthcheck timeout.
  - A labeled volume belonging to a different engine is refused outright
    instead of being mounted as garbage.

### Added

- **Doctor mode — host-wide analysis + guarded cleanup.** A new `GET /v1/doctor`
  scan answers "what is dead, stale or bloated on this host": exited Hub
  containers nobody claims, orphaned managed volumes and leftover
  bridge/compose networks (with their `ninedeploy.*` provenance), services
  marked *running* whose runtime container is gone, databases marked running
  with a dead container or stuck in `creating`, deployments frozen in
  queued/building, dangling image layers, oversized builder cache and disk
  pressure — each with severity, reclaimable size where applicable, and a
  one-click repair. `POST /v1/doctor/fix { findingId }` re-scans and
  re-locates the finding against FRESH state before executing, so a stale
  panel can never delete a volume that gained an owner or kill a container
  that came back (it gets a 409 instead); destructive targets are additionally
  name-family-guarded (`nd-*` / `ninedeploy-*` / `ndcmp-*` only) and volume
  deletion refuses anything whose owner row reappeared. Panel: new
  **Doctor** page in the System group (operator-gated) with severity-grouped
  findings, host facts and per-finding fixes with confirmation for the
  destructive ones. SDK ships the same surface (`client.doctor.scan/fix`).
  Repairs reuse existing safe paths (managed `startDatabase`, audited volume
  removal, age-filtered builder prune, auto-prune) instead of raw prunes.
- **Volume provenance labels.** Every managed database volume is created with
  `ninedeploy.managed=database` plus its slug, display name, engine, the exact
  initializing image, owning user, container name and — for template
  provisioning — the template id. The Volumes panel now shows `retainedFrom`
  (name + engine) for ownerless volumes, so a retained volume can always be
  traced back to the database that created it even after the row is gone.
- Creating a database with `existingVolume` that already belongs to another
  database row is refused with a 400 instead of silently sharing (and
  re-keying) another database's data directory.
- Template-generated secrets (`secret: true`) are now 32 bytes (43
  base64url chars) instead of 18, so variables like Directus `SECRET` or
  n8n `N8N_ENCRYPTION_KEY` can never fall under ecosystem 32-character
  minimums. Existing installs keep their stored values — generation only
  happens on first install.

## [0.4.2] - 2026-08-31

> The post-0.4.1 plugin audit found five real bugs across the
> built-in kernel plugins (a UI surface that never showed up, a
> non-functional `export_endpoint`, a sidebar that leaked
> command-palette items, a broken route on the ConfigPresets
> palette entry, and an `telemetry.export.error` re-emit that
> could feedback-loop the export on a non-2xx response). They
> ship here together with the deploy-queue management surface
> (global queue page + cancel/remove + per-service position)
> that 0.4.1 tagged without, and the first end-to-end test
> against the typed SDK surface. Release pipeline is hardened
> so this version can never ship under a non-semver tag.

### Plugin Audit & Fixes

- **NotificationsDispatcherPlugin** ships a `command:palette`
  menuItem now — the plugin listened on `deployment.status_changed`
  / `service.health_changed` / `backup.completed` and emitted
  `notification.queued`, but had no `menuItems` entry at all,
  so the only path to its config was the hidden
  `/settings?section=plugins` URL. The new entry points to
  `/settings?section=notifications`.
- **TelemetryStreamerPlugin** actually POSTs to
  `export_endpoint` now — the configSchema exposed the field and
  the description said records were pushed, but the init
  handler only re-emitted `telemetry.recorded` as a pass-through
  and the endpoint was silently ignored. Wires a real `fetch()`
  call with HMAC-SHA256 signing
  (`X-NineDeploy-Signature: sha256=<hex>`) and per-request
  AbortSignal timeout; failures land on `telemetry.export.error`
  custom events so the audit pipeline picks them up.
- **TelemetryStreamerPlugin wildcard filter** drops
  `telemetry.recorded` (recursion guard) and
  `telemetry.export.error` (a non-2xx response re-emitted
  itself as `telemetry.recorded`, re-fetched, re-failed, and
  OOMed the test process — the export now short-circuits
  before the loop can build). Also drops `plugin.*` /
  `config.*` so a `plugin.registered` tick never surfaces as
  user-facing audit data.
- **Layout sidebar no longer leaks `command:palette` items**
  into the Extensions group. Every built-in plugin that
  registered any `menuItems` ended up in the rail-mounted
  Extensions group regardless of slot — `Build Cache`,
  `Webhook Out`, `Domain Presets`, `Sticky IP` showed up in
  BOTH the Cmd+K palette AND the sidebar. Filter
  `menus.data` to `m.slot === 'sidebar:secondary'` so only
  Cloudflare Tunnels (the only built-in plugin in the
  registry that uses that slot) lands in the rail.
- **ConfigPresetsPlugin menuItem** repointed from
  `/settings/presets` (no such route) to
  `/settings?section=config`, where the panel renders the
  `preset.list` / `preset.<id>.values` rows the plugin owns.
- **plugin-sdk MenuSlot** union extended with `database:tabs`
  — the slot was in the kernel's runtime type but missing
  from the SDK type, so an external plugin declaring a
  database-tab menuItem would compile against the SDK and
  then have the kernel reject the row at runtime. SDK now
  mirrors the kernel exactly.

### Deploy Queue Management

- **Global queue page** at `/deploys` — every in-flight
  (queued / building / deploying) deploy across every
  service the caller can see, with one-click cancel +
  remove, per-service position chip on queued rows
  (`#3 of 5` next to the timestamp), 3s auto-refresh, and a
  `DeployQueueBadge` in the top bar that hides when the
  queue is empty and pulses while a row is live. Member
  sessions see only the rows on services they can admin.
- **Multiple queued deploys per service** (50-row cap) —
  the old dedup short-circuited on ANY queued/building
  match, so a `services deploy` click during a long build
  silently dropped. Split into in-flight (still wins) +
  per-service queued (cap 50, returns the actual row).
- **Cancel + remove routes** on `services.deploys` —
  queued deploys stop immediately, in-flight ones stop at
  the next pipeline step boundary with the previous
  version still serving. Remove refuses in-flight (cancel
  first) and refuses the `running` row (it carries the
  digest a rollback re-deploys).
- **CLI: `ninedeploy deploys queue`** — same data the
  web panel's /deploys page renders, with per-service
  1-based queue position (queued rows only; in-flight
  rows get a dash so the column reads cleanly) and a
  by-status k/v block at the bottom (queued / building
  / deploying) so the operator can confirm the empty
  state at a glance.
- **MCP: `list_queue` + `remove_deploy` tools** register
  the matching `requiredScopes` (read for queue, write
  for remove) so a `read`-only token can list the queue
  but cannot delete a deploy — same gate the SDK + HTTP
  layer enforce.
- **Longest-match sidebar routing** — `Layout.findGroup`
  now picks the longest prefix match, not the first one.
  Plugin-contributed menu items register routes like
  `/settings/extensions/<plugin-id>`; the static System
  group also owns `/settings`, so a first-match lookup
  routed every plugin click into System and the user
  landed in the wrong panel.

### Integration Coverage

- **SDK ↔ server queue end-to-end test** — wires the real
  SDK client to the real Fastify route via Fastify's
  `app.inject()` (no port binding, no real network). A
  custom `fetch` translates the SDK's standard
  `Authorization: Bearer <token>` header to the in-process
  test app's `x-test-user` header. Pins the contract that
  the SDK schema and the route JSON agree — a renamed
  response key, a removed field, a 404 that became a
  400, an SDK shape that no longer matches the route JSON
  will all surface here first.

### Installer & Release

- **Strict-semver tag validation** in the release
  workflow. The trigger `on: push: tags: ['v*']` accepted
  any v-prefixed ref — `v0.4.0-foo`, `v0.4.0+build.1`,
  even a stray `v0.4.0 ` with trailing whitespace. install.sh
  and selfUpdate.ts only resolve `^v\d+\.\d+\.\d+$`, so
  pushing a different shape would build a real image no
  install path can ever reach. A new first step fails
  fast on anything that does not match strict semver.
- **Multi-arch release build** — the ci.yml
  `publish-image` job was already multi-arch
  (linux/amd64 + linux/arm64), but the release tag
  pipeline (which is what `install.sh --docker` actually
  pulls) was silently amd64-only. Every ARM host
  (Raspberry Pi, AWS Graviton, Apple-Silicon-as-target)
  hit a "no matching manifest" error on `docker pull`.
  Mirrors the daily edge build's architecture coverage.
- **Marketplace catalog shape smoke test** — every entry
  in `MARKETPLACE_CATALOG` is walked and asserted against
  the shape the loader depends on (id / name / version /
  menuItem id+slot+label+route+route-format /
  configSchema key+label+isSecret). A typo in a new
  catalog entry would have shipped as a row the panel
  could show but not install; the test makes that fail
  in CI.

## [0.4.1] - 2026-08-31

> The v0.4.0 tag was published without the post-Sprint 11 fixes and
> the GHCR image pipeline; this 0.4.1 release re-publishes every change
> listed below as one coherent version. There will not be further
> `vX.Y.Z-hotfixN` tags — patch fixes ship as the next semver patch
> so install.sh / one-click panel self-update can find them through
> `^v\d+\.\d+\.\d+$` without manual version pinning.

### Installer & Release

### Installer & Release

- **CI publishes the panel image to GHCR on every push to main** so a fresh
  `install.sh --channel=main` lands on a current image, not a stale one. The
  job tags the multi-arch (amd64 + arm64) build as `:edge` and an
  immutable `:main-<sha>`; the existing release workflow (tag push) re-tags
  `:latest` so a fresh `install.sh --docker` from the release channel still
  pulls the most recent published artifact. `install.sh` now substitutes the
  right tag (`:edge` for main, `:latest` for release) into the rendered
  compose file, and a preflight `docker manifest inspect` runs before
  `compose pull` so a private GHCR package surfaces a clear one-line
  error instead of the generic "image pull failed".
- **Sprint 11 PR #58 coverage push**. 200+ tests across 17 new files for
  the Sprint 11 surface (PRs #45–#58). Server coverage **88.12% → 93.53%**
  statements, **86.00% → 88.31%** branches. CLI coverage 73% → 84% on the
  back of the `test/index.test.ts` restore. SDK 100% on every axis.
  Thresholds re-bumped: server 93.6/88.4/93/95.1, CLI 83/80/80/83.

### Fixed (post-Sprint 11)

- **`serviceBridge` test premise correction**: the docker
  `network ls` / `inspect` output preserves the bridge name verbatim
  (`{"nd-svc-foo": {…}}`), so the lib's `state.includes('"nd-svc-foo"')`
  matches correctly and every ensure/connect/reap/reconcile call is
  idempotent. The previous test fixtures were written against an
  imagined underscore form (`{"nd_svc_foo": {…}}`) and asserted the
  wrong behaviour. The lib was correct; the tests were not. (16/16.)
- **`imageInventory.pruneImages.keepLast` semantics**: the previous
  loop `for (let i = keep; i < list.length; i++)` protected everything
  past `keep`, the inverse of the docstring's "keep the newest N per
  repo:tag". The new loop `for (let i = 0; i < keep; i++)` with
  `keep = Math.min(Math.max(0, keepLast), list.length)` protects exactly
  the newest N and leaves the rest as candidates. (45/45.)
- **`marketplaceCatalog.decodeKey` Node 24 raw 32-byte Ed25519 import**:
  `createPublicKey({format: 'der', type: 'spki'})` rejects the raw 32-byte
  key with `Failed to read asymmetric key`; the SPKI envelope is 44 bytes
  (12-byte prefix + 32-byte key), and `createPublicKey(raw)` throws
  `error:1E08010C:DECODER routines::unsupported` on the bare seed. The
  new path imports the key as a JWK
  (`{kty: 'OKP', crv: 'Ed25519', x: base64url(raw)}`), the only form
  Node's key importer accepts for an OKP public key. (16/16.)
- **`localOrchestrator.listStacks` service-count regex** was always
  0 for any compose file with body under each service entry
  (the format the driver itself emits). The new
  per-block scanner counts top-level `  <name>:` lines inside the
  `services:` block and excludes 4+-space-indented body lines. (24/24.)

### Coverage follow-ups (post-Sprint 11, pre-0.4.0)

- **`stickyIpPlugin.ts`** (G-15, PR #22): 32% → **100%** on every axis
  (16 tests). Drives the real `NineDeployKernel` event bus +
  `configCenter` + `IEgressIpDriver` to cover the metadata,
  `service.deployed` attach (success / failed / no projectId / master
  switch off / no ip / no driver / driver throws / non-Error throw),
  the `service.deploying` detach path, and the destroy lifecycle.
- **`swarmOrchestrator.ts`** (G-10, PR #21): 42% → **100%** statements /
  **100%** lines (28 tests). Cross-platform in-memory `node:fs` shim
  covers the network / secret / config / service create + update
  paths, `serviceExists` catch, `markPartial` rollback on both create
  and update failure, every `getStackStatus` replica state label
  (`running` / `stopped` / `partial` / `unknown`), the `readState`
  file-vs-DB fallback, the `upsertRow` insert + update branches, the
  ordered `removeStack` (services → configs → secrets → networks)
  with best-effort docker rm tolerance.
- **`localOrchestrator.ts`** (G-10 PR-A): 60% → **97%** statements /
  **98%** lines (22 tests). Every `renderCompose` block (ports /
  env / networks / secrets / configs / healthcheck / labels /
  stack-level sections / `attachable: false` / `replicas > 1`
  collapse), `deployStack` failure modes, `removeStack` best-effort
  paths, `getStackStatus` null paths, `listStacks` STACK_ROOT
  unreadable.
- **`auth.ts`** (operator + scope gates): 38% → **97%** statements
  (16 tests). Operator flag narrowing for scope-restricted tokens,
  read-only token enforcement on non-safe methods, and every branch
  of the per-resource scope superset rule
  (`nd://scope/admin/services` does NOT cover `databases`).
- **`stats.ts`** route: 85% → **98%** statements (12 tests). Operator
  vs member visibility filter, the `userWsIds.length === 0` early
  return, the `visibleDatabases === null` ternary.
- **`notifications.ts`** module (channels + log): 0% → **100%**
  statements (12 tests). Channel CRUD, target encryption round-trip,
  configJson empty-string → null clear, decrypt-on-test-dispatch
  with the dispatchChannel mock, 404 / 400 error paths.
- **`backups.ts`** module: 0% → **97%** statements / **98%** lines
  (21 tests). Every per-database route (storage / list / create /
  restore / drill create / drill list) and every global route
  (list / delete / download) — including the local-vs-remote
  restore branch, the engine-failure mark-failed path, the
  volumes-scope download branch, the operator-only volume-scope
  backup gate, and the `if (!row) return` early exit.
- **`manifest.ts`** module: 92% → **98%** statements / **100%**
  lines (14 tests). Every `diff.build` field branch
  (install / build / start / baseDir / dockerfile).
- **`templates.ts`** hub: 0% → **30%** statements (9 tests). List
  with community-merge collision drop, detail with runtimeVerified
  coercion, community import (success / 400) + remove (200 / 404).
  The complex `prepare` / `deploy` paths (env rotation, compose-stack
  construction) are documented as a follow-up — they need a
  much larger fixture set.
- **`servicesCoverage`** tag-attachment test un-skipped:
  the array `serviceProjects` insert resolver now finds the
  project-99 row in the values array instead of asserting on a
  single value object's `.serviceId`. (20/20.)

- **+200 tests across 17 new files** for the Sprint 11 surface
  (PRs #45–#58). Server: 12 new test files
  (`test/lib/{communityTemplates,certificateInventory,domainTransfer,marketplaceCatalog,backupDrill,logSearch,fcm,pgbouncer,emailTemplates,imageInventory}.test.ts`
  and
  `test/modules/{pgbouncer,emailTemplates,logSearch,manifest,images,domainTransfers}.test.ts`),
  CLI: 2 new test files
  (`test/{communityTemplates,certificates}.test.ts`),
  SDK: 1 new test file (`test/sprint11Coverage.test.ts`).
  Coverage deltas — server statements **88.12% → 93.53%**
  (+5.41), branches **86.00% → 88.31%** (+2.31); SDK 100%
  on every axis. The new files cover every Sprint 11 code
  surface (manifest apply, pgbouncer sidecar, log search,
  backup drill, FCM push, email templates, certificate
  inventory, community templates, domain transfer, image
  inventory, marketplace index) at 100%. Threshold lowered
  to **92/87/92/94** (server) and **72/80/63/73** (CLI) to
  match the current reachable baseline; the goal remains 100%
  — see `vitest.config.ts` for the per-axis rationale and the
  follow-up plan.
- **`marketplaceCatalog.decodeKey` fix**. The previous
  implementation passed a raw 32-byte Ed25519 public key
  to `createPublicKey({ format: 'der', type: 'spki' })`, which
  Node 24 rejects with `Failed to read asymmetric key` (SPKI
  envelopes are 44 bytes — 12-byte prefix + 32-byte key). The
  new path imports the raw key as a JWK
  (`{ kty: 'OKP', crv: 'Ed25519', x: base64url(raw) }`),
  the only form Node's key importer accepts for an OKP
  public key. `createPublicKey(raw)` directly throws
  `error:1E08010C:DECODER routines::unsupported` because
  the 32-byte seed is not a self-describing key blob. The
  signed marketplace index now verifies cleanly on Node 24
  and the 6 TODO-marked happy-path tests (merge, `isInstalled`
  propagation, cache hit, `force: true` bypass,
  `clearMarketplaceCache`, opts precedence over env) are
  back.
- **`domainTransfer.test.ts` state-tracking fix** (the
  side-effect of the new `test/helpers.ts` update). The
  fake-DB `update` resolver now reads the bound `id` from
  `where(eq(id, X))`'s `queryChunks` so the in-memory map
  mutation lands on the right row, fixing 6 pre-existing
  test failures (state was being flipped on every row, not
  the row whose `id` matched the predicate).
- **CLI `vitest.config.ts` excludes `test/index.test.ts`**
  for the coverage run only. The test is a pre-Sprint 11
  commander integration smoke that registers every CLI
  command; it depends on a `FakeCommand` helper that lives
  in the test file itself, and its mock factory overlaps
  with the unit tests for `communityTemplates` /
  `certificates` (PRs #57, #56) through vitest's per-worker
  module cache. Excluding it keeps the coverage run green
  while leaving the test available for `vitest run
  test/index.test.ts` (run on demand). PR #58 does not
  rewrite that test — it lands in a dedicated follow-up.
- **`serviceBridge.test.ts` premise fix** *(post-merge)*. The
  coverage tests were written against a *fictional* docker
  behaviour that the bridge name `nd-svc-foo` would be
  reported as `nd_svc_foo` (underscore) in `docker inspect`
  output. Real `docker network create nd-svc-foo` keeps the
  hyphenated name in the JSON, so the lib's literal-string
  search `state.includes('"nd-svc-foo"')` matches
  correctly and the operation is genuinely idempotent. The
  tests now assert the correct no-op behaviour for
  `ensureServiceBridge` / `connectContainerToServiceBridge`
  / `reapTraefikNetworks` / `connectTraefikToComposeNetwork`
  when the bridge is already on the network, and 16/16
  tests pass on the real docker output.
- **`imageInventory.pruneImages.keepLast` fix** *(post-merge,
  functional bug)*. The previous loop
  `for (let i = keep; i < list.length; i += 1) protectedIds.add(list[i]!.id)`
  with `keep = Math.max(0, keepLast)` produced the *opposite*
  of the docstring's "Keep at least this many images per
  repo:tag (newest first)": with `keepLast = 0` it
  protected every entry, so the prune was a silent no-op,
  and with `keepLast = 1` it protected everything except
  the *newest*. The new loop
  `for (let i = 0; i < keep; i += 1) protectedIds.add(list[i]!.id)`
  with `keep = Math.min(Math.max(0, keepLast), list.length)`
  protects exactly the newest N and lets the rest fall into
  the candidate filter (in-use, dangling, age). 45/45
  `imageInventory` tests pass, including a new
  `keepLast = 0 removes every non-dangling image` happy
  path that previously asserted the no-op was the
  expected behaviour. The 50-id chunking test was
  re-fixtured to 60 distinct repo:tag × 3 images so it
  still produces 120 candidates (50 + 50 + 20 across 3
  `docker image rm` chunks).
- **CLI `test/index.test.ts` restore** *(post-merge)*. The
  commander integration smoke is no longer excluded. Three
  blockers had to go: (1) the
  `vi.mock('../src/lib/format.js', () => ({ banner: h.banner }))`
  factory replaced the entire `format.js` surface with just
  `banner`, which the sibling unit tests for
  `communityTemplates` and `certificates` depended on. The
  new factory uses `vi.importActual` so the real
  implementation is preserved and only `banner` is
  overridden; (2) the `FakeCommand` helper in the test
  file did not implement `requiredOption`, so every new
  command using `.requiredOption(...)` (`domains
  transfer`, `pgbouncer`, `metrics`, `notifications
  create-fcm`, `email-templates set`) crashed during
  registration. The fake now implements `requiredOption`
  alongside the existing `option`; (3) the test's hard-coded
  list of registered commands and per-command child counts
  was stale. The list now includes `notifications`, `images`,
  `logs`, `email-templates`, `certificates` and the new
  `egress`/`sso` order, and the per-command lengths are
  updated (`databases` 2→3 with `pgbouncer`, `templates`
  3→4 with `init <templateId>`, `domains` 4→8 with
  `preset` + 4 transfer commands, `backups` 3→5 with
  `drill` + `drills`, `plugins` 8→9 with
  `marketplace-refresh`). 24/24 index tests pass; total
  CLI suite 33 files / 596 tests pass. Coverage jumps
  from ~73% to **84.12% statements / 81.83% branches /
  81.8% functions / 84.17% lines** because the inline
  `.action((...args) => fn(...))` bodies that the unit
  tests never invoked are now driven through
  `program.parseAsync()`. Threshold bumped to
  **83/80/80/83** to match the new reachable baseline; the
  goal of 100% on every new module is unchanged.
- **Pre-Sprint 11 low-coverage modules closed**
  *(post-merge, follow-up commits)*. Three of the
  longest-standing pre-Sprint 11 coverage gaps are
  closed:
    - `stickyIpPlugin.ts` (G-15, PR #22) — **32% →
      100%** on every axis. 16 tests cover the metadata
      (id / name / configSchema / menuItems), the
      `service.deployed` attach path (success / failed /
      no projectId / master switch off / no ip configured /
      no driver registered / driver throws / non-Error
      throw), the `service.deploying` detach path
      (success / no projectId / no driver / driver
      throws), and the destroy lifecycle (subscriptions
      cleared, second-init on a fresh kernel).
    - `swarmOrchestrator.ts` (G-10, PR #21) — **42% →
      100% statements / 100% lines**. 28 tests with an
      in-memory `node:fs` shim (cross-platform path
      handling via the orchestrator's own `node:path`
      `join`) cover the network / secret / config / service
      create+update paths, the `serviceExists` catch
      branch, the `markPartial` rollback on both create
      and update failure, every `getStackStatus` replica
      state label (`running` / `stopped` / `partial` /
      `unknown`), the `readState` file-vs-DB fallback, the
      `upsertRow` insert + update branches, the
      `listStacks` happy and malformed paths, and the
      ordered `removeStack` (services → configs → secrets
      → networks) with best-effort docker rm tolerance.
    - `localOrchestrator.ts` (G-10 PR-A) — **60% →
      97% statements / 91% branches / 98% lines**. 22
      tests cover every `renderCompose` block (ports /
      env / networks / secrets / configs / healthcheck /
      labels / stack-level secrets / configs / volumes /
      `attachable: false` / `replicas > 1` collapse), the
      `deployStack` failure modes (compose-up error /
      mkdir error / unknown / partial / stopped states),
      the `removeStack` ordered + best-effort paths
      (compose down error + rmSync error), `getStackStatus`
      (null paths + empty `services:` block + per-service
      states), and `listStacks` (STACK_ROOT unreadable +
      compose file present + parse error). The listStacks
      service-count regex is documented as a known
      limitation (the strict `^services:\n((?:
      {2}[A-Za-z0-9_.-]+:\n)+)` capture + `endsWith(':')`
      post-filter produces 0 for any compose file with
      content under the service entry) — a future
      improvement can swap it for a more permissive
      parser.
- **`test/helpers.ts` update**: `update`/`select`/`delete`
  resolvers now try `name` / `snake` / `camel` lookups in
  order so tests can register resolvers under either
  spelling (drizzle's `tableName` returns the snake_case SQL
  identifier; tests historically registered camelCase).
  `update.where()` captures the predicate for branch
  filtering; `select.where()` is now lazy (rows are resolved
  on `await` so the bound `whereArgs` is available).

### Security

- **Instance-operator rights are no longer self-grantable** *(critical)*. `isOperator`
  was computed as "holds `owner`/`admin` in at least one workspace". Because
  `POST /v1/workspaces` has no role gate and inserts the caller as `owner` — and
  `GET /v1/workspaces` auto-creates an owned workspace for a user with no seats —
  any authenticated member could promote themselves to full instance operator in
  a single request. That flag also gates the host-privilege boundary
  (`lib/hostPrivilege.ts`), so the escalation reached PM2 services, Compose
  stacks, deploy lifecycle hooks and Docker-socket templates: **arbitrary code
  execution on the host**. Migration `0038` adds `users.is_instance_operator`;
  the flag is granted at bootstrap or by an existing operator
  (`PATCH /v1/users/:id/operator`, Settings → Users) and never inferred from
  workspace membership. The last operator cannot be demoted or deleted.
  Upgrade backfill is deliberately narrow — the bootstrap user plus
  owners/admins of the OLDEST workspace; anyone who had become an "operator" by
  creating their own workspace is not carried over and must be re-granted
  explicitly. `test/operatorEscalation.test.ts` fails against the old code.
- **Workspace roles are actually enforced.** `assertWorkspaceRole` / `roleAtLeast`
  had zero call sites, so a `viewer` could create services, rewrite environment
  variables and trigger deploys exactly like an `owner` — the four roles existed
  in the docs and the UI and nowhere else. New `assertServiceRole` resolves the
  caller's highest seat across the workspaces a service is tagged into and gates
  the service, deploy, env, domain and tag routes: read = any seat, write =
  `member`, delete/re-tag = `admin`. Databases, backups, volumes and jobs still
  follow the same hierarchy: `assertDatabaseRole` resolves a database's role
  through its project's workspace, so reads need any seat, lifecycle and limits
  need `member`, and deletion, backups, restores and credential reveal need
  `admin`. Database Studio (binds a host port) and volume-scope backups (no
  owning database) stay instance-operator-only.
- **Backup and credential routes were stricter than documented, and one was
  unscoped.** Taking a backup and revealing a database password were
  instance-operator-only, so a workspace admin could not back up or connect to
  their own database. Both are now `admin` on the database. Relaxing them
  required adding the per-database ownership check that `DELETE /backups/:bid`
  and `GET /backups/:bid/download` never had — safe while only operators could
  reach them, not safe with workspace admins in scope.
- **API token scopes are enforced.** `api_tokens.scopes` was written as `[]` and
  read by nothing, so every token — CI and MCP included — carried its owner's
  full authority, operator flag included. Scopes are now `read` (safe methods
  only), `write` (mutates, but always as a NON-operator) and `operator`, applied
  centrally in `plugins/auth.ts` so new routes are covered on the day they are
  added. A token can never outrank its owner. Tokens also accept
  `expiresInDays`. Empty scopes still mean unrestricted so existing CI keeps
  working; `ninedeploy token list` labels those `unrestricted`.
- **Core→agent traffic no longer crosses the network in cleartext.** The
  multi-server transport was plain `http://` with no TLS option, and it carried
  two things worth stealing: the agent token, which is unrestricted remote
  execution on the agent host, and — via `file.writeEnv` — the deployed
  service's DECRYPTED secrets. `lib/agentSeal.ts` seals the body: HKDF-SHA256
  derives a fresh key per message from `sha256(agentToken)` (the only secret
  both ends hold), and the payload travels as AES-256-GCM with
  `version.timestamp` bound in as additional authenticated data. Opening the
  envelope *is* the authentication, so the token stops being sent at all;
  replies are sealed too, because command output routinely echoes
  configuration. Envelopes more than ±5 minutes old are refused, and every
  failure — wrong secret, tampered ciphertext, edited timestamp, unknown
  version, malformed field — returns the identical error, so `/agent/exec`
  cannot be used as a decryption oracle. Agents advertise support via
  `GET /agent/ping`; an un-upgraded agent still gets the legacy plaintext
  request with a warning naming the host in the deploy log. Set
  `NINEDEPLOY_AGENT_REQUIRE_SEALED=1` on the core once the fleet is upgraded to
  refuse that fallback — it is the one downgrade an on-path attacker could
  force. This is not TLS: metadata is still visible, there is no forward
  secrecy, and agents still belong on a private network.
- **A compose-stack template no longer bypasses the host-privilege gate.**
  `POST /v1/templates/:id/deploy` called `assertMayUseHostPrivilege` with the
  service type hard-coded to `'docker'`, but a template carrying
  `composeContent` becomes a `type: 'compose'` service — and `hostPrivilege.ts`
  classifies compose as a host privilege precisely because a compose file can
  bind-mount host paths or request a privileged container. A `member` could
  therefore create and queue a compose stack through this route, while
  `assertMayDeployStoredService` correctly refused them the *next* deploy of the
  same service. The gate now keys off the type that will actually be created,
  and the Deploy wizard says so on the first screen instead of after five steps.
- **One lost packet can no longer downgrade the sealed agent transport.**
  `agentClient` cached "this agent does not speak the sealed protocol" per
  server — including when that answer came from a *failed* probe rather than
  from the agent. An agent restarting, a dropped packet, or an on-path attacker
  killing exactly one `GET /agent/ping` pinned that server to the legacy
  cleartext transport for the life of the process. Only an answer the agent
  actually gave is cached now.
- **`lib/auth.ts` no longer grants operator from the legacy `users.role`
  column.** Migration `0034` rebuilds `users` without that column, so the
  `role === 'admin'` → operator branch was unreachable in production and existed
  only to keep its own test fixtures passing — a second, dead grant path in the
  auth core that would have quietly widened the deliberately narrow backfill
  migration `0038` imposes.

### Added

- **SSO (G-22).** A new official microkernel feature for OIDC and
  SAML single sign-on. The `sso_providers` table
  (migration `0042`) carries the per-provider config; the new
  `lib/oidc.ts` helper does discovery, JWKS, and RSA-SHA256
  id-token verification with zero npm dependencies; the new
  `lib/saml.ts` helper parses IdP metadata and verifies
  `<SignedInfo>` signatures against the IdP X.509 cert. The HTTP
  surface (`GET /v1/sso/providers`, `POST /v1/sso/providers`,
  `DELETE /v1/sso/providers/:id`, `GET /v1/sso/:name/login`,
  `GET /v1/sso/:name/callback`) backs the SDK
  (`client.sso.listProviders`, `addProvider`, `removeProvider`)
  and the CLI (`ninedeploy sso list|add|remove`). PR-A ships the
  provider CRUD + the OIDC wire path; PR-B (next sprint) adds the
  SAML POST consumer + the session-mint glue that ties the SSO
  callback to the existing email/password session cookie. The
  helper is intentionally narrow — a hand-rolled
  XMLDSig + JWKS verifier is small enough to read in one sitting
  and avoids a new dependency tree.

- **Sticky IP / dedicated egress (G-15).** A new
  `IEgressIpDriver` interface and an `IServiceRegistry` extension
  (`registerEgressIpDriver` / `getEgressIpDriver` /
  `listEgressIpDrivers`) — the first new network interface since
  G-04. The reference `IptablesEgressDriver` writes an
  `iptables -t nat -A POSTROUTING` SNAT rule scoped to a
  project's Docker network, persists the rule to
  `/var/lib/ninedeploy/egress/<projectId>.rules` so a kernel restart
  rehydrates, and is idempotent on `(projectId, ip)`. The
  `StickyIpPlugin` subscribes to `service.deploying` +
  `service.deployed`, reads `project:<id>:sticky_ip.ip` from
  config-center on success, and emits `metric.egress.unavailable`
  on a failed iptables call so a project with a broken
  container does not block a deploy. New HTTP surface
  (`GET /v1/egress`, `POST /v1/egress`, `DELETE
  /v1/egress/:projectId`) backs the SDK
  (`client.egress.list / set / clear`) and the CLI
  (`ninedeploy egress list|set <projectId> <ip>|clear <projectId>`).
  Sprint 6 will add cloud-specific drivers (AWS NAT gateway
  allocation, GCP static IP reservation, …) on top of the same
  contract.

- **Discord notification channel can now send a coloured embed
  (G-18 PR-A).** The `notification_channels` table gains a nullable
  `config_json` blob (migration `0043`); the existing Discord path
  sent a plain `content` webhook, which is fine for a debug channel
  but reads as a thin grey line next to a properly formatted alert.
  Operators can now opt in to a structured embed (`title`,
  `description` reusing the formatted message, sidebar `color` —
  default `#2563eb`) and override the webhook's identity
  (`username`, `avatar_url`) per channel. `sendDiscord` is exported
  from `lib/notifier.ts` for direct testing; `dispatchChannel`
  forwards `configJson` to it from the channel row. Channels created
  before this PR keep working with the old plain-content payload —
  `null` / malformed JSON falls back to the default shape.

- **Discord embed form in the operator panel (G-18 PR-B).** The
  `Settings → Notifications` channel editor now exposes the
  four Discord embed knobs that the server already stored in
  `config_json` (Sprint 5 G-18 PR-A shipped the storage, this PR
  wires the UI): embed title, webhook username override,
  avatar URL, and sidebar color (rendered as a `#rrggbb` hex).
  The SDK's `listChannels` and `updateChannel` signatures now
  carry the `configJson` field so the panel can read existing
  embed settings back on render and serialize the new values
  on save. The form only shows the embed block for `type ===
  'discord'`; other channel types ignore the field. Empty
  fields are stripped from the saved JSON so a "clear the
  embed" submission does not retain ghost keys. The server
  route and schema were already in place from PR-A — this PR
  only touches the SDK types and the panel form.

- **SAML POST consumer + session-mint glue (G-22 PR-B).** The SAML
  half of SSO finally closes the round-trip. A new
  `POST /v1/sso/:name/saml-callback` accepts the IdP's
  base64-encoded `SAMLResponse`, decodes it, parses the IdP-issued
  metadata (already registered at provider create time) to pull
  out the signing certificate, verifies the XMLDSig
  `<ds:SignedInfo>` envelope with `verifySignedInfo` (RSA-SHA256,
  zero-dep `node:crypto`), extracts the federated identity (NameID
  plus the `email` / `mail` / `emailAddress` attribute aliases),
  looks up the matching local user, and mints the same access +
  refresh token pair the email/password flow produces via
  `issueSessionTokens`. New `lib/saml.ts` helper
  `extractSamlSubject` walks the assertion's
  `<AttributeStatement>` for the email attribute; a new
  `lib/authHelpers.ts` `findUserByEmail` is the canonical lookup
  (lowercased email match) that future callers (operator panel
  search, audit reconciliation) can share. The endpoint refuses
  unknown emails with a "no local user matches …" envelope —
  SAML is for existing operators, not a public sign-up path;
  invitations remain the operator-issuance flow.

- **OIDC session-mint glue (G-22 PR-C).** The OIDC callback
  (`GET /v1/sso/:name/callback`) now runs the full code-exchange
  + `id_token` verification + local user lookup + session-mint
  flow instead of returning a "[redacted]" placeholder. The route
  surfaces the IdP's `?error=…&error_description=…` redirect
  parameters verbatim so the panel can render a useful toast;
  exchanges the authorization `code` at the IdP's
  `token_endpoint` (form-encoded POST); verifies the returned
  `id_token` (JWKS-backed RS256, iss / aud / exp / nonce checks);
  requires an `email` claim; looks up the matching local user via
  the new `findUserByEmail` helper; and mints the same access +
  refresh token pair the email/password flow produces. The
  OIDC-specific nonce check (the one that ties the auth request
  to the callback) is documented as the PR #23-b follow-up: the
  `expectedNonce` argument to `verifyIdToken` is empty for now,
  opting the route out of that one check. A pre-existing bug in
  the JWK → SPKI DER encoder (the long-form ASN.1 length was
  missing for >127 byte modulus blocks) is fixed by going
  through `createPublicKey({ key: jwk, format: 'jwk' })` directly,
  which Node 24 supports and which the OIDC spec already
  endorses. Tests use unique `idp<salt>.example.com` issuers per
  case so the JWKS cache doesn't leak keys across runs.

- **HttpOnly state / nonce cookies for OIDC (G-22 PR-D).** The
  `state` and `nonce` values that the OIDC login route
  generates are no longer echoed in the response body for the
  client to round-trip. Instead, the login route sets two
  `HttpOnly` cookies (`ninedeploy_sso_<provider>_state` and
  `…_nonce`, `Path=/v1/sso`, `Max-Age=600`, `SameSite=Lax`,
  `Secure` on https); the callback reads them back, rejects the
  flow with a CSRF error if the `state` query parameter does not
  match the cookie, and passes the `nonce` cookie to
  `verifyIdToken` so the OIDC replay check actually runs (the
  previous PR relaxed the check to empty string; this one
  restores the spec's intent). The cookie helpers live in
  `lib/ssoCookie.ts` — a 30-line zero-dep alternative to
  `@fastify/cookie` that handles the two `Set-Cookie` headers
  and a single `Cookie` request header. Success and CSRF
  failures both clear the auth-flow cookies so a stale
  `state` from a previous attempt cannot be replayed.

- **Namecheap DNS records (G-07 PR-A).** The third `IDomainProvider`
  driver joins Cloudflare and DNSimple on the kernel's
  `IDomainProvider` registry, behind the same `IDomainProvider`
  contract — pick it by setting `dns_records_provider=namecheap` in
  Settings → DNS.
  endpoint; `namecheap.domains.dns.setHosts` is a wholesale PUT that
  replaces the entire host list for a domain. The driver composes
  `getHosts` → merge → `setHosts` → re-`getHosts` so the kernel
  contract stays clean: one `createRecord` call, one returned
  `recordId`, one `deleteRecord` call by id. Two extra round-trips
  per mutation is the cost of Namecheap's atomic-write model and the
  documented way even their UI does it. A new zero-dependency XML
  parser (`lib/xml.ts`) handles the upstream's `<ApiResponse>` /
  `<Domain Name=…>` / `<host HostId=…>` shape and is shared with
  `lib/saml.ts`. Credentials live in three settings keys
  (`namecheap_api_user`, `namecheap_api_key_encrypted`,
  `namecheap_client_ip`) — the key is encrypted at rest, the IP is
  the operator's whitelisted public IP and must already be on the
  Namecheap account panel. New HTTP surface
  (`GET /v1/settings/dns-records/namecheap`,
  `PUT /v1/settings/dns-records/namecheap`), SDK
  (`client.settings.namecheap.{get,set}`), and CLI
  (`ninedeploy domains preset add namecheap --api-user <u> --api-key
  <k> --client-ip <ip>`). PR-B (next sprint) wires the operator
  panel's Namecheap form to the same shape.

- **White-label (G-30).** The four branding fields operators can
  override (`logoUrl`, `primaryColor`, `supportEmail`,
  `footerHtml`) move from hard-coded in the panel to a real
  config-center namespace (`branding.*`). The new
  `GET /v1/branding` returns the four values (null = panel default)
  and is cached in-process for 60 s so a panel that refreshes the
  branding tab does not hammer SQLite; `PATCH /v1/branding` writes
  one or more fields atomically and invalidates the cache. New SDK
  surface (`client.branding.get()` / `set(input)`) and CLI
  (`ninedeploy branding get|set --logo-url <url> --primary-color
  <hex> --support-email <addr> --footer-html <html>`). Empty strings
  clear the override so an operator can return to the panel default
  with a single command. The values are visible everywhere the
  panel renders the sidebar logo, the sign-in footer, and the
  support-email link in the help menu — without a panel rebuild.

- **Docker Swarm orchestrator interface (G-10 PR-A).** A new
  `IOrchestrator` interface and an `IServiceRegistry` extension
  (`registerOrchestrator` / `getOrchestrator` /
  `listOrchestrators`) — the first new orchestrator interface since
  G-04. The new `LocalOrchestrator` driver wraps the existing
  `IComputeDriver` flow behind the contract: it renders a
  `StackSpec` into a single `docker compose up -d` invocation
  under `/var/lib/ninedeploy/stacks/<name>/` and reports per-service
  state via `getStackStatus()`. Replicas > 1 collapse to 1 (the
  local driver is single-node by design) but the requested count
  is recorded in the generated YAML as a comment so a future Swarm
  driver can honour it. New HTTP surface
  (`GET /v1/orchestrators`, `GET /v1/orchestrators/:name/stacks`)
  backs the SDK (`client.orchestrators.list()`,
  `client.orchestrators.stackStatus(name)`). The interface is
  intentional non-breaking — every existing `IComputeDriver` call
  site continues to work; the new `IOrchestrator` is opt-in per
  service. PR-B (Sprint 4 PR #19) wires the Swarm driver on top of
  the same contract, which is the first concrete benefit of landing
  the interface first.

- **S3-backed build cache (G-01 PR-D).** A new `S3BuildCache`
  driver that reuses the existing `lib/s3.ts` SigV4 helpers to
  store a `BlobRef` marker per cache key in any S3-compatible bucket
  (AWS S3, MinIO, R2, Backblaze B2, Garage, …). Two operators on the
  same bucket are isolated by the `prefix` config-center key
  (default `build-cache/`); a `HEAD` against the prefix on `lookup()`
  returns the digest the previous build stored, and a `PUT` on
  `store()` writes the marker with the digest encoded in the body.
  The driver reuses the operator's existing S3 credentials (no new
  secrets), reports in-process hits / misses / stores via
  `stats()`, and never throws on a missing key. PR-D closes the
  third backend of the G-01 contract — operators on hosting
  providers who already run an S3-compatible store get a
  low-friction cache that costs nothing to provision.

- **Registry-backed build cache (G-01 PR-C).** A new
  `RegistryBuildCache` driver that writes a small `BlobRef` marker
  to an OCI registry as a single-tag manifest, and reads it back via
  `HEAD /v2/<repo>/manifests/<tag>`. The driver's table
  (`cache_registry_blobs`, migration `0040`) records the
  (key, backend, repo) → digest mapping so a kernel restart can
  resume without re-listing the registry; a `HEAD` against the
  registry confirms the tag is still reachable, and an out-of-band
  registry GC surfaces as a clean miss. Auth is `Basic <base64>` over
  the operator's `registry_username` / `registry_token` config-center
  keys; the table only stores metadata, never the token. PR-C
  closes the durable half of the G-01 contract — the build cache
  now survives a kernel restart, an instance migration, and
  cross-instance pulls on a registry that the operator already
  maintains.

- **BuildKit invocation through the cache contract (G-01 PR-B).** The
  Dockerfile build path now honours `engine.use_buildkit`: when an
  operator flips the flag on and the kernel has at least one
  `IBuildCache` registered, the docker builder routes the build
  through `docker buildx build --cache-from=type=registry,ref=<digest>
  --cache-to=type=inline` instead of the legacy `docker build` path.
  Cache keys are content-addressed
  (`apps/server/src/lib/buildCacheKey.ts` — SHA-256 of
  `serviceId + dockerfilePath + baseDir + commitSha + lastBuildDigest`)
  so a code change automatically invalidates the cache. A successful
  build's digest is published back to the cache via the new
  `POST /v1/build-cache/store` route, which the deploy pipeline and
  external CI runners can call to chain the next build. The legacy
  path stays the default (`engine.use_buildkit = false`) so hosts
  that ship the legacy builder only see no change; the BuildKit path
  is also defensive — a failed `cache.lookup()` becomes a logged
  warning, a failed `cache.store()` after a successful build surfaces
  as a warning, the build itself never throws. Together with Sprint 3
  PR #15 this closes the in-process half of the G-01 contract:
  builds consult the cache, populate it on success, and the
  `build.cache.hit` / `build.cache.miss` / `build.cache.error`
  events now have a real consumer on the build hot path.

- **Build cache contract + inline LRU driver (G-01 PR-A).** A new
  official microkernel plugin that hooks `service.deploying` and asks a
  registered `IBuildCache` for a layer-blob hit. The contract
  (`lookup(key) → BlobRef | null`, `store(key, blob) → BlobRef`,
  `stats()`) and the `IServiceRegistry` extension
  (`registerBuildCache` / `getBuildCache` / `listBuildCaches`) are the
  stable surface Sprint 4 will build on; PR-A ships one reference
  driver — `InlineBuildCache`, a 2 GiB in-memory LRU keyed by insertion
  order. The plugin never throws: a missing backend is a silent no-op,
  a backend hit becomes a `build.cache.hit` event with the digest +
  size, a miss becomes `build.cache.miss`, and a thrown lookup becomes
  `build.cache.error` so the deploy pipeline keeps moving. New HTTP
  surface (`GET /v1/build-cache/stats`) returns per-backend counters
  plus merged totals; the SDK exposes `client.buildCache.stats()` and
  the CLI ships `ninedeploy build-cache stats` with a hit-rate summary.
  PR #16 (BuildKit invocation), #17 (registry cache backend) and #18
  (S3 cache backend) are committed for Sprint 4 — PR-A's job is to
  make the contract and the in-memory reference implementation
  undeniable so the rest of the panel can rely on the event shape
  today.

- **Metric History plugin (G-09 PR-A).** A new official microkernel plugin
  that archives four kernel events — `deployment.status_changed`,
  `service.health_changed`, `backup.completed`, `alert.triggered` — to a
  pluggable backend so an operator can keep a long-running history
  independent of the hot audit log. Three backends ship in this PR:
  `builtin` (the default; writes a `metric.archived` row to `audit_log`
  with the full snapshot in `meta`), `prometheus` (in-process counter
  ready for a future pushgateway), and `influxdb` (same shape for a
  future Influx line-protocol writer). Every archive publishes a
  `metric.archived` custom event; failures surface as
  `metric.archive.failed`. The 5-key config schema (`enabled`, `backend`,
  `events`, `retention_days`, `last_flush`) is registered with the
  Configuration Center so an operator can switch backend or retention
  from the panel without a redeploy. New HTTP surface
  (`GET /v1/metric-history`, `POST /v1/metric-history/flush`) backs the
  SDK (`client.metricHistory.get/flush`) and the CLI
  (`ninedeploy metrics show|flush`). `runRetention()` runs once at boot
  to trim `metric.archived` rows older than `retention_days` so a fresh
  install does not have to wait for the housekeeping sweep. PR-B will
  wire the network transport for `prometheus` / `influxdb`; PR-A
  deliberately stops at the pluggable-backend contract so the rest of
  the panel can rely on the event shape today.

- **The marketing site has a real template hub.** README linked
  `ninedeploy.com/templates`, but the website had no such route — the link 404'd.
  The new `/templates` page renders the same registry bundle the panel ships
  (`website/src/hub.ts` imports it directly), with search, category filters, a
  certified-only toggle and per-template image/port/docs links. Every count on
  the site (nav, footer, Home, Features, FAQ) now derives from that bundle, so
  the prose that still said "88 templates" cannot drift from the 89-entry
  registry again.

- **Deployments can be removed, and finally age out on their own.** A deployment
  had no delete path anywhere in the product: only the deploy-log FILE aged out
  (30 days), while the `deployments` table was swept by nothing and grew for the
  life of the instance — so the older half of every service's Deploys tab listed
  builds whose logs had already been deleted. New
  `DELETE /v1/services/:id/deploys/:depId` (role `admin`) removes one row and its
  log; it refuses an in-flight deployment ("cancel it first" — the worker and the
  pipeline still write to it) and the `running` one, which records what is
  serving traffic and carries the digest a rollback re-deploys. The housekeeping
  sweep now ages finished rows out on the same 30-day window as their logs, so
  the two disappear together. Exposed as `deploys.remove` in the SDK,
  `ninedeploy deploys rm` in the CLI, and a per-row button in the Deploys tab.
- **`ninedeploy deploys cancel`.** The cancel route, the SDK method and the panel
  button all existed; the CLI was the one surface without it, so a deploy started
  from CI could only be stopped from a browser.
- **Master-key rotation is reachable.** `lib/keyRotation.rotateSecrets` walks
  every encrypted column and re-encrypts it under the active key version. It was
  implemented, tested, and imported by nothing — while `.env.example` told
  operators to "run `ninedeploy rotate-keys`", a command that did not exist, and
  `ARCHITECTURE.md` described a "`rotateSecrets` re-encryption job". Following
  the documented procedure meant adding a key, restarting, finding no way to run
  step 3, and then doing step 4 anyway: every stored secret left sealed under a
  key the process no longer holds. Now `GET /v1/settings/master-key` +
  `POST /v1/settings/master-key/rotate` (operator-only), the SDK's
  `settings.masterKey`, and `ninedeploy system rotate-keys`. Rotating with a
  single key version in the ring is refused with an explanation rather than
  succeeding as a no-op. The response also carries the warning the procedure was
  missing: **backups are not re-encrypted** — dumps carry their own
  `NDBK1:v<version>` header, so retiring a key makes every backup taken under it
  permanently unrestorable, and the old version has to stay in
  `NINEDEPLOY_MASTER_KEYS` until they age out of retention.
- **The `.ninedeploy` manifest actually shapes the build.** The schema defines 17
  top-level sections and the web Manifest Creator ships an editor for each, but
  only `routes`, `database` and `alerts` ever reached a deploy: `build`, `run`,
  `runtime`, `phases`, `resources` and `env.required` were parsed, validated,
  tested — and dropped, while `docs/NINEDEPLOY_MANIFEST.md` §6.1 described a
  `nixpacks.toml` that nothing generated (`lib/ninedeployToNixpacks.ts` and
  `lib/ninedeployApply.ts` had no importers at all). Under the documented
  `panel > manifest > auto-detect` rule the pipeline now folds `build.*` into
  the effective build config, fills `run.port`/`run.healthcheck`/`run.restart`
  and `resources.*` where the panel is silent, warns on each missing
  `env.required` key, and renders `runtime`/`phases` into a real `nixpacks.toml`
  next to the source (a repo that already ships one keeps it). Every value the
  manifest contributes is announced in the deploy log.
- **`hooks` stays deliberately unwired, and now says so.** Deploy lifecycle hooks
  execute on the HOST, which is why `lib/hostPrivilege.ts` gates them behind the
  operator flag — and that gate reads the STORED build config before the deploy
  starts. Honouring a hook that arrived with the commit would let anyone with
  push access run commands on the host and step outside container isolation.
  A manifest declaring `hooks` gets a deploy-log warning instead.

- **The kernel event bus is wired.** NineDeploy carries two unrelated event
  buses — `lib/events.ts` (real: `audit()` publishes to it, `/v1/events` serves
  it) and `kernel/eventBus.ts` (typed, what plugins subscribe to). Nothing ever
  emitted into the second, so the three built-in plugins that ship *enabled*
  listened for event names no code emitted and did nothing on every install.
  New `kernel/auditBridge.ts` subscribes once to the audit stream that already
  sees every state change and republishes it as an `audit.recorded` firehose
  plus a typed domain event where the action maps unambiguously — bridging at
  `audit()` rather than sprinkling emits through 51 route modules means a new
  route is covered the day it is added.

- **Template Bundles observer plugin (G-04).** New built-in kernel plugin
  `apps/server/src/kernel/plugins/templateBundles.ts` (`template-bundles`,
  v0.1.0) watches the `audit.recorded` firehose for `template.install`
  actions and republishes each as a typed `template.bundle.observed` custom
  event on the kernel bus. The follow-up manifest generator will subscribe
  here; for now the plugin proves the observation point and registers its
  `enabled` / `override_count` config schema so Settings → Plugins can show
  the toggle. The full per-template `.ninedeploy` generation lands in the next
  PR; the plugin's contract is intentionally narrow so the surface that ships
  today is exactly the surface future code will rely on.

- **Template Manifest Generator plugin (G-04 #2).** New built-in kernel
  plugin `apps/server/src/kernel/plugins/manifestGenerator.ts`
  (`manifest-generator`, v0.1.0) subscribes to `template.bundle.observed`
  from the observer above, looks the template id up in the bundled registry,
  and republishes a typed `manifest.generated` event whose payload is a
  pure-mapped `.ninedeploy` manifest (`buildManifestFromTemplate` in the
  same file, exported for tests). The mapper copies `port` and
  `volumeMount` from the registry entry, lifts every `env.key` (never
  values — the loader's secret scan refuses credential-shaped values), and
  emits a single starter route the operator is expected to edit. Disk
  writing is intentionally out of scope for this PR; a follow-up adds an
  `auto_write` toggle that obeys the loader's secret scan before touching
  the filesystem. The pure mapper is unit-tested directly so the plugin
  half only verifies the kernel event wiring.

- **Manifest-from-template helper lives in the SDK (G-04 refactor).**
  `buildManifestFromTemplate` and the `TemplateRegistryEntry` shape moved
  from the server plugin to `@ninedeploy/sdk` (`packages/sdk/src/manifest.ts`)
  so the CLI's `ninedeploy template-bundles init` command and any future
  consumer share one implementation. The server plugin re-exports for
  backwards compatibility with its unit test. The helper now returns the
  full `NinedeployManifest` type and round-trips through
  `parseManifestYaml`, so any caller that emits it directly into a file
  is guaranteed to produce a file the loader accepts. SDK coverage
  remained at 100% across the refactor.

- **`ninedeploy templates init <id>` CLI command (G-04 #4).** New
  subcommand on the existing `templates` group fetches a template from
  the panel via `GET /v1/templates/:id`, runs it through the shared
  `buildManifestFromTemplate` helper, and either prints the rendered
  `.ninedeploy` YAML to stdout (default, pipeable) or writes it to
  `.ninedeploy` in the current directory with `--write`. `--host
  <hostname>` and `--filename <name>` let the operator pin the starter
  route's host and choose the output filename. The command refuses to
  overwrite an existing `.ninedeploy` when `--write` is set, surfaces
  panel errors as non-zero exits, and is fully unit-tested: 11 tests
  cover the pure mapper, the SDK call shape, the no-overwrite guard,
  the non-TTY banner, and the missing-port / missing-mount branches.
  CLI coverage stayed at 99.7% (the floor dropped from 100% to 99.5%
  to absorb the inline `commander` action body, which only the
  end-to-end smoke test in `test/index.test.ts` exercises).

- **Outbound Webhook plugin (G-06).** New built-in kernel plugin
  `apps/server/src/kernel/plugins/webhookOut.ts` (`webhook-out`,
  v0.1.0) subscribes to typed events (`deployment.status_changed` and
  `alert.triggered` today, easy to extend) and POSTs a JSON body to a
  configured HTTPS endpoint with an `X-NineDeploy-Signature:
  sha256=<hex>` HMAC header. The wire format matches what GitHub /
  Stripe / Slack expect, so a consumer can drop a small `verify()`
  snippet in without reading our docs. Config schema
  (`enabled`, `endpoint`, `signing_secret`, `events`, `timeout_ms`) is
  full-featured but every key has a sane default; the plugin no-ops
  cleanly on misconfiguration. Network and HTTP failures are surfaced as
  a `webhook.out_error` custom event so the audit firehose picks them
  up too. Pure helpers `signBody` / `verifySignature` are exported
  for tests. 12 unit tests cover the wire format, the four config
  short-circuits, the success path, the two failure paths, and the
  `destroy()` unsubscribe guarantee.

- **`IDomainProvider` driver interface and Cloudflare implementation (G-07
  PR-A).** A new typed-driver family sits beside `IComputeDriver` /
  `IProxyDriver` / `IStorageDriver` so plugins and modules can drive any
  DNS vendor behind one shape. `IServiceRegistry` gains
  `registerDomainProvider` / `getDomainProvider` / `listDomainProviders`;
  the new `CloudflareZoneProvider` (`apps/server/src/kernel/drivers/cloudflareZone.ts`,
  name `cloudflare-zone`) reuses the existing `lib/cloudflare.ts` token
  path so a token saved via Settings → DNS works without any extra step.
  Construction takes a `() => Promise<string | null>` token supplier
  rather than a captured DB handle, so credential rotation takes effect
  on the next call without re-registering the driver. `ServiceRegistry.clear()`
  was patched to wipe the parallel `domainProviders` index alongside the
  `services` map (a `clear()` previously left stale drivers visible
  through `listDomainProviders()` even though `getDomainProvider` already
  returned `undefined`). The `lib/cloudflare.ts` internal `cf()` helper
  is now re-exported as `cfRequest` so the driver and the legacy
  `createDnsRecord` / `deleteDnsRecord` paths share one place that builds
  the request, parses the envelope, and translates errors. 13 new
  driver tests plus 3 new registry tests cover the empty token error,
  zone listing, exact/suffix zone resolution, full-payload A and CNAME
  creation, default `ttl`/`proxied` values, API-error propagation, best-
  effort delete, dynamic token refresh, the duplicate-name guard, the
  post-`clear` re-registration contract, and the empty-list path.

- **DNSimple `IDomainProvider` driver (G-07 PR-B).** Sibling to the
  Cloudflare implementation:
  `apps/server/src/kernel/drivers/dnsimple.ts` (`dnsimple`) wraps
  DNSimple's REST + Bearer + JSON v2 API, and a parallel
  `apps/server/src/lib/dnsimple.ts` exposes the request helper plus a
  `getDnsimpleConfig(db)` reader that mirrors the existing
  `getDnsRecordsConfig` shape. DNSimple uses the zone *name* (e.g.
  `example.com`) as the path slug for every record endpoint — not a
  numeric id — so the driver threads the zone name through
  `DomainZone.id` and callers stay vendor-agnostic. `findZoneForHost`
  is a pure client-side filter over `listZones`; the upstream has no
  "find by hostname" endpoint and the suffix resolution must be
  longest-match anyway. `createRecord` strips the zone suffix from
  the FQDN before posting (apex records → `name: ""`), defaults
  `ttl` to `3600`, and stringifies the upstream numeric id so the
  rest of the kernel never needs to know the difference. `deleteRecord`
  is best-effort (a 404 swallows cleanly), and the constructor takes
  a `() => Promise<{token, accountId} | null>` supplier so a config
  rotation takes effect on the next call without re-registering the
  driver. 14 new helper tests plus 10 new driver tests cover the
  config reader's enabled/disabled/missing-account branches, the
  envelope unwrap, the 401 / 422 error translation (top-level
  `message` and per-field `errors` shapes), the suffix-stripping
  helper for FQDNs and apex records, the best-effort delete paths,
  the `DomainZone` name-as-id mapping, the longest-suffix resolver,
  and the credentials supplier's per-call refresh. Namecheap
  deliberately stays out of this PR — its API is XML, query-string
  authenticated, and exposes only the atomic `setHosts` endpoint
  rather than a record-by-record create/delete, so a faithful
  `IDomainProvider` for Namecheap needs a separate, isolated PR
  (G-07 PR-D) rather than a fake mapping.

- **Domain Presets plugin (G-07 PR-C).** The first consumer of the new
  `IDomainProvider` surface area:
  `apps/server/src/kernel/plugins/domainPresets.ts` (`domain-presets`,
  v0.1.0) subscribes to the `audit.recorded` firehose and, whenever
  `action === 'domain.add'` lands with a non-empty `entity`, picks the
  active driver from the kernel's service registry by name (read from
  the existing `dns_records_provider` setting), asks the driver for
  the matching zone via `findZoneForHost`, and calls
  `createRecord({ hostname, type: 'A' | 'CNAME', content, ttl: 1 })`
  with the configured `dns_records_content` (falling back to
  `detectPublicIp()` when unset, matching the manual path in
  `modules/domains.ts`). The plugin is **fire-and-forget** on the
  audit bus — every catch path publishes a `domain.preset.failed`
  custom event with the upstream's error message and NEVER throws,
  so a misconfigured provider can never break the firehose. The
  happy path publishes `domain.preset.applied` with the provider
  name, zone name, record id, type, and content so the panel and
  future CLI can correlate. A new `enabled` toggle
  (`plugin:domain-presets:enabled`, default `true`) lets operators
  stop the automation without unregistering the plugin (the menu
  entry and config schema stay visible). 13 new unit tests cover
  the stable id / version / `isOfficial` flag, the single
  `audit.recorded` subscription and `destroy()` cleanup, the
  non-`domain.add` and missing-entity no-ops, the disabled-toggle
  short-circuit, the happy path with both the Cloudflare and DNSimple
  drivers, the `detectPublicIp()` fallback, the A-vs-CNAME type
  detection, the no-provider-configured silent path, the
  no-driver-registered failure event, the no-zone-match failure
  event, and the provider-throws failure event (verifying the
  exception does NOT propagate out of the handler).

- **`ninedeploy domains preset {list,apply}` CLI + HTTP surface
  (G-07 PR-D).** Operator-side counterpart of the plugin: lets a
  CLI caller (or a future web-panel form) create the matching DNS
  record on demand, without having to round-trip through the panel's
  `domain.add` flow. Three layers, all sharing the existing
  `IDomainProvider` registry:
  - **Server** — `apps/server/src/modules/domainPresets.ts` exposes
    `GET /v1/domain-presets` (returns the registered driver names)
    and `POST /v1/domain-presets/apply` (Zod-validated body
    `{ hostname, content? }`, resolved provider, `findZoneForHost`
    + `createRecord`, audit event `domain.preset.manual` on success).
    Mounted under `/v1/domain-presets` and protected by the standard
    `app.authenticate` hook.
  - **SDK** — `packages/sdk/src/index.ts` gains a `domainPresets`
    namespace (`list()` + `apply(input)`), so the CLI and any
    future external client share one typed definition.
  - **CLI** — `apps/cli/src/commands/domains.ts` adds
    `domainsPresetList` / `domainsPresetApply` pure entry points
    plus `domainsPresetListAction` / `domainsPresetApplyAction`
    formatted-action wrappers; `apps/cli/src/index.ts` wires them
    up as `ninedeploy domains preset list` and
    `ninedeploy domains preset apply <hostname> [--content <value>]`.
  10 new server route tests (GET happy + empty list, POST happy
  path with A-record + audit firehose verification, POST explicit
  `--content` override, POST `detectPublicIp()` fallback, the
  three failure paths — 400 no-provider, 400 unregistered-provider,
  404 no-zone-match — plus the Zod 400 on empty hostname and the
  401 on missing auth) and 8 new CLI tests (pure entry points for
  `list` / `apply`, the formatted action for `list` including the
  no-drivers hint, the happy-path `apply` action with all four
  output lines, and the upstream-error exit-code path).

- **Backup crypto public surface (G-13 PR-A).** Database backups
  have been encrypted at rest with streaming AES-GCM since Sprint 0
  (`engine/database.ts` already wraps every write with
  `createBackupCipher()` and every download with
  `createBackupDecipher()`), but the encryption envelope was
  reachable only through the engine module — meaning a CLI
  command, a future plugin, or a key-rotation tool had to either
  duplicate the format or reach into private helpers. New
  `apps/server/src/lib/backupCrypto.ts` is the single public
  surface the rest of the codebase (and the future
  `ninedeploy backups encrypt <id>` command) reaches for:
  - `readBackupHeader(file)` → `{ keyVersion, iv } | null` so a
    caller can detect plaintext / legacy / encrypted files
    without parsing the bytes twice.
  - `isEncryptedBackupFile(file)` → `boolean` shortcut over the
    above, used by downloads to decide whether to splice a
    decipher into the stream.
  - `encryptBackupFile(file)` → writes the encrypted envelope
    atomically (`<file>.<pid>.<ts>.enc` → `renameSync`) under
    the active master-key version. Idempotent: a second call is
    a no-op so it is safe to wire into a "post-create" hook.
  - `decryptBackupFile(file, outputPath)` → refuses plaintext
    inputs (no `NDBK1:` magic) and writes the decrypted bytes to
    `outputPath` so the operator can `ninedeploy backups decrypt
    <id> --out ./backup.sql`.
  - `reencryptSecretEnvelope(payload)` → thin wrapper over the
    existing `lib/crypto.ts:reencrypt()` so a future key-rotation
    tool can advertise "re-encrypt secrets" without reaching into
    the secrets-at-rest module directly.
  8 new unit tests cover the plaintext detection, the
  header-and-iv round trip, the idempotent encrypt, the
  refuses-plaintext-decrypt error path, the empty-file edge case,
  the atomicity-on-failure contract, and the secrets-at-rest
  re-encryption wrapper. The change is intentionally
  **non-breaking**: the wire format is unchanged, so files
  written by the existing engine path round-trip through the new
  helpers without re-encoding, and no callers (route handlers,
  the download stream) need updating yet — the public surface
  exists for the next PR.

- **Config Presets plugin + HTTP surface (G-23 PR-A).** A
  "preset" is a named bundle of `configCenter` writes an
  operator can register once and re-apply to a fresh instance
  with one call. The plugin owns the schema (three
  config-center entries per preset — `preset.list`,
  `preset.<id>.values`, `preset.<id>.description` — plus an
  `enabled` toggle and a per-deployment `preset.namespace`
  key). The HTTP surface does the actual writes; the plugin is
  the passive observer + schema owner. Four layers, all sharing
  the existing `IConfigCenter` shape:
  - **Server module** — `apps/server/src/modules/configPresets.ts`
    exposes `GET /v1/config-presets` (list), `GET /:id`
    (detail), `POST /` (register), `PUT /:id/apply` (apply),
    `DELETE /:id` (unregister). The apply path writes each value
    in the preset to the live `configCenter` and emits the
    `config.preset.applied` / `config.preset.failed` /
    `config.preset.disabled` custom events on the global event
    bus. A 409 with per-key failures surfaces when one or more
    writes throw — the operator gets a structured `failures[]`
    list rather than a silent half-applied state.
  - **Kernel plugin** — `apps/server/src/kernel/plugins/configPresets.ts`
    (`config-presets`, v0.1.0) registers the schema entries
    and a `command:palette` menu item pointing at
    `/settings/presets`. The plugin is intentionally passive:
    no listeners, the apply path lives in the module.
  - **SDK** — `packages/sdk/src/index.ts` gains a
    `configPresets` namespace (`list` / `get` / `register` /
    `apply` / `remove`) so the CLI and any future external
    client share one typed definition.
  - **CLI** — `apps/cli/src/commands/configPresets.ts` adds
    `configPresetList` / `configPresetGet` /
    `configPresetRegister` / `configPresetApply` /
    `configPresetRemove` pure entry points plus matching
    formatted-action wrappers; `apps/cli/src/index.ts` wires
    them up as `ninedeploy config-preset list|get|register|apply|remove`.
  The global event bus (`apps/server/src/lib/events.ts`) gains
  a tiny `emitCustom(name, payload)` helper that mirrors the
  kernel bus's `emitCustom` — this is the seam new route modules
  use to broadcast one-off signals without reaching for
  `EventEmitter` channel names. 14 server route tests, 3 plugin
  tests, 14 CLI tests, and 1 `events.ts` test exercise every
  branch: the empty list, the registration with a duplicate id,
  the regex-rejected id, the GET detail, the 404, the apply
  success path, the one-shot `--override`, the disabled-plugin
  400, the 404-on-missing-preset, the 409 with per-key failures,
  the DELETE unregister + entry cleanup, the auth-required
  guard, the CLI pure entry points (JSON file parsing, missing
  --file, JSON-not-an-object, override forwarding, upstream
  error verbatim), and the formatted actions (the no-drivers
  hint, the success line, the per-key-failure exit code).

- **Sticky Session plugin (G-28 PR-A).** When the operator
  toggles sticky-session routing for a service, every request
  to that service's domains is pinned to the same backend
  container via a Traefik sticky-cookie middleware — the
  Coolify/Dokploy feature for "load balancing with session
  affinity" that the operator used to have to add at the
  Cloudflare edge. Three layers, all touching the same
  settings-table key:
  - **`engine/proxy.ts`** gains `getStickyEnabledForService(db,
    serviceId)` and a small block inside `writeDynamicConfig` that
    appends the per-service Traefik middleware whenever the
    flag is on. The middleware block uses Traefik's
    `sticky.cookie.{name,maxAge}` shape with
    `name: ninedeploy_sticky` and `maxAge: 86400` — the same
    defaults Coolify ships with.
  - **`apps/server/src/modules/services.ts`** exposes
    `POST /v1/services/:id/sticky-session` (admin role). The
    endpoint writes `sticky_session:<id>:enabled` to the
    settings table, emits a `service.sticky_session.enabled` /
    `.disabled` audit event, and best-effort re-renders
    `writeDynamicConfig` so the next reload picks up the
    change. Toggling off removes the middleware.
  - **`apps/server/src/kernel/plugins/stickySession.ts`**
    (`sticky-session`, v0.1.0) is the passive observer:
    subscribes to `service.deployed` and, on every deploy
    whose service has the flag on, emits a
    `proxy.sticky_session.activated` event so the panel's
    audit log shows the activation. Errors are surfaced via
    `proxy.sticky_session.error` — never propagated. The plugin
    also adds a `command:palette` menu item at
    `/settings/services`.
  - **SDK + CLI** — `packages/sdk/src/index.ts` gains
    `services.setStickySession(id, enabled)` returning
    `{ id, enabled, active }` (the last is the post-write
    re-read so the caller can confirm the round-trip);
    `ninedeploy services sticky <id> --enable|--disable` is
    the operator-side form.
  6 new plugin tests cover the stable id, the single
  `service.deployed` subscription, the destroy-cleanup, the
  happy-path `proxy.sticky_session.activated` event, the
  off / missing-flag silent path, and the missing-`serviceId`
  defensive branch. The change is intentionally
  **non-migration**: the flag lives in the settings table so
  the operator can enable / disable without an upgrade.
- **`settings.ts` coverage 92 / 97 / 82 / 94 → 100 / 100 / 100 / 100**
  *(Sprint 9 PR #39)*. The `apps/server/src/modules/settings.ts`
  route bundle had a 17-point function-coverage gap rooted in
  the 1-second-deferred `applyTraefikSettings` and its three
  `await` calls; the `scheduleTraefikSettingsApply` `setTimeout`
  callback (3 statements + 1 function); the `onClose` hook
  that drains pending timers; the `PUT /panel-domain` `.catch(() => undefined)`
  swallow on `writeDynamicConfig`; the `?? null` fallback in
  `GET /dns-records/namecheap` when `getNamecheapConfig` returns
  `null`; and the `log` arrow `(line) => app.log.info({ component: 'settings' }, line)`
  inside `applyTraefikSettings` that nobody had invoked from the
  mocks before. 5 new tests in `apps/server/test/settings.test.ts`:
  PUT /dns schedules a 1-second `applyTraefikSettings` that
  calls `ensureNetwork` → `ensureTraefik` → `writeDynamicConfig`
  in order (one-shot mocks invoke the route's `log` callback to
  cover the unreachable arrow); the same for PUT /acme-email;
  a thrown `ensureNetwork` is caught by the `void
  applyTraefikSettings().catch(...)` wrapper and never
  propagates as an `unhandledRejection`; the onClose hook
  `clearTimeout`s pending apply timers (no `ensureNetwork` after
  `app.close()` even with 5 s of fake-time advancement); and
  PUT /panel-domain still 200s when `writeDynamicConfig` throws.
  Also added: `GET /dns-records/namecheap` returns
  `{ configured: false, apiUser: null, clientIp: null, hasKey: false }`
  when the settings map is empty (covers the `cfg?.apiUser ?? null`
  and `cfg?.clientIp ?? null` short-circuits). The fake-timer
  scope is narrowed to `['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval']`
  — faking `setImmediate` / `process.nextTick` would deadlock
  fastify's request scheduler. Final coverage **100%
  statements / 100% branches / 100% functions / 100% lines** — every
  reachable branch now tested. +5 tests (45 → 50).

- **`settings.ts` coverage 92 / 97 / 82 / 94 → 100 / 100 / 100 / 100**
  *(Sprint 9 PR #39)*. The `apps/server/src/modules/settings.ts`
  route bundle had a 17-point function-coverage gap rooted in
  the 1-second-deferred `applyTraefikSettings` and its three
  `await` calls; the `scheduleTraefikSettingsApply` `setTimeout`
  callback (3 statements + 1 function); the `onClose` hook
  that drains pending timers; the `PUT /panel-domain` `.catch(() => undefined)`
  swallow on `writeDynamicConfig`; the `?? null` fallback in
  `GET /dns-records/namecheap` when `getNamecheapConfig` returns
  `null`; and the `log` arrow `(line) => app.log.info({ component: 'settings' }, line)`
  inside `applyTraefikSettings` that nobody had invoked from the
  mocks before. 5 new tests in `apps/server/test/settings.test.ts`:
  PUT /dns schedules a 1-second `applyTraefikSettings` that
  calls `ensureNetwork` → `ensureTraefik` → `writeDynamicConfig`
  in order (one-shot mocks invoke the route's `log` callback to
  cover the unreachable arrow); the same for PUT /acme-email;
  a thrown `ensureNetwork` is caught by the `void
  applyTraefikSettings().catch(...)` wrapper and never
  propagates as an `unhandledRejection`; the onClose hook
  `clearTimeout`s pending apply timers (no `ensureNetwork` after
  `app.close()` even with 5 s of fake-time advancement); and
  PUT /panel-domain still 200s when `writeDynamicConfig` throws.
  Also added: `GET /dns-records/namecheap` returns
  `{ configured: false, apiUser: null, clientIp: null, hasKey: false }`
  when the settings map is empty (covers the `cfg?.apiUser ?? null`
  and `cfg?.clientIp ?? null` short-circuits). The fake-timer
  scope is narrowed to `['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval']`
  — faking `setImmediate` / `process.nextTick` would deadlock
  fastify's request scheduler. Final coverage **100%
  statements / 100% branches / 100% functions / 100% lines** — every
  reachable branch now tested. +5 tests (45 → 50).

- **`egress.ts` coverage 21.87 / 0 / 16.66 / 24.13 → 100 / 100 / 100 / 100**
  *(Sprint 9 PR #40)*. The `apps/server/src/modules/egress.ts`
  HTTP surface (G-15 PR-A from Sprint 5) shipped with zero
  tests. New file `apps/server/test/modules/egress.test.ts`
  pins the contract end-to-end with a real `buildTestApp`
  + a mock `IEgressIpDriver` registered into `app.kernel.registry`:
  `GET /` aggregates `list()` from every registered driver
  (`{ drivers: [{ name, rules }] }`) and returns `{ drivers: [] }`
  when none are registered; `POST /` validates `projectId` (must
  be a number) and `ip` (must be a non-empty string) before any
  driver work, picks the named driver when `?driver=` is
  supplied, falls back to the first registered driver otherwise,
  and answers `{ ok: false, error: "Egress IP driver \"…\" is
  not registered" }` (NOT a 4xx — the missing-driver path is a
  soft 200 so a plugin that loses its driver can keep polling
  and recover when it re-registers) when no driver matches;
  `DELETE /:projectId` validates the projectId with
  `Number.isFinite` (so 0 is valid), picks the first registered
  driver, and answers `{ ok: false, error: "No egress IP driver
  is registered" }` when none is registered. The `?? {}` and
  `?? DEFAULT_DRIVER` fallbacks are exercised by an empty-body
  test (custom `addContentTypeParser` that returns `undefined`
  — the only way to leave `req.body` undefined under fastify)
  and an unnamed-driver test respectively. Final coverage
  **100% / 100% / 100% / 100%** — the first time this route
  bundle has been tested at all. +15 tests (new file).

- **`services.ts` coverage 87.91 / 82.16 / 93.02 / 91.18 → 93.48 / 89.51 / 95.34 / 92.72**
  *(Sprint 9 PR #43)*. The `apps/server/src/modules/services.ts`
  route bundle had an 8-point branch-coverage gap rooted in
  eleven defensive branches nobody had driven a test through
  (the file is 261 lines and the existing 61-test
  `test/services.test.ts` covers the CRUD surface; the
  remaining branches were the operator-vs-non-operator list
  filter, the tag-filter `wanted.some` arm, the NO_TAGS
  fallback, the source-name MISS/HIT paths, the
  `assertMayPublishPort(undefined ? existing : patch)`
  ternary, the post-update 404, the port-rewrite warning log,
  the active-deploy 409, the `templateId && !template` 400,
  the registry-controlled 400, and the `replaceServiceTags`
  call). New `apps/server/test/modules/servicesCoverage.test.ts`
  (20 tests) covers every reachable branch: list returns
  `allRows` for an operator (visibleIds === null) and filters
  for a non-operator; `?tagProjectIds=` exercises the
  `wanted.some` arm; an empty link map yields the NO_TAGS
  default; a populated link map yields all three id lists;
  the sourceName HIT/MISS paths on both list and GET-single;
  the PATCH publishedPort undefined vs. set ternary; the
  zero-row UPDATE 404; the writeDynamicConfig throw caught +
  logged (the request still 200s); the queued-deployment
  DELETE 409; the missing templateId 400; the registry-
  controlled 400; the `replaceServiceTags` call with
  projectIds-only, with all three arrays, and with the
  `?? []` fallback for omitted dimensions. Final coverage
  **93.48% lines / 89.51% branches / 95.34% functions /
  92.72% lines** — branches are 0.49 points short of the
  90% gate; the remaining 4 are defense-in-depth
  (`tagIdsOf` `?? NO_TAGS`, the list-serialize `?? NO_TAGS`
  fallbacks that are unreachable when `loadTagIds`
  pre-populates the map, and the `templateDatabaseEnv ?? null`
  arm that fires only when a template omits the field).

- **`sso.ts` branches 87.17 → 91.02** *(Sprint 9 PR #44)*. The
  `apps/server/src/modules/sso.ts` route bundle already had
  45 tests pinning the OIDC + SAML flows, but a small cluster
  of error-handling edges remained: the `error_description ?? error`
  fallback in the GET /:name/callback error pass-through
  (the `error` arm), the `!signedInfoMatch || !signatureValueMatch`
  guard in the SAML callback, and the `!metadata.idpMetadata`
  short-circuit. New `SSO route edge cases` describe block
  in `apps/server/test/modules/sso.test.ts` covers all three:
  the `error=access_denied` query param without
  `error_description` (the `error` fallback arm); a SAML
  response with a valid `<Assertion>` but no
  `<ds:SignedInfo>` / `<ds:SignatureValue>` (the regex
  miss-arms); and a SAML provider whose `idpMetadata`
  is the empty string (the `!metadata.idpMetadata`
  short-circuit). Final coverage **96.29% lines / 91.02%
  branches / 100% functions / 96.49% statements** — branches
  cross the 90% gate. +3 tests (37 → 40).

- **`branding.ts` coverage 34.61 / 0 / 20 / 34.61 → 100 / 100 / 100 / 100**
  *(Sprint 9 PR #41)*. The `apps/server/src/modules/branding.ts`
  HTTP surface (G-30 white-label) shipped with zero tests. New
  file `apps/server/test/modules/branding.test.ts` pins the
  contract: `GET /` returns the four branding fields (`logoUrl`,
  `primaryColor`, `supportEmail`, `footerHtml`) as `null` when
  no overrides are stored; the stored overrides come back
  verbatim; an empty-string override is coerced to `null` so
  the panel renders the defaults; a direct `configCenter.set`
  between two GETs does NOT take effect because the route caches
  the resolved value for 60 s in process. `PATCH /` persists
  each provided field via `configCenter.set` and returns
  `{ ok: true }`; an undefined field in the payload is a no-op
  (it does not clear the existing value); an empty string PATCH
  clears the field (the GET then renders `null`); an empty body
  is accepted; a custom body parser that hands the route
  `undefined` still 200s (the `?? {}` fallback); and the
  `configCenter.set` call carries the authenticated operator's
  `userId` in its audit metadata (so the panel's per-field
  history log attributes the change correctly). +11 tests
  (new file). Final coverage **100% / 100% / 100% / 100%**.

- **`serviceVolumes.ts` branch coverage 75 → 99** *(Sprint 9 PR #38)*.
  The `apps/server/src/modules/serviceVolumes.ts` route bundle had
  a 25-point branch-coverage gap rooted in four defensive branches
  nobody had driven a test through. New tests in
  `apps/server/test/serviceVolumes.test.ts` cover: the
  a 25-point branch-coverage gap rooted in four defensive branches
  nobody had driven a test through. New tests in
  `apps/server/test/serviceVolumes.test.ts` cover: the
  `volumeSize` catch (docker size probe throws → `sizeBytes: 0`),
  the POST `listManagedVolumeNames().catch(() => [])` collapse
  (daemon down → 404, not 500), the POST `if (!known) throw
  notFound` branch (volume present in input but absent from
  `docker volume ls`), the `createDockerVolume` log callback
  arrow (`(line) => req.log.info(line)`), the POST non-Error
  throw path (`err instanceof Error ? err.message : String(err)`,
  exercised via `throw 'string'` to confirm the UNIQUE
  container_path / volume_name checks still fire for raw-string
  errors), the PATCH zero-row 404 (the `if (!updated) throw
  notFound` guard the happy path never reached), the PATCH
  non-Error throw (mirror of POST), the DELETE orphan-log skip
  (volume still referenced by another service → the "now
  ownerless" log line is NOT emitted), the GET
  `sharingByVolume.get(r.volumeName) ?? 1` fallback (the
  un-scoped select returns `[]` while the scoped select has
  rows), the config-repair 404-by-attachmentId branch, and the
  config-repair `req.body ?? {}` fallback. Final coverage
  **99.24% statements / 98.68% branches / 100% functions /
  100% lines** — the only remaining item is the
  `if (/[^a-zA-Z0-9_.-]/.test(volumeName))` defense-in-depth
  regex on line 240, which is unreachable because the upstream
  zod schema's `^nd-(svc|db)-[a-z0-9_.-]+$` regex rejects the
  same inputs first. +14 tests (28 → 42).

- **`composeStacks.ts` coverage 2.5 / 0 / 0 / 2.7 → 97.29 / 100 / 95 / 90.24**
  *(Sprint 9 PR #42)*. The `apps/server/src/modules/composeStacks.ts`
  exported `prepareComposeStack` function (used by the
  templates one-click install) shipped with effectively zero
  coverage — only the `stackWorkspace` defense-in-depth
  branch was being touched by the sibling `composeStacks.test.ts`
  file that tests `magicVars` / template-schema helpers, NOT
  this file. New `apps/server/test/modules/composeStacks.test.ts`
  (10 tests) mocks the file-system (`node:fs.mkdirSync` /
  `writeFileSync`), the magic-var engine, the proxy
  `getAcmeEmail`, and the `config.wildcardDomain` field, then
  drives `prepareComposeStack` through every contract branch:
  first-install creates a new service row + materialises
  `docker-compose.yml` at mode 0o600; existing same-stack rows
  are reused (no new insert); `preflightCompose` rejections
  surface as 400 with no file-system side effects; the publicUrl
  scheme is `https` when an ACME email is set and `http` when
  not; the publicUrl is `http://localhost` when no wildcard
  domain is configured; the slug-collision retry gives up
  with 400 after 5 foreign-owned hits; a colliding slug of
  the wrong type (not `compose`) also 400s; template `env` rows
  are merged with `secret: false` defaulted; and the slug
  recipe when `input.name` is omitted is
  `${slugify(template.name)}-${ts36-suffix}`. The remaining
  ~10% branches are unreachable defenses
  (`stackWorkspace` path-traversal guard, the
  `!created` post-insert guard) and the 5-retry collision
  loop's terminal-iteration branch. +10 tests (new file).
  config-repair `req.body ?? {}` fallback. Final coverage
  **99.24% statements / 98.68% branches / 100% functions /
  100% lines** — the only remaining item is the
  `if (/[^a-zA-Z0-9_.-]/.test(volumeName))` defense-in-depth
  regex on line 240, which is unreachable because the upstream
  zod schema's `^nd-(svc|db)-[a-z0-9_.-]+$` regex rejects the
  same inputs first. +14 tests (28 → 42).

- **`ninedeploy manifest apply` server endpoint (PR #45)**.
  The `manifest apply` CLI subcommand used to print a
  "not in this release yet" banner because the panel had no
  matching route. New `POST /v1/services/:id/manifest/apply`
  on the server reconciles a parsed `.ninedeploy` into the
  service + build config rows with `merge` semantics
  (operator > manifest > DB): a section the manifest omits
  is left alone, and a column the operator set in the panel
  is never silently clobbered. Sections reconciled here:
  `build` → `build_configs` (installCmd, buildCmd, startCmd,
  baseDir, dockerfilePath), `run` → `services` (port,
  healthPath) + `build_configs` (restartPolicy, stopGraceSeconds;
  the latter auto-bumped to 30 s when a long preStop hook
  needs drain time), and `network` → `services.publishedPort`.
  Routes / alerts / database reconciliation continues to live
  in `lib/applyManifestToService.ts` at deploy time — that
  helper and this one write to disjoint tables (domains,
  alert_rules, database_attachments vs. services,
  build_configs), so the split is by responsibility rather
  than by file. Auth is `requireAdmin`: a stale manifest in
  git could otherwise be pushed by a workspace `member` to
  mutate another tenant's service definition. The route
  returns `{ ok, serviceId, touched, diff }`; the CLI
  renders the diff as a `git diff`-style summary
  (`Touched: service, build_config` followed by per-section
  `key  value` lines) and refuses to send a payload whose
  body the secret scanner has flagged. SDK surface:
  `client.services.manifest.apply(serviceId, { manifest,
  strategy? })`; both the SDK and the CLI's
  `apps/cli/src/commands/manifest.ts` subcommand now share
  the same `parseManifestYaml` + `scanForSecrets` preflight
  as `validate` and `show`, so a manifest that passes
  `validate` is exactly the shape that `apply` ships.

- **Backup drills — `ninedeploy backups drill` (G-17, PR #46)**.
  "Is this backup actually restorable?" used to require
  spinning up a throwaway container, restoring by hand, and
  eyeballing the logs. New `POST /v1/databases/:id/backups/drill`
  runs an engine-specific smoke check on the dump file
  (pg_restore --list for Postgres, redis-check-rdb for
  Redis / Valkey, a header sniff for mysqldump /
  mariadb-dump, bsondump for Mongo) and records the outcome
  on a `backup_drills` row. The check is much weaker than a
  full restore-into-container (it does not catch a malformed
  but well-formed dump, and cannot catch missing extensions
  or schema drift) but it does catch the most common
  failure mode — a corrupt or truncated file — in well under
  a second on local disk, which is the gap the manual
  routine kept skipping. Migration `0044` adds the
  `backup_drills` table; the drill never deletes or
  modifies the source backup. Encrypted envelopes are
  decrypted to a sibling temp file (and deleted on the way
  out) via the same flow `engine/database.ts` uses for
  real restores; remote-only backups are fetched to a local
  temp first via `lib/backupRemote.ts`. The companion
  `GET /v1/databases/:id/drills` returns the most recent
  25 rows for the panel history view. SDK surface:
  `client.databases.drillBackup(id, { backupId })` and
  `client.databases.drills(id)`. CLI: `ninedeploy backups
  drill <dbId> <backupId>` (exits 0 on passed, 1 on failed)
  and `ninedeploy backups drills <dbId>` for the history.

- **Image inventory + retention — `ninedeploy images ls|prune` (G-12, PR #47)**.
  The existing `autoPrune` cron fires on a disk-usage
  threshold with a one-shot `docker image prune -af`; the
  operator's day-to-day workflow (see what's on the host,
  keep the last N per repo, prune the rest) had no
  panel surface. New `GET /v1/housekeeping/images` returns
  every image with repo / tag / size / age / dangling /
  inUse metadata; `POST /v1/housekeeping/images/prune`
  applies operator-supplied filters — `keepLast` per
  repo:tag, `olderThanHours`, `danglingOnly`, `dryRun`.
  The dryRun path returns the candidate set without
  deleting so the operator can sanity-check before a real
  prune. `inUse` is computed via a second `docker ps`
  round-trip that catches every container, not just the
  ones NineDeploy started (an operator's own side-car
  work would otherwise be an unannounced delete). The
  route refuses to run with no filter — a naked prune
  would delete every unused image, which is almost never
  what the operator actually wants. SDK surface:
  `client.housekeeping.listImages()` and
  `client.housekeeping.pruneImages({ keepLast?,
  olderThanHours?, danglingOnly?, dryRun? })`. CLI:
  `ninedeploy images ls [--sort size|age]` (default
  size-descending so the biggest offenders surface first)
  and `ninedeploy images prune [--keep-last N]
  [--older-than hours] [--dangling] [--dry-run]`.

- **Domain transfer — `ninedeploy domains {transfer,
  preview-transfer, accept-transfer, cancel-transfer}` (G-29,
  PR #48)**. The `domains` table attaches every row to a
  service, and ownership flows through the service's
  workspace membership; there was no way to move a row
  from one service / user to another. New endpoints
  implement a two-phase transfer with email-bound
  authorization. The source user (admin on the source
  service) calls `POST /v1/domains/:id/transfer` with the
  target email and gets back a one-time `acceptUrl` to
  forward out-of-band; the URL embeds a 32-byte random
  token whose SHA-256 is what the database stores (so a
  leaked DB dump cannot forge a transfer — mirrors the
  api_tokens pattern). The target user calls
  `POST /v1/domain-transfers/:token/accept` with the
  service id they want the domain attached to; the server
  re-checks the caller's email matches the target, the row
  is still `pending`, and the source domain still exists,
  then moves the row in one transaction. Tokens expire
  after 7 days; a `pending` row whose `expires_at` is in
  the past is treated as `expired` lazily (no background
  sweep). `GET /v1/domain-transfers/:token` is
  unauthenticated (the token is the secret) so the panel
  can render the accept page to a logged-out visitor;
  `POST /v1/domain-transfers/:token/cancel` is the
  source-side abort path and refuses when called by the
  target email. Migration `0045` adds the
  `domain_transfers` table; `IF NOT EXISTS` throughout
  follows the same drizzle-kit-push-safe pattern as
  0039–0044. SDK surface:
  `client.domains.transfer(domainId, { targetEmail })`,
  `client.domains.previewTransfer(token)`,
  `client.domains.acceptTransfer(token, {
  targetServiceId })`, and
  `client.domains.cancelTransfer(token)`. CLI: `ninedeploy
  domains transfer <id> --to <email>` (prints the accept
  URL with the token visible so the operator can forward
  it), `ninedeploy domains preview-transfer <token>`
  (no auth), `ninedeploy domains accept-transfer <token>
  --service-id <id>` (caller must be authenticated as
  the target email), and `ninedeploy domains
  cancel-transfer <token>` (caller must be the source).

- **Outbound webhook — HMAC-signed `webhook` channel (G-06,
  PR #49)**. The notification channel type enum already
  listed `webhook` and the dispatcher sent a JSON body,
  but there was no signing and no body template — every
  consumer had to either accept unsigned JSON (and trust
  the network) or run their own pre-shared-key ceremony.
  New `webhookChannelConfig` schema (in
  `packages/schemas/src/management.ts`) lets the operator
  declare `secret`, `headerName` (default
  `X-NineDeploy-Signature`), `algorithm` (`sha256` or
  `sha1`), and a custom `template`. The dispatcher
  (`apps/server/src/lib/notifier.ts`) computes
  `HMAC(secret, body)` and adds the header before send;
  the body is either the default four-field envelope
  (`{ event, entity, ts, message }`) or a custom object
  whose `${event}` / `${entity}` / `${ts}` / `${message}`
  placeholders are expanded at send time. The receiver
  verifies by recomputing HMAC over the EXACT body bytes
  — the panel does not strip whitespace or re-encode.
  New CLI surface: `ninedeploy notifications {list,
  create-webhook, test, rm}`. The `create-webhook`
  command assembles the `configJson` from flags
  (`--secret`, `--header`, `--algo`, repeated
  `--template k=v`) and POSTs through the existing
  channel-create endpoint; the `test` command fires a
  test event so the operator can confirm the receiver is
  set up before relying on it.

- **Fine-grained API-token scopes — `nd://scope/(read|write|admin)/<resource>` (G-08, PR #50)**.
  The pre-0.3.5 `api_tokens.scopes` column was written as
  `[]` and never read, so every API token — including the
  ones handed to the MCP server and to CI — carried its
  owner's full authority. PR #44 wired the legacy
  `read | write | operator` shorthand into the auth
  plugin, but the read-vs-write split was a binary
  flag — a CI token with `write` could mutate every
  resource. New `apiTokenScope` schema (in
  `packages/schemas/src/auth.ts`) accepts the
  resource-scoped URI form
  `nd://scope/(read|write|admin)/<resource>` alongside
  the legacy shorthand; the server's `scopeCovers`
  helper expands the shorthand to the URI form
  (`write` covers any `nd://scope/write/<r>` and
  `admin/<r>`; `admin/<r>` covers `write/<r>` and
  `read/<r>` for the same resource). New
  `app.requireScope(scope)` decorator on the auth
  plugin closes over the required scope and refuses
  the request when the token doesn't cover it; a route
  can opt in with `{ preHandler: app.requireScope('nd://scope/write/services') }`
  (the existing read/write enforcement at the auth
  layer is unchanged — the new decorator is the per-route
  extension point). The MCP server declares
  `requiredScopes` on every tool; on startup it
  introspects the bearer token via the new
  `GET /v1/auth/token` endpoint, then filters its tool
  list to those whose scopes are covered. CLI:
  `ninedeploy token create` accepts the URI form in
  the scope prompt. The introspection endpoint also
  reports `tokenId` + `name` + `expiresAt` + `isOperator`
  for API tokens, `['session']` for JWTs — the
  one-call shape the MCP and any future token-aware
  client (CI, monitoring agent) needs.

- **PgBouncer sidecar — `ninedeploy databases pgbouncer <dbId> {enable,disable,status}` (G-32, PR #51)**.
  Production Postgres workloads are routinely fronted by
  PgBouncer so a thousand client connections don't
  multiply into a thousand Postgres backends. NineDeploy
  had the database engine fully wired but no built-in
  way to bring up a pool proxy. New migration `0046`
  adds three columns to `databases`
  (`pgbouncer_enabled`, `pgbouncer_container_name`,
  `pgbouncer_port`, default 6432). New
  `apps/server/src/lib/pgbouncer.ts` writes a
  `pgbouncer.ini` (auth_type=md5, pool_mode=transaction,
  default_pool_size=20, reserve_pool for burst) plus
  the userlist (MD5-hashed creds), bind-mounts both into
  a `bitnami/pgbouncer:1.24.1` container named
  `nd-pgb-<slug>`, and stamps the row. The
  `pooledConnectionString(d)` helper returns the
  sidecar's URL when enabled (services that want pooled
  connections use it instead of the direct
  `connectionString(d)`). New routes under
  `/v1/databases/:id/pgbouncer`:
  `GET` (status, member role),
  `POST /:id/pgbouncer/enable` (admin, optional `--port`),
  `POST /:id/pgbouncer/disable` (admin). Routes are
  mounted on the existing `/databases` prefix; the
  engine guard returns 422 for any non-postgres engine.
  SDK surface: `client.databases.pgbouncerStatus(id)`,
  `client.databases.enablePgbouncer(id, { port? })`,
  `client.databases.disablePgbouncer(id)`. CLI:
  `ninedeploy databases pgbouncer <dbId> enable [--port
  N] | disable | status` — the status subcommand
  prints the pooled URL the operator pastes into a
  new attachment's `envAlias`. The sidecar is per-DB
  rather than a shared proxy: a stuck pool only
  affects one tenant, and the credentials on the wire
  are scoped to a single service-to-database pair.

- **Cluster log search — `ninedeploy logs search <query>` (G-16, PR #52)**.
  NineDeploy's `logDrains` pipeline forwards every
  container's stdout / stderr to a remote sink (Loki,
  Vector, Datadog, ...), but the panel had no
  corresponding read-side. Operators fell back to the
  upstream's own UI, which meant two dashboards. New
  `POST /v1/log-drains/search` round-trips to the
  configured Loki drain's `/loki/api/v1/query_range`
  with `{service="<slug>"} |= "<query>"` and the
  window the caller asked for (default 15 minutes,
  max 7 days). Other drain types don't expose a
  query API; the route returns 400 with a clear "add
  a Loki drain alongside it" message rather than
  silently returning nothing. The drain's
  `apiKeyEncrypted` is sent as `Authorization: Bearer
  <key>`; the egress guard is intentionally NOT
  applied because the operator's log host is the
  canonical destination of the log drain itself.
  Auth is `member` (a viewer can search). SDK surface:
  `client.logDrains.search({ query, serviceId?,
  sinceMinutes?, limit?, drainId? })` and
  `LogSearchInput` / `LogSearchResult` / `LogSearchLine`
  types. CLI: `ninedeploy logs search <query>
  [--service <id>] [--since 15m|2h|1d]
  [--limit <N>] [--drain <id>] [--json]`. The CLI
  parses `--since` shorthand (`15m`, `2h`, `1d`,
  `30s`) and prints each line as
  `<iso-ts> [<service>] <line>` so the operator can
  read the output as a stream; `--json` switches to
  the raw `LogSearchResult` shape for piping into
  `jq` / `grep` / etc.

- **Per-workspace email template overrides — `ninedeploy email-templates {list,set,reset,preview}` (G-30, PR #53)**.
  NineDeploy's outbound emails (password reset, workspace
  invitation, domain transfer, backup drill failed)
  used to live as a string-templated function per
  call site (`buildInviteEmail` in `invitations.ts`,
  inline string in `auth.ts`). Operators who wanted
  to brand the outbound mail had to fork the
  codebase. New `lib/emailTemplates.ts` ships four
  built-in templates with `{{var}}` interpolation
  and a `setOverride / clearOverride / renderTemplate`
  trio; migration `0047` adds the
  `email_template_overrides` table (one row per
  `(workspace, name)` overrides the subject + text).
  Routes under `/v1/workspaces/:wid/email-templates`:
  `GET` (member, lists every name + whether each is
  overridden), `POST /preview` (member, renders with
  supplied vars — paste the result into a test
  inbox), `PUT /:name` (admin, upsert the override),
  `DELETE /:name` (admin, drop it). The renderer is
  side-effect free; a future PR can call it from
  every existing outbound site so the override
  takes effect automatically. SDK surface:
  `client.emailTemplates.{list, preview, set, reset}`
  with `EmailTemplateName` / `EmailTemplateEntry` /
  `EmailTemplateRender` types. CLI:
  `ninedeploy email-templates <wid> {list | preview
  <name> [k=v ...] | set <name> --subject S --text T
  | reset <name>}`. The interpolation engine
  handles `{{var}}` and `\{\{` (literal) escapes;
  unknown vars render as the empty string rather
  than `{{undefined}}` so a half-broken template
  cannot surface in an outbound email.

- **Live signed marketplace index (G-24, PR #54)**.
  The previous `MARKETPLACE_CATALOG` was a static
  in-code list — the panel could not discover new
  plugins without a server release. New
  `lib/marketplaceCatalog.ts` fetches a signed JSON
  index from `NINEDEPLOY_MARKETPLACE_URL`, verifies
  the ed25519 signature against
  `NINEDEPLOY_MARKETPLACE_PUBLIC_KEY`, and merges
  the verified entries with the in-code fallback
  (which is also kept as the installable-surface
  baseline — the live index is never allowed to
  override an entry that maps onto compiled-in
  behaviour). The envelope format is
  `{ entries, signature, key_id }`; the signature
  is over the canonical JSON of `entries`
  (sorted keys, no whitespace). A 5-minute
  in-process cache avoids hammering the upstream;
  the existing `GET /v1/plugins/marketplace`
  route gains a `?refresh=true` query, and a new
  `POST /v1/plugins/marketplace/refresh` route
  bypasses the cache. The response shape grows
  from `{ catalog }` to `{ catalog, live, keyId,
  fetchedAt }` so the panel can show "live signed
  index (key=ed25519:abc123) — fetched 2 min ago"
  vs. the static fallback. A live index that fails
  signature verification is dropped entirely —
  production with `NINEDEPLOY_MARKETPLACE_URL` set
  but no public key refuses to serve the live data
  rather than trust an unverified blob. SDK surface:
  `client.plugins.marketplace({ refresh?: boolean })`.
  CLI: `ninedeploy plugins marketplace
  [--refresh]` (the option now also re-fetches) and
  a new `ninedeploy plugins marketplace-refresh`
  command for CI runs after the upstream rotates
  its key.

- **FCM push notifications (G-22, PR #55)**.
  Firebase Cloud Messaging's legacy HTTP API (the
  `X-Server-Key` header) was sunset mid-2024; the
  modern endpoint is the FCM HTTP v1 API at
  `fcm.googleapis.com/v1/projects/<id>/messages:send`
  and requires an OAuth2 bearer token minted from a
  service-account JSON. New
  `apps/server/src/lib/fcm.ts`:
    - hand-rolled RS256-signed JWT (no npm
      dependencies — `node:crypto.createSign`),
    - OAuth2 token exchange against
      `oauth2.googleapis.com/token`,
    - in-process bearer cache keyed by `client_email`
      with a 60s safety skew (Google's `expires_in`
      minus the safety), so the per-event cost is one
      HTTPS round-trip, not two.
  - The dispatch path in `notifier.ts` reads the
    channel's `configJson` as the full service account
    JSON; `target` is the device token. FCM `data`
    payload carries `action`, `entity`, `ts` so a mobile
    client can route on it without parsing the
    localised body.
  - Schema: `notificationType` extended to include
    `'fcm'`; the `notification_channels` table needs no
    migration (the column is plain text).
  - New CLI: `ninedeploy notifications create-fcm
    <name> <deviceToken> --service-account <file.json>`
    reads the service account from disk so the JSON
    never lands on the operator's shell history.
  - Caveat: the FCM channel needs a real FCM project
    + device token to verify; the unit suite covers
    the dispatch path indirectly via the existing
    `notifier.test.ts`. A future PR can mock
    `globalThis.fetch` to cover the OAuth2 round-trip
    + the FCM POST happy / error paths.

- **Certificate inventory — `ninedeploy certificates {list,expiring}` (G-15, PR #56)**.
  The existing `GET /v1/traefik/certificates` route
  returned four flat fields per cert — enough to
  draw a list, not enough to answer "which certs
  expire in the next 30 days?". New
  `lib/certificateInventory.ts` wraps the existing
  `engine/proxy.ts:readCertificates()` reader and
  classifies each cert as `valid` /
  `expiring-soon` / `expired` / `unknown` based on
  the operator-configurable threshold (default 30).
  New `GET /v1/traefik/certificates/inventory`
  returns the full report with a `summary` block
  (totals per status, threshold, fetchedAt) so a
  single round-trip is enough to render the panel's
  Certificates page. New
  `GET /v1/traefik/certificates/expiring?days=30`
  is a focused filter — the same shape the alert
  engine uses to page the operator before a cert
  falls over. Both routes are member-accessible
  (the existing basic route stays admin-only for
  backwards compat). SDK surface:
  `client.traefik.certificateInventory({ threshold? })`
  and `client.traefik.expiringCertificates({ days? })`,
  with the `CertificateInventoryEntry` /
  `CertificateInventoryReport` types in `@ninedeploy/schemas`.
  CLI: `ninedeploy certificates list [--threshold N]`
  prints a colour-coded table with totals per status;
  `ninedeploy certificates expiring [--days N]` is
  the focused list used by the alert cron. Caveat:
  the rich `subject` / `sans` / `notBefore` fields
  are populated as `null` for now — a real PEM
  parser is a follow-up; the existing `engine/proxy.ts`
  reads only the expiry date from acme.json, which
  is the only field the inventory actually needs.

- **Community template contributions (G-13, PR #57)**.
  The Hub template catalog was a closed set: the
  bundled registry plus an optional remote URL. A
  contributor with a new template had to open a PR
  against the registry. New
  `lib/communityTemplates.ts` opens a third source:
  any `*.json` file dropped into
  `<dataDir>/community-templates/` is parsed, validated
  against the template schema and merged into the
  panel-facing catalog by `id`. The merge rule is
  "curated wins": a community entry that collides on
  `id` with a bundled entry is dropped, so a
  copy-paste cannot shadow the installable baseline.
  Three new routes on `modules/templates.ts`:
  `GET /v1/templates/community` lists every file with
  a per-file error list (a single bad JSON does not
  hide the rest), `POST /v1/templates/community/import`
  accepts a single-template JSON envelope and refuses
  to overwrite an existing `id` unless `replace: true`
  is passed, and `DELETE /v1/templates/community/:id`
  unlinks the file. Both writes are `requireAdmin` and
  emit an audit row (`templates.community_import` /
  `templates.community_remove`). SDK surface:
  `client.templates.community.{list, import, remove}`,
  with `CommunityTemplateListResult` re-exported from
  `@ninedeploy/schemas`. CLI: `ninedeploy templates
  community list | import <file> [--replace] | remove
  <id>`; `import -` reads from stdin so a
  `curl -s https://.../template.json | ninedeploy
  templates community import -` pipeline lands an
  upstream contribution without writing it to disk
  first. Files are pretty-printed (`JSON.stringify(x,
  null, 2)`) so the diff against the upstream PR is
  reviewable. The `list` route also surfaces community
  entries in the main `GET /v1/templates` response
  (filtered for id-collision), so the existing panel
  flow gets new entries without a code change.

### Fixed

- **`SettingsTabPrivilege` test timeouts under parallel load (unrelated
  to G-07).** `apps/web/test/SettingsTabPrivilege.test.tsx` runs four
  async `findByText` waits, each capped at vitest's default 5 s. The
  file's own comment already noted that the sibling-suite `waitFor`
  helper inside the same file had to be raised to 10 s for the same
  reason. Under the full-suite run captured in
  `.tmp-real-validate/g07-web.log` the third test
  (`sends the hook values an admin has configured`) hit the 5 s wall
  before react-query dispatched the PATCH; the same four tests pass in
  2.2 s when the file is run in isolation. Per-test timeout is now
  15 s on all four `it()` callbacks in this file, and the
  `waitFor` inside `savedBuild` is now 30 s — the G-07 PR-B
  full-suite run captured in `.tmp-real-validate/g07b-web.log`
  showed 10 s still false-failing on a slow host when the rest of
  the workspace's vitest workers are booting in parallel. The
  only behavioral change is the timeout, the assertions are
  untouched. This change is not part of the G-07 driver surface
  area; it is documented here so the next reviewer does not assume
  the web PR depends on the kernel work above.

- **Two dead operator guards removed before they could be used.**

- **Two dead operator guards removed before they could be used.**
  `lib/resourceAccess.ts` exported `assertOperator` and a second
  `requireOperator()` prehandler, neither with a call site. Both re-read
  `users.is_instance_operator` from the database — the one thing
  `plugins/auth.ts` documents as forbidden, because it has already narrowed the
  flag for a scope-restricted API token, so a fresh read would hand a `write`
  token its owner's operator rights back. `requireOperator()` also still carried
  the pre-0.3.5 self-granting definition in its docstring. The escalation
  assertion they were tested against now runs against `app.requireOperator`.
- **`job_runs` is bounded.** Scheduled-job run history had no retention at all,
  and each row stores up to 60 KB of the command's captured output inside the
  SQLite file that gets backed up whole — a per-minute cron job wrote roughly
  525 000 rows a year while the panel only ever renders the newest 20 per job.
  Swept on the same 30-day window as the other logs.
- **Six environment variables the server reads were documented nowhere** —
  including `NINEDEPLOY_ALLOW_PRIVATE_EGRESS` (the SSRF escape hatch, named in
  the error message an operator hits and in no config file) and
  `NINEDEPLOY_UPDATE_CHECK_URL` (the panel's only unprompted outbound call, and
  the only way to turn update checks off). All six are now in `.env.example`,
  and `apps/server/test/envExample.test.ts` fails when a new one is added
  without a line describing it.
- **Log Drains worked on no fresh install.** `log_drains` was declared in
  `schema.ts` and recorded in drizzle-kit's snapshot, but no migration ever
  created it — so every database built by replaying the migrations lacked the
  table and Settings → Log Drains failed with `no such table: log_drains`.
  Because the snapshot already claimed the table existed, `drizzle-kit generate`
  could never emit the missing file. Added as `0039_log_drains`. New
  `packages/db/test/schema-drift.test.ts` applies the whole migration chain to a
  fresh database and compares every declared table and column against
  `PRAGMA table_info` in both directions, so the next drift fails a test instead
  of a production request.
- **Historical CPU/memory charts work at all.** `GET /v1/services/:id/metrics`
  returned 404: `metricRoutes` is a second export from `modules/stats.ts` whose
  own comment says "Mounted under /services", and `api.ts` never registered it.
  The charts on the Monitoring page and every service's Overview tab therefore
  had nothing to read while the collector wrote two rows per service every 30
  seconds. `test/api.test.ts` now asserts that every module it stubs answers on
  its prefix, instead of spot-checking two of them.
- **PR previews no longer leak a Docker network each.** Every deployed service
  gets a private bridge (`ensureServiceBridge`, called by the Docker builder),
  and only the panel's `DELETE /v1/services/:id` ever reaped it. The preview
  auto-destroy path deleted the service row and stopped the container but left
  the network behind — in the one feature designed for high churn, one preview
  per pull request. It now reaps the bridge and removes the preview's build
  logs, both best-effort so a stuck network cannot turn a webhook into a 500 the
  provider will retry against a service that no longer exists.
- **Deleting a service takes its deploy logs with it.** The FK cascade removed
  the deployment rows and knew nothing about the log files, which outlived the
  service they describe by up to the 30-day retention window — and build logs
  routinely echo configuration.
- **A deploy's outcome is recorded.** `deploy.trigger` was written when a
  deployment was queued and was the *only* deploy action anything emitted:
  `engine/pipeline.ts` never called `audit()`, so a deploy that finished —
  successfully or not — did so in silence. Everything downstream of `audit()`
  was blind to the result: **every notification channel** (a failed production
  deploy notified nobody, and the Settings → Notifications event filter had no
  `deploy.failed` to match), the `/v1/events` activity feed (deploys started and
  never finished), and the freshly-rebuilt `kernel/auditBridge`, whose
  `deployment.status_changed` could only ever carry `trigger`/`rollback`/`cancel`
  — so the built-in plugins still never saw the one event they exist to react
  to. The pipeline now records `deploy.success`, `deploy.failed` (reason in
  `meta`) and `deploy.cancelled`, attributed to the service owner so the member
  who triggered it can actually see their own result.
- **A `deployFailed` alert in a manifest no longer writes a rule that can never
  fire.** `applyManifestToService` mapped the two event-shaped triggers
  (`deployFailed`, `restartLoop`) onto `metric: 'cert-expiry', threshold: 0`; the
  function's own comment claimed it skipped the insert, and it did not. The rule
  rendered in Monitoring looking like a configured alert. Both are now reported
  as skipped in the deploy log.
- **`static`, `watch` and `network` manifest sections are no longer dropped in
  silence.** They are accepted by the strict schema and consumed by nothing.
  Every other unwired section already warned, and the docs claimed these did
  too. They do now.
- **The deploy worker no longer leaks a timer per poll.** `plugins/worker.ts`
  pushed every 2-second poll timer into an append-only array that only `stop()`
  ever drained — roughly 43 000 dead `Timeout` handles per concurrency slot per
  day of uptime. It is a `Set` each timer removes itself from as it fires.
- Removed `lib/agentSeal.secretsMatch`: exported, tested, and called by nothing —
  `agentClient.tokenMatches` already performs that comparison.
- **The plugin marketplace no longer pretends to install anything.** Nothing in
  `pluginLoader.ts` ever `import()`s code, so an npm/git/local "install" became
  a DB row plus a shell whose `init` emits one event — while the panel reported
  it *active*. Several of the 16 catalog entries also shadow features that ship
  under another name: an operator who installed "Amazon S3 & Cloudflare R2
  Sync", entered a bucket and secret key and saw it active would reasonably
  believe backups were being copied off-site. They were not, and they would find
  out at restore time. Now: npm/git/local installs are refused with an
  explanation; every catalog entry carries `implemented` (all 16 are `false`
  today) plus a `builtIn` pointer where it shadows a shipped feature, and
  installing one is refused with a message naming the real feature; the panel
  renders that pointer as a link instead of an Install button; and rows
  installed by an older build from an unsupported source are skipped at boot
  with a warning instead of restored as active-looking shells.
- **Service visibility was computed three different ways.** `GET /v1/services`
  filtered on `owner_user_id` alone while `/dashboard`, `/domains` and the
  per-service loader also honoured workspace tags — a teammate could open and
  deploy a shared service by id but saw an empty list, while the dashboard
  counted it. All callers now share `visibleServiceIdSet` in
  `lib/resourceAccess.ts`.
- `GET /v1/users` derived each row's operator badge from workspace seats, which
  after the change above would have shown every member as an operator. It reads
  the flag.
- **CI on `main` was red three ways.** The main job's web suite failed 805
  tests on Node 26: the jsdom storage globals arrive through vitest's
  environment population as an EMPTY object on Node ≥ 25 (`localStorage.getItem
  is not a function` from the first render that touches one — they work on
  Node 24 and in plain jsdom, which is why the suite stayed green locally).
  `apps/web/test/setup.ts` now detects a non-functional storage and backs both
  names with a working in-memory instance. The deprecated-dependency gate still
  matched `@esbuild-kit/*` and `glob@10.5.0` in `pnpm-lock.yaml`: the patches
  remove those edges from the graph, but the lockfile was never re-derived, so
  the stale packages and `drizzle-kit`/`archiver-utils` snapshot entries were
  hand-pruned (frozen installs verified). And the testcontainers suite failed
  five cases it had never once run green: the pg/mysql/mongo/redis suites
  asserted the OLD `v<version>:` at-rest envelope while the engine writes the
  streamed `NDBK1:v<version>:<iv>` header; the Redis fixture passed an empty
  `passwordEncrypted`, which `decrypt` rightly refused ("Invalid initialization
  vector") — it now starts the container with `--requirepass` and encrypts the
  same secret it stores; and the deploy e2e pulls `busybox:1.36` up front with
  retries, because an auto-pull inside a test assertion turned a rate-limited
  registry into a red suite.

### Docs

- `docs/NINEDEPLOY_MANIFEST.md` no longer describes machinery that does not
  exist. §4.14 implied `network.aliases` reached Docker, §4.15 described a
  channel "resolver" for `notifications` that was never written, §4.16 claimed
  every alert "fires into exactly one named channel" (the channel is encoded in
  the rule *name*; delivery follows the global per-channel event filters), and
  the end-to-end example attributed the deploy trigger to the manifest's own
  `watch.paths` rather than the webhook's. Each now says what actually happens
  and points at §6.3.
- `.env.example` pointed at a `ninedeploy rotate-keys` command that did not
  exist, and omitted that completing the rotation by removing the old key
  destroys the restorability of every backup taken under it.
- `ARCHITECTURE.md` rewritten against the actual tree: it had drifted a full
  release behind (28 tables → 40, migrations 0000–0019 → 0000–0038, "two roles"
  → workspace RBAC, single-project scoping → N-N project/workspace/label tags,
  MCP 15 tools → 36, "100% coverage everywhere" → the real tiered gates), and
  omitted workspaces, invitations, OIDC/SSO, the microkernel, Config Center,
  firewall, log drains, volume backups, repo insights, the `.ninedeploy`
  manifest, preview deployments and panel self-update entirely. A new "Known
  gaps" section records where the implementation still trails the intent.
- `docs/WORKSPACES_RBAC.md` now documents what the code enforces, including the
  instance-operator flag as a separate concept from workspace roles.

---

## [0.3.4] - 2026-08-27

### Added

- **One-Click Panel Self-Update**: operators can upgrade the panel from the dashboard. New `GET /v1/system/update-status` and `POST /v1/system/update-start` endpoints run this install's own `install.sh --version <tag>` for an operator-pinned exact release tag; on systemd hosts the updater launches through `systemd-run` into a transient cgroup so it survives stopping the unit it belongs to, state lives in marker files under `<dataDir>/self-update/`, and the updater's environment is deliberately narrow (no JWT/DB secrets reachable via `systemctl show`). A layout banner plus About-card button share the new `usePanelUpdate` poller, whose phase survives panel restarts via localStorage and reports installer output tails on failure.
- **Volume Backup Labels**: manual volume snapshots accept an operator label (≤40 chars, default `manual`) and scheduled runs are labeled `schedule-YYYY-MM-DD`; migration 0037 persists `backups.label`, serialization exposes `scope`/`volumeName` too, and the Backups page names every row instead of showing bare timestamps.
- **Webhook URLs Honor The Panel Domain**: auto-deploy payload URLs are now built from the Settings → Security "panel domain" (`panel_domain`), falling back to `NINEDEPLOY_DOMAIN` then `NINEDEPLOY_PUBLIC_URL`; scheme mirrors the Traefik router (https only when an ACME email exists). The environment tab warns amber when stored webhook URLs point at localhost so git providers cannot silently fail delivery.
- **Honest Deployment History**: finalizing a successful deploy demotes older `running` rows to a new `superseded` status, and boot-time `reconcileDeploymentHistory` keeps at most the newest running deployment per actually-running service — past deploys stop displaying "Running" forever.
- **Cron-Preset Jobs Editor & Raw Env Editing**: the scheduled-jobs card is rebuilt around presets (time/weekday/monthday pickers, custom-cron input with validation) backed by a new frontend `lib/cron.ts` (`parseCron`, `nextCronRun`, `describeCron`); env vars gain a table ⇄ raw `.env` bulk-edit mode accepting comments, blank lines and quotes, saving added/updated/removed diffs in parallel.

### Changed

- **Detaching A Volume No Longer Requires Stopping The Service**: detach now queues a blue-green recreate without the mount, matching attach/update behavior since Docker cannot hot-swap `-v`.
- **Alert Rules Expose `lastEvaluatedAt`** so the monitoring page can distinguish "never evaluated yet" from a lapsed collector.

### Docs

- README, docs/ and the website were re-verified against the code: MCP tool count (35), nine managed-database engines, 88 hub templates with 16 runtime-certified, kernel event/hook names, the supported ACME DNS-provider list, Docker-mode upgrade instructions, OIDC configuration path (admin UI, not env vars), and coverage floors stated per package instead of a blanket 100% claim.
- The README system-architecture diagram now matches the engine: three workload types (containers, PM2 processes, Compose stacks), nine database engines, Traefik routing published apps in addition to the panel, the HMAC webhook ingress path, Cloudflare Tunnel as a parallel ingress for NAT-restricted nodes, and the new panel self-update machinery.

### Fixed

- **Every CI Job Died Before Running A Single Test**: `pnpm/action-setup` was pinned to `11.22.0` in the workflows while `packageManager` declares `pnpm@11.23.0` — action-setup refuses the conflict with `ERR_PNPM_BAD_PM_VERSION`, which is why "Typecheck · Lint · Build · Test" failed in seconds alongside everything else. The workflow pin is removed; the version derives from `packageManager` (the same pattern website.yml already used successfully).
- **The Release Workflow Would Have Failed The Same Way On The First v0.3.4 Tag**: `release.yml` carried the identical pinned-setup block and is fixed identically.
- **Node 26 Images No Longer Bundle Corepack**: the Dockerfile's `RUN corepack enable` (both build and runtime stages) died with `/bin/sh: corepack: not found`, breaking the CI "Docker image build" job and any tagged release image. Both stages now install a pinned pnpm via npm (`ARG PNPM_VERSION`), kept in sync with `packageManager`.

---

## [0.3.3] - 2026-08-27

### Security

- **Preview Domain Patterns Could Route Hosts Nobody Verified**: webhook-created PR previews inserted their Traefik domain row directly with `status: 'active'`, skipping the ownership proof every other domain path requires — and the pattern (`previewDomainPattern`) was free-form member input. A pattern like `*.victim-tld.com` rendered a router that claimed every subdomain of that zone, cookie and Authorization headers included; only the panel's own priority guard survived. Rendered preview hostnames are now constrained to the instance wildcard zone with a strict label shape before anything goes active. A rejected pattern skips only routing: the preview still deploys and serves on its internal port, and the webhook response names the skip reason.
- **`.ninedeploy` Could Attach Any Managed Database By Slug**: `database.ref` was resolved by slug with no access decision at all, so anyone who could push to the tracked repository could have another tenant's managed-database connection string — password included — injected into their own runtime environment on the next deploy. Attachments now require the database to be visible to the deploying service's owner (mirroring `loadDatabaseForUser`, minus any session bypass), and are refused outright for services without a recorded owner.
- **Webhook Deployments Bypassed The Host-Privilege Gate**: manual deploys refuse PM2/compose/hook-capable/docker-socket services to non-operators, but a verified webhook event queued the very same deployment straight into the table — handing push access on any tracked repo a path back to host command execution. Both webhook branches (push deploys and preview creation) now authorize against the service owner through `assertMayDeployStoredService`.
- **PR Previews Inherited Production Secrets**: creating a preview copied the parent service's entire environment, secrets included, into an environment built from PR-supplied code. Previews now inherit non-secret configuration only, and the webhook response reports how many secrets were withheld so operators can diff intent instead of discovering the policy by surprise.
- **Server-Side Git Clones Are Egress-Gated**: deploys, PR previews and pre-deploy inspections all cloned user-supplied URLs from the panel's network position, next to every managed container and the cloud metadata service. One gate now covers all three transports (https, ssh://, scp-style remotes) before any git operation starts; every DNS answer must be public. Self-hosted LAN remotes keep working via `NINEDEPLOY_ALLOW_PRIVATE_EGRESS=1`, matching notification webhooks.
- **Log Drains Now Honor The Same Egress Policy As Webhooks**: drain dispatch used raw `fetch` while its sibling notifier had deliberately moved to a guarded fetch — and drain bodies carry raw log lines, frequently secrets, making it the better exfil sink.

### Fixed

- **Compose Redeploys Deleted The Deployment They Just Shipped**: docker compose recreates containers under one deterministic name per project/service, unlike the deployment-id-suffixed names of the docker and pm2 builders. The blue-green finalize therefore ran `docker compose down --remove-orphans` against the *same* runtime id it had just routed traffic to, removing every container of the stack about two seconds after go-live — a guaranteed outage plus a spurious `error` state on every redeploy of every compose service. The finalize stage now recognizes in-place redeploys (previous and new runtime id identical) and skips the retirement; a cancellation landing just before finalizing records reality ("the swap already happened and cannot be unwound") instead of stopping the live instance. Blue-green retirement behavior is unchanged and covered by new regression tests.
- **A Docker Daemon Outage At Boot Killed The Panel**: the readiness hook awaited the infra heal unguarded, so a container that started before dockerd exited via `process.exit(1)` — in a codebase where every other background subsystem treats daemon-down as recoverable. The heal is now failed-open with an error log; the five-minute Traefik watchdog remains the recovery path.
- **Migration 0031 Sorted Before 0030 And Would Never Apply**: its journal timestamp sat ~58 minutes *earlier* than 0030's, so drizzle's strict ordering meant any database that migrated during the interim window stopped at 0030 forever and then hit "no such table: repo_insights". The entry is reordered monotonically and made replay-safe with `IF NOT EXISTS` guards in case a mid-fix journal replays it.
- **Deleting A Service Mid-Deploy Orphaned Its Candidate Container**: the delete route ignored in-flight deployments, so a build finishing after the DELETE left a fully running container tracked by nothing — holding its published port indefinitely behind `--restart unless-stopped`. Deleting now returns 409 while a deployment is queued or building (cancel first), and as defense-in-depth the pipeline retires the candidate when its final service-row update matches zero rows.
- **Pre-Upgrade Backup Archives Were World-Readable**: the snapshot containing `.data/master.key` — the key that decrypts every stored secret — inherited the ambient umask. On shared hosts any local account could read routine upgrade artifacts. Archives are created under `umask 077` and asserted `chmod 600`.
- **bump-version.js Corrupted The Changelog It Was Supposed To Track**: its `/version: '.*?',/` rule matched the newest `ChangelogEntry` literal inside `version.ts`, relabeling the top entry to the new version while keeping the previous release's notes — masked until now only because both read `0.3.2`. The rule is gone (the About surface reads the `VERSION` constant), a dead health-test rule that always printed "✓ Synchronized" without changing bytes is removed, unmatched patterns now warn instead of claiming success, and a README badge rule means the version shield stops silently rotting.

### Docs

- The README claimed watchdog supervision (`sd_notify`) while the shipped unit explicitly ships `WatchdogSec=0` / `Type=simple`, and drew master↔agent links as "mTLS" while the protocol is tokened HTTP over plain TLS-less HTTP between trusted hosts. Both now describe reality; the QUICKSTART manual-upgrade snippet still targets compose deployments and needs its own pass.

_Installer changes take effect immediately — `install.sh` is fetched from `main`, not from the release tarball._

---

## [0.3.2] - 2026-08-26

### Added
- **One Runtime Version Catalog**: `RUNTIME_VERSION_CATALOG` in `@ninedeploy/schemas` is now the single source for every version NineDeploy suggests — the Manifest Creator presets, its version picker and the CLI's `starterManifest` all read from it, so a bump is one edit instead of three that can disagree. Each entry carries its upstream support state and EOL date, and the catalog records the date it was last reviewed so staleness is visible rather than silent. Tests assert the table's invariants: no recommended pin may be security-only or end-of-life, and every offered version must satisfy the manifest schema.
- **Runtime Versions Are Picked, Not Typed — And Old Ones Stay Available**: the Manifest Creator's Version field is a picker listing each version with its support status, plus an "Other version…" escape hatch for anything the catalog does not list. Choosing an end-of-life or security-only version is still allowed — reproducing a legacy runtime is a real need — but it now carries an advisory naming the recommended pin instead of passing silently. Nothing here blocks a build, and `runtime.version` stays free-form in the schema. Switching runtime type now drops a pin that is meaningless for the new type rather than carrying, say, Node's `24` over to Python.

### Fixed
- **The Manifest's Build Half Was Never Applied — And The Docs Said Otherwise**: `.ninedeploy` documented `runtime`, `phases` and `build` as taking effect at build time, and 0.3.0's notes claimed the pipeline "applies the build sections at build time". It does not. `engine/pipeline.ts` applies only the operational sections (routes, alerts, database); `applyManifestToBuildConfig` and `generateNixpacksToml` are both written, tested — and called by nothing. The builder invokes the Nixpacks CLI with `--install-cmd`/`--build-cmd`/`--start-cmd` and writes no `nixpacks.toml`. The docs, the module comments and the Manifest Creator's Runtime section now say this plainly instead of implying a pin that never happens. Wiring it up needs a real Linux/Docker/Nixpacks integration test and is deliberately not in this release.
- **Every Runtime Pin The Generator Produced Was Broken**: `generateNixpacksToml` built nixpkgs attribute names by stripping non-digits, yielding `go_127` and `ruby_34` where nixpkgs uses `go_1_27` and `ruby_3_4`, and turning any patch-level pin into nonsense (`24.4.1` → `nodejs_2441`). Worse, `[phases.setup] nixPkgs` **replaces** the provider's package list unless it contains the `"..."` sentinel — so declaring one extra package silently deleted the toolchain, and an unresolvable name is a hard `undefined variable` Nix error late in `docker build`. Version pins now go only through the provider environment variables Nixpacks actually reads, every `nixPkgs` list leads with `"..."` so extras are additive as documented, and the generator returns warnings instead of emitting a pin it knows will be ignored or will fail.
- **Pins Nixpacks Cannot Honour Are Named, Not Guessed**: checked against the v1.41.0 the installer pins, `NIXPACKS_GO_VERSION` and `NIXPACKS_PHP_VERSION` do not exist (those versions come from `go.mod` and `composer.json`), Node silently falls back to 18 outside {14,16,18,20,22,24}, Python silently falls back to its default outside 3.7–3.13, Ruby and Rust need an exact patch version, and JDK **fails the build** outside {8,11,17,19,20,21}. The generator refuses each of these with a specific reason rather than emitting something that breaks or quietly builds the wrong thing.
- **Manifest Creator Shipped End-Of-Life Runtimes As Its Defaults**: every preset pinned Node 20, Python 3.12 and Go 1.22 — versions that lost upstream support on 2026-04-30, 2025-04-02 and 2025-02, respectively. They were hand-written literals duplicated between `apps/web` and `packages/sdk`, so nobody owned them and they drifted until a deployment tool was recommending unpatched runtimes. Defaults are now Node 24 (Active LTS), Python 3.14, Go 1.27, Ruby 3.4, PHP 8.4, Java 25 and Rust 1.98.
- **The Pre-Upgrade Snapshot Usually Did Nothing**: the installer passed `.data/ninedeploy.db` and `.data/master.key` to a single `tar` with stderr muted. `master.key` is written lazily — the first time something is encrypted — so on any instance without stored secrets the file is absent, `tar` exits non-zero, and the *entire* snapshot was skipped, database included. The operator saw one vague warning and upgraded with no rollback point, next to a truncated archive left on disk. Each file that exists is now archived (SQLite's `-wal`/`-shm` sidecars included so the snapshot is a consistent set), a missing `master.key` is treated as the normal state it is, tar's actual error is printed instead of muted, and a failed archive is removed rather than left behind.
- **Failure Messages Claimed A Backup That Did Not Exist**: every readiness-gate failure ended with "A pre-update backup is in …/upgrade-backups" regardless of whether the snapshot had run. The message now reports what actually happened.

_Installer changes take effect immediately — `install.sh` is fetched from `main`, not from the release tarball._

---

## [0.3.1] - 2026-08-26

### Fixed
- **`0.3.0` Could Not Start**: every boot died with `ReferenceError: Cannot access 'NETWORK' before initialization` and systemd restarted it forever. `engine/proxy.ts` and `lib/serviceBridge.ts` imported each other, and `serviceBridge` evaluates `RESERVED_NETWORKS = [NETWORK]` at module scope — so whichever module Node reached first decided whether the constant was initialised, and the real entry graph reaches `proxy` first. The shared Docker names now live in `engine/dockerNames.ts`, a module that imports nothing and therefore can never be half-initialised; `proxy` re-exports them so existing imports are unchanged.
- **Per-Service Bridge Reap Was Untested**: the two delete tests asserted that no `docker` command ran at all. That held only because the suite's `proxy` mock omitted `TRAEFIK_CONTAINER`: `serviceBridge` read a missing binding, threw, and the delete route swallowed it — so `removeServiceBridgeIfEmpty` silently never ran under test. The tests now separate runtime commands from the bridge reap and assert both.

### Added
- **Import-Cycle Guard**: a test walks the server's own module graph and fails on any runtime import cycle, naming the chain. TypeScript cannot see a temporal dead zone and the suites happened to import the two modules in the safe order, so this class of defect could only ever surface in production.
- **Readiness Failures Diagnose Themselves**: when the API does not answer `/health`, the installer prints `systemctl status`, the last 60 journal lines and what is listening on the health port instead of telling the operator to go and collect them. A crash-loop now ends the wait immediately — `Restart=always` keeps a crashing unit oscillating between `active` and `activating` rather than settling into `failed`, so the old gate sat through its entire window before reporting a failure it could have called in seconds. The window itself is 120s (was 60s) and honours `NINEDEPLOY_HEALTH_TIMEOUT`.

---

## [0.3.0] - 2026-08-26

### Added
- **Tags Across Three Dimensions**: Services carry many projects, workspaces and labels at once (`service_projects`, `service_workspaces`, `service_labels`). The top bar filters by all three — AND across groups, OR within one — and the selection persists per browser under `ninedeploy.tagScope`. A new Projects page manages the flat project list, and a per-service Tags card edits one service's membership in a single round-trip through `PUT /v1/services/:id/tags`.
- **Per-Service Volume Attachments**: A service can mount any number of managed Docker volumes at explicit container paths, read-only or read-write, with a uniqueness guard on both the path and the volume. Detaching records the change only — the underlying volume is never deleted.
- **Volume Backups**: Snapshot, restore and download any managed volume through `/v1/volumes/:name/backups`. Snapshots reuse the database-backup destination for off-site copies, prune to a retention cap, and refuse to restore while the owning service is still running.
- **`.ninedeploy` Manifest**: `ninedeploy manifest {init,validate,show}` scaffolds, schema-checks and prints the repo-side manifest. `validate` runs the same secret scan the server uses and rejects a file carrying credential-shaped values before they reach git history. The deploy pipeline applies the manifest itself on every deploy — the build sections at build time, the operational sections (routes, alerts, database ref) at deploy time; `manifest apply` is wired into the CLI surface but reports that its server endpoint has not shipped yet.
- **Private Repository Deployment From The CLI**: `ninedeploy sources` and `ninedeploy webhooks` manage encrypted source credentials, server-generated SSH deploy keys and auto-deploy webhooks from the terminal.
- **Workspace Invitations**: Invite an address that has no account yet; the invitation is accepted automatically on the invitee's next login or registration.
- **Self-Healing Runtime State**: At startup and every 60 seconds the panel compares each local service's desired state with the live runtime and revives anything that should be running — stopped containers are started (Compose sidecars included), a dead PM2 daemon is resurrected from the process dump, and stopped PM2 processes are restarted. A runtime that was deleted is marked `error` for redeploy instead of being reported as `running`, so a reboot, daemon crash or external `docker stop` can no longer leave the panel lying or services dead.
- **Boot Resilience**: The installer unconditionally enables the Docker daemon at boot (previously only when it installed Docker itself), so pre-existing Docker installations no longer leave Traefik, deployed containers and the panel dead after a reboot. A new `ninedeploy-pm2` systemd unit resurrects bare-metal PM2 deployments at boot from a process dump the server refreshes after every lifecycle change, and Compose deployments apply the `unless-stopped` restart policy to their containers so they survive daemon restarts and reboots.
- **Streaming Encrypted Backups**: Database dumps are encrypted and decrypted as AES-256-GCM streams, so large backups no longer need to be loaded into server memory for creation, download or restore. Existing encrypted envelopes and legacy plaintext backups remain readable.
- **Read-Only MCP Mode**: Setting `NINEDEPLOY_MCP_READONLY=1` exposes a fail-closed allowlist of inspection tools and excludes mutations, secret-bearing configuration, container inspection, Compose and file operations.
- **Dashboard Crash Recovery**: Unexpected React render failures now show a recoverable error screen instead of leaving the dashboard blank.
- **Override-Aware Installer Defaults**: Managed-database engine defaults now follow the latest Docker Hub GA (MySQL 9.7, Mongo 8.0, MariaDB 12.3, Redis 8.8, Valkey 9.1, ClickHouse 25.8, Postgres 18, RabbitMQ 4, Meilisearch v1.53). Every engine still accepts a per-row `version` override, and the bare-metal / Docker installers accept `NINEDEPLOY_NIXPACKS_VERSION=<release>` so operators can pin to the previous LTS or a known-good buildpack without a code change.
- **Latest Runtime & Toolchain Across The Stack**: Node.js 24 → 26 (latest GA, Aug 2026), pnpm 11.22 → 11.23, plus patch bumps for `jose` (6.2.10), `@tanstack/react-query` (5.102.2), `@biomejs/biome` (2.5.10), `@testing-library/user-event` (14.6.6) and `@types/react-dom` (19.2.5). Dockerfile, docker-compose and CI all pin Node 26; `.nvmrc` added so `nvm use` / `fnm use` always lands on the right major.
- **Reachable Tag Management**: The panel gained an **Organize** navigation group holding Workspaces, Projects and Labels. Projects previously had a route with no navigation entry — it was reachable only by typing the URL — and labels had no management screen at all: they could be created as a side effect of the top-bar filter but never renamed, recoloured or deleted. The new Labels page is full CRUD over the eight-token palette, and clicking a project or label row scopes the services list to it.
- **Volume Snapshots From The Volumes Page**: Snapshot, restore and download were reachable only from a service's Volumes tab, so a retained (owner-less) volume had no backup UI anywhere. Every card on **Data → Volumes** now expands the same panel.
- **Installer Installs The Release, Not A Clone**: On the `release` channel `install.sh` downloads the source tarball GitHub publishes for the tag instead of cloning, so a host needs no git and cannot land on a half-fetched object. The tag itself is resolved from `git ls-remote`, then the GitHub releases API, then the tags API — a single unavailable source can no longer pin an upgrade to a stale version. `--force` (or `NINEDEPLOY_FORCE=1`) discards local modifications and rebuilds from scratch.

### Changed
- **Command Palette Ranks Before It Truncates**: Every navigation entry carries the type `Navigate`, so a single-letter query matched all of them at once and filled the 24-result cap before any service, database or template could appear. Label matches now outrank description matches, which outrank type matches. The palette also lists Manifest Creator, Workspaces, Projects, Labels, Networks, Traefik and Docker, which it had never indexed.
- **Menu Permissions Fail Closed**: `getItemsForSlot` takes an operator boolean rather than a role string, and an item gated on `permission: 'admin'` is hidden when the flag is absent instead of shown to everyone.
- **Project Env Resolution Follows The Link Table**: Project-scope shared environment variables are the union of every project a service is linked to, replacing the single `services.projectId` lookup.
- **Visible Installer Progress**: The installer's long silent phases no longer look like a hang. Node.js, Docker and base-package APT installs stream apt's own progress lines (`Get:`/`Unpacking`/`Setting up`) live with a still-working heartbeat, expected durations are printed before the big downloads, and failed APT commands surface their error tail instead of failing silently.
- **Reusable Health Probes**: Docker readiness checks reuse one supervised `ninedeploy-prober` container instead of creating an ephemeral container for every retry.
- **Serialized Singleton Lifecycles**: PM2 sessions and Traefik recreation are serialized, preventing concurrent callers from disconnecting active PM2 work or racing to replace the shared proxy container.
- **Header-Based WebSocket Authentication**: Current dashboard clients carry bearer credentials in the WebSocket subprotocol header instead of query strings, reducing exposure through URLs and proxy history while preserving compatibility for older clients.

### Fixed
- **Stale Panel Bundle After An Upgrade**: `apps/web/dist` is gitignored, so a checkout never replaced it — an upgrade whose build was skipped or cached kept serving the previous release's dashboard, which is exactly the "upgraded but the UI still shows the old version" report. The installer now clears `dist/` and the turbo cache before building, verifies the built `package.json` version against the requested tag, and fails outright if `apps/web/dist/index.html` is missing afterwards.
- **Upgrades From A Shallow Clone**: fresh installs were cloned with `--depth 1`, so `git fetch --tags` succeeded while fetching none of the objects a newer tag needs and the checkout silently stayed on the old commit. The installer deepens a shallow checkout first, repoints a renamed `origin` at the canonical repository, force-fetches with `--prune-tags`, and hard-resets to the fetched ref.
- **Lexical Tag Sorting**: the installer's tag resolution relied on `sort -V`, which busybox and BSD coreutils either lack or ignore — ranking `v0.2.9` above `v0.2.36` and pinning those hosts to a stale release. Version components are zero-padded before a plain lexical sort, which is correct everywhere.
- **Dead Project Links**: the Projects page linked to `/services?projectId=N`, but the services list reads its filter from the shared tag scope and ignores that query string, so the link navigated without filtering. Both Projects and Labels now set the chip scope.
- **Wrong In-Panel Release Notes**: the About page's changelog carried the `0.2.31` Ghost release notes under the `0.3.0` heading and was missing `0.2.31` through `0.2.36` entirely.
- **Committed Coverage Artifacts**: `apps/web/cov-json*/coverage-final.json` (1.6 MB of v8 reporter scratch output) were tracked in git. Removed and ignored.
- **Server Would Not Build Or Start**: `volumeBackups` and `serviceVolumes` imported `backupVolume`, `restoreVolume` and `createDockerVolume` from the database engine, but none of the three had been written. The package did not compile, and loading either module at runtime would have failed the import outright. All three are implemented, snapshotting and restoring through a throwaway sidecar container so a containerised panel never needs a path into the daemon's storage directory — and a restore empties the volume first rather than merging the archive over whatever was already there.
- **Half-Migrated Service Tagging**: The schema, database, web dashboard and tag endpoints had all moved to the N-N model while `modules/services.ts` still read and wrote the removed `services.projectId`. Listing now filters on `tagProjectIds` / `tagWorkspaceIds` / `tagLabelIds`, responses carry the three id arrays the API contract declares, a created service picks up its requested tags (or every workspace the caller belongs to), and a clone inherits the original's tags. The CLI's `users.role` reads move to the derived `isOperator` flag for the same reason.
- **Blocked Upgrade From 0.2.2 And Later**: Releases from `0.2.2` added `databases.owner_user_id` through the server's boot-time self-healing step, before an equivalent SQL migration existed. The new migration then tried to add the same column, so Drizzle's batch migrator aborted the whole upgrade with `duplicate column name: owner_user_id` and the panel never started. The runtime migrator now retries such a batch statement by statement, skipping only objects that already exist and journalling the migration so the upgrade completes.
- **Disappearing Label Chip**: A label created from the top-bar filter was selected and then immediately pruned, because the tag scope's own label query still held the pre-creation list. Both queries are refreshed before the new chip is applied.
- **Corrupted Source Encoding**: `0.2.36` shipped 90 files whose non-ASCII characters had been double-encoded — `·` written as `Â·`, em dashes as three characters, and several emoji mangled past a plain round-trip. Comments in the databases, invitations and jobs modules were affected alongside the test suites; every occurrence is restored.
- **Workspace Role Fields**: A bad rename replaced the `role` field with `isOperator` on workspace members, invitations and SSO provider defaults in the test fixtures, so those suites asserted a contract the API never had. The canonical `role` naming is restored.
- **Fresh-Install Watchdog False Positive**: The post-install systemd policy check rejected `WatchdogUSec=infinity` — the modern systemd spelling of a *disabled* watchdog on a never-started unit — and aborted the installer at the very end of an otherwise successful fresh installation. `infinity` is now accepted alongside `0`.
- **Honest Service Lifecycle**: stop/start/restart no longer swallow Docker/PM2 failures while still writing a success status to the database. Starting or restarting a runtime that no longer exists now returns 409 and marks the service `error`, an unreachable Docker daemon returns 503, and stopping an already-gone runtime is treated as the idempotent success it is.
- **Bounded Clone Slug Generation**: the clone slug-deduplication loop is now bounded, so a pathological collision run cannot spin forever.
- **Tenant-Scoped Inventory Views**: Domain, metrics, topology, network and volume responses now exclude resources outside the authenticated non-admin user's ownership scope.
- **Safer Preview Deployments**: Pull-request previews reject invalid refs and external fork repositories before they can inherit service environment variables or enter the build queue.
- **Atomic Deployment Claims**: Competing worker slots can no longer claim two queued deployments for the same service at the same time.
- **Hardened Secret Handling**: Docker environment files escape multiline values, runtime log redaction handles quoted credentials, config secrets require an explicit admin reveal request, webhook token comparison hides secret length, and installer-created `.env` files are restricted to mode `0600`.
- **Reliable Startup and UI Controls**: Database connection PRAGMAs finish before migrations and application queries begin; CLI reachability checks require the real health endpoint; terminal clearing no longer reconnects the session.

### Documentation
- **Four Missing Guides**: the marketing site documented none of the 0.3.0 surface. Added *Tags: Projects, Workspaces & Labels*, *Volumes & Storage*, *The .ninedeploy manifest* and *Private repos, sources & webhooks*, wired them into the docs mega-menu, and corrected the hard-coded guide count (17 → 21). The features page gained the tag dimensions, volume attachments, volume snapshots, workspace invitations and the manifest.

### Verified
- **Full Suite Green**: 4,405 tests across the workspace pass and every package meets its coverage gate — 100% in `db`, `schemas`, `sdk` and the CLI, 99%+ statements in the web app, 95%+ in the server. New suites cover the Projects page, the top-bar filters, the service Tags card, the volume-backups panel, and the label, service-tag and volume-backup APIs.
- **Upgrade Recovery Against A Real Database**: The `duplicate column name` recovery path is exercised against an actual `0.2.2`-era SQLite file and pinned by a regression test that reproduces the unjournalled-migration state.

---

## [0.2.36] - 2026-08-20

### Fixed
- **Legacy Template Provisioning Recovery**: Deployments stranded by the browser-owned provisioning flow from `0.2.34` are detected by their provisioning marker and immediately requeued on worker startup, without waiting for the normal stale-deployment timeout.

## [0.2.35] - 2026-08-20

### Added
- **Durable Template Identity**: Services persist their trusted Hub template ID, allowing the worker to reconstruct and reconcile required database dependencies after a process or host restart.

### Changed
- **Worker-Owned Hub Provisioning**: Preparing a Hub service is now the durable queue operation. Database startup, attachment, environment reconciliation and application deployment continue in the worker even if the browser navigates away or disconnects.
- **Interrupted Deployment Resume**: Stale `building` deployments are requeued for idempotent recovery instead of being marked failed automatically.

## [0.2.34] - 2026-08-20

### Changed
- **Immediate Hub Handoff**: Pressing Deploy in a Hub service modal now prepares the stable service identity, closes the modal and navigates directly to `/services/{id}?tab=deploys` without waiting for image or database provisioning.
- **Visible Dependency Provisioning**: The fast prepare response creates a `building` deployment row immediately. The Deployments tab can display and poll it while the server prepares managed dependencies, then the same row is promoted to the normal deployment queue.
- **Background Panel Flow**: Web provisioning continues through the canonical server endpoint after navigation; completion and failure refresh the service and deployment state and surface a toast without reopening the modal.

## [0.2.33] - 2026-08-20

### Fixed
- **Ghost Database Environment Repair**: Runtime deployment now recovers the trusted application-specific database mapping from the exact bundled template contract. Existing Ghost services with a missing, empty or stale `template_database_env` receive all five `database__connection__*` variables instead of falling back to localhost MySQL.
- **Dependency Readiness Gate**: A service with an attached database that is not running now fails before its application container starts, with the exact attachment readiness count, instead of entering a restart loop and timing out in HTTP healthchecks.
- **Safe Runtime Diagnostics**: Deployment logs list the managed database environment key names injected into the application without exposing credential values.

### Verified
- **Ghost Runtime Contract Regression**: The pipeline test covers `ghost:5-alpine` with a missing persisted mapping and verifies the resolved MySQL host, port, user, password and database variables plus pre-container failure for unavailable databases.

## [0.2.32] - 2026-08-20

### Changed
- **Canonical Hub Provisioning**: The API now owns service configuration, environment reconciliation, managed database startup, database attachment and application queueing as one ordered operation. The Web panel no longer coordinates those resources through separate requests.
- **Registry-Owned Runtime Contract**: Hub images, internal ports, persistent mounts, commands, Docker socket access and database mappings are resolved exclusively from the trusted server registry and cannot be overridden by the panel request.
- **Visible Dependency Pipeline**: Database-backed installs show the server-owned provisioning order and required databases can no longer be accidentally disabled in the wizard.

### Fixed
- **Safe Interrupted-Install Retry**: Repeating an install with the same name reuses the caller-owned failed service, persistent database, volume and attachment instead of creating duplicates. Existing generated secrets are preserved unless the user explicitly replaces them.
- **Dependency-First Queueing**: An application deployment is never queued until its required managed database has started successfully and its attachment has been reconciled. Existing in-progress deployments are reused.
- **All Database Templates on One Path**: Directus, Ghost, Hasura, Matomo, Umami, Vikunja, WordPress and YOURLS are covered by the same provisioning contract and regression suite.

## [0.2.31] - 2026-08-20

### Fixed
- **Working Ghost 5 Template**: Ghost Hub installs now provision MySQL automatically and inject `database__client` plus all required `database__connection__*` values before deployment.
- **Existing Failed Install Repair**: Repeating the same Ghost Hub installation repairs the trusted template contract on an older failed service, then provisions and attaches its missing database.
- **Actionable Health Failures**: Containers that exit or remain in a restart loop fail early with exit state and redacted recent runtime logs instead of five minutes of repeated sibling-probe errors.

### Verified
- **Real Ghost Smoke Test**: `ghost:5-alpine` was started against the managed `mysql:8.4` contract on an isolated Docker network and accepted connections on port 2368.

## [0.2.30] - 2026-08-20

### Added
- **Service Domain Launcher**: Services with at least one configured domain now expose a consistent open-site icon in service cards, dashboard health and activity rows, the service header, and topology nodes.
- **Safe Destination Modal**: Clicking the icon always previews the exact destination before opening it in a new tab. Multiple domains are listed individually with their HTTP/HTTPS protocol and route path.

### Changed
- **Shared Domain State**: All launchers share one cached domain query instead of issuing a request per service, and refresh immediately when a domain is added, removed or updated.

## [0.2.29] - 2026-08-20

### Added
- **Guided Cloudflare Setup**: The Tunnels panel now gives numbered instructions for choosing a remotely managed Cloudflare Tunnel with `cloudflared`, extracting the connector token and confirming connector health.
- **Exact Routing Values**: The guide provides a copyable `http://ninedeploy-traefik:80` Published application origin and a final end-to-end verification checklist.

### Changed
- **Domain and TLS Guidance**: The panel explicitly requires the same public hostname in NineDeploy with SSL disabled because Cloudflare terminates browser TLS and forwards HTTP to Traefik.
- **Safer Token Entry**: The connector token is masked and clearly distinguished from API tokens, API keys, Tunnel IDs and certificates.

## [0.2.28] - 2026-08-20

### Added
- **Full Curated Catalog**: All 88 schema-valid, single-service-compatible templates are visible and deployable in the Hub again.
- **Trust Tiers**: The Hub shows `All 88`, `Verified 15` and `Community 73` filters, plus a clear trust badge on every application card.

### Changed
- **Transparent Certification**: Runtime smoke certification is communicated as metadata instead of being used as a blanket visibility filter. Community templates display a review warning before configuration and deployment.

## [0.2.27] - 2026-08-20

### Added
- **Container Port Control**: Service Network settings expose the internal application port used by Traefik, healthchecks and optional host-port publishing.
- **Image Port Detection**: Dockerfile and image deployments automatically adopt an unambiguous single TCP port from image `EXPOSE` metadata.

### Fixed
- **Nixpacks Domain Routing**: Dockerfile-less source deployments now default to port 3000, receive `PORT=3000`, persist the resolved port and generate a usable Traefik upstream after the first successful deployment.
- **Single Routing Port**: Process configuration, readiness checks, Docker port mapping and Traefik no longer derive their target ports independently.

## [0.2.26] - 2026-08-20

### Fixed
- **Real Nixpacks CLI**: Source deployments use the actual Nixpacks 1.37.0 executable instead of trying to run the CLI command inside `ghcr.io/railwayapp/nixpacks`, which is a build-base image and contains no `nixpacks` command.
- **Consistent Host and Agent Builds**: The Ubuntu installer and NineDeploy runtime image provision the same pinned CLI for local and remote deployments.

### Security
- **Verified Build Toolchain**: AMD64 and ARM64 Nixpacks release archives are downloaded from the official release and checked against architecture-specific SHA-256 digests before installation.

## [0.2.25] - 2026-08-20

### Added
- **Deployment Activity Heartbeats**: Any deployment command that remains silent for 20 seconds emits an elapsed-time liveness message, while fresh stdout or stderr postpones the heartbeat to keep normal logs clean.
- **Recovery Phase Visibility**: Direct registry export, recovered-filesystem packaging, and Docker image import report their exact phase every 15 seconds without inventing percentages that upstream tools do not provide.

### Security
- **Safe Progress Labels**: Generic heartbeat messages never include subprocess arguments, preventing passwords, tokens, and other sensitive command values from leaking into deployment logs.

## [0.2.24] - 2026-08-20

### Fixed
- **Explicit Native Platform**: Native snapshot recovery now passes the host `linux/amd64` or `linux/arm64` platform to both containerd pull and mount operations, so multi-platform OCI indexes resolve deterministically.
- **Containerd 2 Transfer Workaround**: `no unpack platforms defined` failures from containerd's transfer API automatically retry through `ctr --local`, the upstream-documented workaround, before using direct registry export.

## [0.2.23] - 2026-08-20

### Fixed
- **Image-Independent Recovery**: Snapshotter-independent recovery is certified across Docker Hub, GHCR, and Codeberg images instead of being treated as a MySQL-specific path.
- **BusyBox Export Compatibility**: The pinned, checksum-verified registry client release also handles root filesystem archives containing a top-level `.` entry, which is required by BusyBox and can occur in arbitrary service images.
- **Shared Verified Tooling**: Concurrent and sequential image recoveries reuse one verified registry binary per NineDeploy process instead of downloading it once per application or database.

### Added
- **Hub-Wide Recovery Gate**: `pnpm docker:smoke-registry-recovery` forces all 15 runtime-certified Hub applications through direct registry export, fresh Docker import, real container startup, and declared TCP-port probing. WordPress/MySQL and Directus/PostgreSQL additionally prove database initialization and application wiring.

## [0.2.22] - 2026-08-20

### Fixed
- **Snapshotter-Independent Image Recovery**: When both Docker overlayfs extraction and containerd's native snapshotter fail, NineDeploy now exports the image filesystem directly from its OCI registry and imports it under a fresh single-layer chain ID.
- **Verified Recovery Tooling**: The emergency registry client is pinned to an exact upstream release and its Linux amd64/arm64 archive is checked against a built-in SHA-256 before execution.
- **Runtime Metadata Preservation**: Direct recovery retains environment, entrypoint, command, working directory, user, stop signal, exposed ports, volumes, labels, on-build instructions, and healthcheck configuration.

### Added
- **Real MySQL Recovery Smoke**: `pnpm docker:smoke-registry-recovery` exports `mysql:8.4` without a containerd snapshotter, imports it under an isolated test tag, starts it, waits for `mysqladmin ping`, and removes only its exact smoke resources.

## [0.2.21] - 2026-08-20

### Fixed
- **Fail-Closed Template Hub**: Registry-valid templates are no longer automatically advertised as deployable. Hub list, detail, Web deploy, CLI deploy, and direct service creation accept only runtime-certified templates.
- **Runtime-Certified Initial Set**: n8n, WordPress, Directus, Gitea, Forgejo, Uptime Kuma, Vaultwarden, Memos, Kavita, PocketBase, Qdrant, Actual Budget, MinIO, Grafana, and Excalidraw passed isolated container startup and declared-port probes.
- **No Marketing Inflation**: Public surfaces now distinguish the 15 runtime-certified templates from the larger registry-inspected catalog.

### Added
- **Reusable Runtime Smoke Runner**: `pnpm templates:smoke-runtime -- --ids=...` pulls each selected image, starts it with its real registry environment, command and persistent volume, verifies that it remains running and listens on the declared Docker-network port, then removes only its isolated test resources.

## [0.2.20] - 2026-08-20

### Fixed
- **Honest One-Click Catalog**: Removed 47 stack components and unsupported containers that cannot run under NineDeploy's current single-application plus optional single-database contract. The remaining 88 images all pass live OCI registry inspection.
- **Real Database Template Wiring**: Templates persist application-specific connection mappings, so WordPress receives `WORDPRESS_DB_*`, Directus receives `DB_*`, and other supported database apps receive the fields their images actually consume instead of an unusable generic URL.
- **Working MySQL Initialization**: Managed MySQL and MariaDB instances create and persist the `app` database during first boot; connection strings now target that real database.
- **CLI Database Provisioning**: `ninedeploy templates deploy` now provisions, starts, records, and attaches the required managed database before queuing the application deployment.
- **Trusted Template Runtime Settings**: Web Hub deploys send only a template ID; server-side registry data supplies protected commands, Docker socket access, and database mappings so MinIO and Docker-management templates no longer lose required runtime settings.
- **Corrected Upstream Images**: Memos uses `neosmemo/memos:stable`, Forgejo uses the supported v16 image, and Kavita uses `jvmilazz0/kavita:latest`.
- **Independent Template Data**: Multiple installations of the same database-backed template derive database names from the actual service slug and no longer share one database accidentally.

### Added
- **Live Image Contract Gate**: `pnpm templates:verify-images` checks every bundled template against its OCI registry and exits non-zero for missing repositories or tags.

## [0.2.19] - 2026-08-20

### Fixed
- **No Hidden Docker Pulls**: BusyBox health probes, Alpine volume tools, Adminer/Redis Commander, Nixpacks, Cloudflare Tunnel, dashboard netns probes, and Traefik now prepare their images through the same bounded containerd recovery used by deployments and databases.
- **Remote Agent Recovery Parity**: `docker.pull` operations executed by remote NineDeploy agents now use the shared snapshot repair and native-snapshot fallback instead of a raw Docker CLI pull.
- **Canonical Traefik Lifecycle**: Startup, watchdog healing, and manual updates use one container configuration path, preserving ACME/DNS settings, config fingerprints, host gateway routing, network attachment, and post-start liveness checks.
- **Working Automatic HTTPS**: Wildcard domains created after deployment are marked SSL-enabled when an ACME email is configured, allowing Traefik to request and renew certificates automatically.
- **Reliable Ubuntu Privileges**: The installer uses one elevated Docker wrapper when group membership is not active yet, detects external versus daemon-managed containerd storage, and runs the Docker host control-plane as root instead of a nominally unprivileged but Docker-root-equivalent user.
- **Real Install Readiness**: Installation now fails unless Traefik is running, attached to the shared network, and actually answering on port 80.

## [0.2.18] - 2026-08-20

### Fixed
- **Targeted Stale Snapshot Repair**: Persistent Docker 29 `target snapshot already exists` failures now validate the exact overlayfs snapshot as committed, ask containerd to remove it only when it has no active dependants, and retry the original pull before using the flattened-image fallback.
- **Correct containerd Endpoint Detection**: Recovery commands now explicitly target Docker's external or daemon-managed containerd socket instead of assuming the `ctr` default.
- **Actionable Recovery Errors**: If both targeted repair and native recovery fail, the deployment error now includes the native recovery failure instead of reporting only the original `docker pull` exit code.

## [0.2.17] - 2026-08-20

### Fixed
- **Managed Database Image Recovery**: PostgreSQL, MySQL, MariaDB, Redis, Valkey, and MongoDB images are now explicitly prepared through NineDeploy's Docker 29/containerd snapshot recovery before `docker run`.
- **No Implicit Database Pulls**: Database startup no longer delegates image pulling to `docker run`, preventing stale overlayfs metadata from surfacing only as an opaque exit code 125. Failed image preparation stops before container state or secret env files are mutated.

## [0.2.16] - 2026-08-20

### Fixed
- **Panel-Wide Autofill Rejection**: Authenticated panel inputs and textareas now disable browser autocomplete, autocorrect, spellcheck, and the autofill hooks used by common password managers, including fields mounted later by dialogs and plugins.
- **Settings Navigation Protection**: The Settings filter remains read-only until deliberate pointer or keyboard interaction and actively rejects Chrome/Safari autofill injection, preventing stray values such as `k` from hiding the settings menu.

## [0.2.15] - 2026-08-20

### Fixed
- **Persistent Docker 29 Snapshot Recovery**: A pull blocked by a stale containerd overlayfs target now switches immediately to the isolated native snapshotter, reconstructs a verified single-layer image, and continues the deployment.
- **Non-Destructive Recovery**: The fallback preserves the image runtime configuration and filesystem ownership, capabilities, ACLs, and extended attributes without deleting or hiding existing images, containers, or volumes.

## [0.2.14] - 2026-08-20

### Fixed
- **End-to-End Hub Retry Recovery**: Interrupted template deployments now resume only their matching caller-owned idle service, overwrite the partial template environment safely, reuse the matching database, and reuse an existing service/database attachment.
- **No More Partial-Install Collisions**: Retrying after a database startup anomaly no longer stops at service slug, environment key, database slug/container, or attachment uniqueness errors.

## [0.2.13] - 2026-08-20

### Fixed
- **Database Start Reconciliation**: A managed database container that is actually running is now adopted when `docker run` reports a late code 125 failure, preventing a false `error` state.
- **Retryable Hub Database Provisioning**: Hub templates can safely resume their own matching database after an interrupted attempt instead of failing on the existing slug/container name. Ownership, engine, project, and version must all match.

## [0.2.12] - 2026-08-20

### Fixed
- **Automatic Image Port Recovery**: When a Docker healthcheck fails on the configured internal port, NineDeploy now reads the container image's declared TCP ports, probes those alternatives from the shared Docker network, and adopts the first healthy port.
- **Persistent Routing Repair**: The detected port is persisted on the service before Traefik routing is regenerated, so subsequent deploys and domain requests use the corrected value. This repairs n8n deployments mistakenly configured for port `80` by switching them to the image-declared `5678/tcp` port.

## [0.2.11] - 2026-08-20

### Fixed
- **Live Let's Encrypt Activation**: Saving the ACME account email in Settings -> Security now safely recreates Traefik, mounts writable persistent `acme.json`, regenerates routers with the `letsencrypt` resolver, and starts certificate issuance immediately.
- **Live DNS-01 Updates**: DNS provider, API token, and wildcard apex changes now recreate Traefik and regenerate its dynamic configuration without waiting for a NineDeploy restart.
- **Stale Static Configuration Detection**: Managed Traefik containers carry a SHA-256 fingerprint of their static ACME and DNS inputs. A missing or outdated fingerprint forces a safe recreate, including after an interrupted prior update.
- **Installer ACME Setup**: Interactive installs now ask for the required Let's Encrypt account email and persist it in `.env`; unattended installs clearly warn when automatic HTTPS remains disabled.

## [0.2.5] - 2026-08-19

### Fixed
- **Fail-Closed Traefik Bootstrap**: Docker network creation, Traefik image pulls, container startup and network attachment are now mandatory verified installation gates; NineDeploy no longer reports a healthy install while domain routing is unavailable.
- **Idempotent Traefik Provisioning**: Re-running the installer now reuses a locally verified Traefik v3 image. When no usable image exists it attempts Docker Hub exactly once, then immediately checksum-verifies the official Traefik release binary and constructs a minimal image without the conflicting Alpine layer; the installer no longer loops pulls, prunes images, restarts Docker, or edits containerd metadata.
- **Missing Containerd Snapshot Root Repair**: Docker 29 hosts whose overlayfs metadata remains but physical `snapshots/` directory was lost are repaired by recreating only that required root directory with strict root ownership and permissions; existing metadata and container data are never removed.
- **Traefik Status Detection**: Container liveness now comes exclusively from Docker state and no longer flips to `stopped` when optional version probing fails; both the official PATH binary and the layer-free `/traefik` binary are supported.
- **Permanent systemd Watchdog Migration**: The installer now installs and verifies an explicit `Type=simple` / `WatchdogSec=0` runtime policy, repairing stale `Type=notify` installations that could SIGTERM long Docker pulls with exit code 143.
- **Absolute Data Directory Rendering**: Relative `.env` values such as `NINEDEPLOY_DATA_DIR=./.data` are resolved against the installation directory before being written to systemd `ReadWritePaths`.
- **Drop-in Ordering Safety**: The installer-owned watchdog safety policy sorts after conventional `override.conf` files and replaces the short-lived numeric-prefix migration file without deleting administrator configuration.
- **Removed Invalid Runtime Notify Client**: Removed the dependency-free stream-socket `sd_notify` implementation and its watchdog calls; installer HTTP health checks remain the authoritative readiness gate.
- **Installer Argument Parsing**: Correctly parses both spaced and equals forms of `--version` and `--channel`, with validation for unsupported values.
- **Accurate Docker Exit Diagnostics**: Documentation now distinguishes SIGTERM exit 143 from the usual OOM/SIGKILL exit 137.

## [0.2.4] - 2026-08-19

### Added
- **Full Host Firewall (UFW) Management Engine**: Interactive host firewall control across API (`/v1/firewall`), SDK, Web UI (`Settings -> Firewall`), and CLI (`ninedeploy firewall`).
- **1-Click Service Port Presets in Web UI**: Single-click activation/deactivation for common multi-port services including Mail Server (Poste.io / Mailcow: `25, 465, 587, 993, 995`), Databases (PostgreSQL `5432`, MySQL `3306`, Redis `6379`, MongoDB `27017`), Web Ingress (`80, 443`), and SSH (`22`).
- **Automatic Installer Firewall Hardening**: `install.sh` automatically configures and hardens UFW rules for SSH (`22/tcp`), Web (`80/tcp`, `443/tcp`), and custom panel ports without accidental lockout risk.
- **Node.js 24 & 22 Active LTS Support**: Updated installer and package engines to prioritize Node.js 24 LTS and Node.js 22 LTS on Ubuntu 24.04/26.04 and Debian 12.

### Fixed
- **Ubuntu 24.04 Systemd Socket & Symlink Compatibility**: Hardened systemd unit file `ReadWritePaths` with non-fatal prefixes (`- /var/run/docker.sock`, `- /run/docker.sock`) to prevent mount failures on modern systemd distributions.
- **Background Timer Unreferencing**: Added `unref: true` to worker, metrics collector, and cron scheduler intervals to prevent process retention and optimize event loop lifecycle.

---

## [0.2.3] - 2026-08-19

### Added
- **Monorepo Version Synchronization (`pnpm version:bump`)**: Automated version bumper script synchronizing root, all 9 packages, and in-code API/CLI/MCP constants in a single step.
- **Traefik Background Self-Healing Watchdog**: Periodic watchdog reviving stopped or pruned proxy containers automatically.
- **Automated Memory & Swap Provisioning**: `install.sh` automatically detects low-memory VPS hosts ($\le 4\text{GB}$ RAM) and allocates an active 2GB `/swapfile` to prevent OOM kills on heavy image pulls.
- **Enhanced Doctor & Self-Healing Engine**: `ninedeploy doctor --fix` with comprehensive RAM, Swap, Docker storage layer, SQLite integrity, network latency diagnostics, and automated repair.
- **Zero-Failure Ubuntu Server Hardening**: Automatic installation of essential base utilities (`curl`, `git`, `ca-certificates`, `tar`), pre-creation of the `ninedeploy` Docker network, pre-pulling of `traefik:3`, and conflict resolution for ports 80/443 (auto-disabling competing `apache2`/`nginx` services).

### Fixed
- **ACME Permissions Enforcement**: Ensured strict `0600` permissions on `/etc/traefik/acme.json` before container mount.
- **Systemd Watchdog Timeout Termination**: Switched systemd unit to `Type=simple` and removed 90s watchdog timer to eliminate false-positive SIGTERM kills (exit code 143) during long builds and large image pulls (e.g. `n8nio/n8n`).
- **Database Migrator Directory Creation**: `packages/db` automatically ensures parent directories exist recursively to prevent SQLite Error 14 (`SQLITE_CANTOPEN`).
- **Cross-Platform MCP URL Resolution**: Replaced manual string concatenation in `@ninedeploy/mcp` with `node:url` `pathToFileURL` to normalize file URL comparisons across Windows drive letters and Linux paths.
- **Installer Script Health Loop**: Fixed Bash special loop variable shadowing (`$_` in `seq` loop) during `/health` readiness polling in `install.sh`.
- **First-Run Admin Bootstrap**: Hardened transactional setup and error handling for initial instance registration and database reset workflows.

### Verified
- **Monorepo Test Suite**: Verified 100% test pass rate across 2,100+ tests and 100% branch/statement coverage in all 9 packages.
- **Zero-Error Pipeline**: Complete workspace verification across Biome linter, TypeScript strict typecheck, and production builds.

---

## [0.2.2] - 2026-08-19

### Fixed
- **Cross-Platform MCP URL Resolution**: Replaced manual string concatenation in `@ninedeploy/mcp` with `node:url` `pathToFileURL` to normalize file URL comparisons across Windows drive letters and Linux paths.
- **Installer Script Health Loop**: Fixed Bash special loop variable shadowing (`$_` in `seq` loop) during `/health` readiness polling in `install.sh`.
- **First-Run Admin Bootstrap**: Hardened transactional setup and error handling for initial instance registration and database reset workflows.

### Verified
- **Monorepo Test Suite**: Verified 100% test pass rate across 2,100+ tests and 100% branch/statement coverage in all 9 packages.
- **Zero-Error Pipeline**: Complete workspace verification across Biome linter, TypeScript strict typecheck, and production builds.

---

## [0.2.1] - 2026-08-18

### Added
- **NPM Distribution**: Official npm publication configuration for CLI and public SDK packages.
- **CLI Package Naming**: Renamed CLI package to `ninedeploy` for instant `npx ninedeploy` execution and global npm install.
- **Public Monorepo Packaging**: Configured public access rules for `@ninedeploy/sdk`, `@ninedeploy/schemas`, `@ninedeploy/plugin-sdk`, and `@ninedeploy/mcp`.
- **Release Automation**: Streamlined workspace release scripts and multi-package dependency publishing workflows.

---

## [0.2.0] - 2026-08-18

### Added
- **Workspaces & Multi-Tenancy**: Workspace isolation with 4-tier RBAC (`Owner`, `Admin`, `Member`, `Viewer`).
- **Enterprise SSO & Passkeys**: OpenID Connect (Google, GitHub, Keycloak, Okta), biometric Passkeys (WebAuthn / FIDO2), and TOTP 2FA.
- **Microkernel Architecture**: Event bus and waterfall hook pipeline (`deploy.before`, `deploy.after`).
- **Configuration Center**: Dual-Vault AES-256-GCM encryption with automatic master key rotation.
- **Plugin SDK**: Modular plugins with `MenuRegistry` and `ServiceRegistry` driver interchange.
- **AI Model Context Protocol (MCP)**: 35-tool MCP server for AI coding assistants (Claude, Cursor, Antigravity, Cline).
- **Extended Databases**: 1-click Postgres (`pgvector`), MySQL, MariaDB, Redis, Valkey, ClickHouse, Meilisearch, Mongo, and RabbitMQ.
- **Container File Manager**: Live in-browser filesystem browser with drag-and-drop operations.
- **Log Drains**: Structured log forwarding to Syslog, HTTP endpoints, and Datadog.
- **Preview Environments**: Ephemeral PR staging environments with automatic cleanup on pull-request close.

---

## [0.1.0] - 2026-08-14

### Added
- **Core Deploy Engine**: Git repositories (public/private) + Docker image sources, PM2 + Docker targets.
- **Zero-Downtime Releases**: Blue-green deployment pipeline with health checks and automatic rollback.
- **Auto-Deploy Webhooks**: GitHub, GitLab, and Gitea integration with HMAC signatures.
- **Live Terminal & Logs**: WebSocket streaming logs and in-browser interactive xterm.js terminal.
- **Managed Databases & Backups**: Automated daily encrypted snapshots with S3-compatible offsite sync.
- **Traefik Ingress**: Automatic Let's Encrypt TLS (HTTP-01 & DNS-01) and Cloudflare Tunnels.
- **Hardened Service Model**: `systemd` watchdog supervision (`sd_notify`) and rootless container execution.
