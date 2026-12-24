# Compact and classic layouts: the N10 acceptance record

Snapshot of November 23, 2026. This is the record of package **N10** in the [November 16 work plan](plans/PROJECT_REVIEW_2026-11-16.md#3-user-journeys-and-adoption): a comparison of the classic and compact panel layouts on the same operator and workspace-member tasks, the defects it found, and the decision it supports.

Starting state: local `main` at `841b2b270f6534e8fbf9525d66a46eede0f922fb`. Classic was the default and compact was opt-in under **Settings → Appearance → Layout**. The compact browser project repeated only the journeys that touch the service page (environment and rollback, approvals, the compact-only views, domain routing); first deploy, finding logs, backup and restore, team access and Turkish had never been measured in compact.

> **December 2026 redesign.** Compact got its own frame, front page and one-page deploy. The tables below measured
> the version before it. What changed in them: Compact has one menu with Dashboard, Services, Databases, Domains and
> Topology always in sight and the other pages inside their group; **Hub** is reached through the **New** button; and a
> PostgreSQL backup takes 2 clicks instead of 3. The service page's tabs, **More** and the folded settings are the same,
> but the tabs are one row above the content and every action except **Deploy** and **Start** is under **Service actions**.
> Classic did not change. `e2e/tests/11-task-paths.spec.ts` holds the current click counts.

## How to repeat the comparison

The journeys run against one disposable panel. The compact projects repeat the desktop journeys on that same panel, each under its own service, database and member account, then walk the same pages at phone width.

```sh
PLAYWRIGHT_JSON_OUTPUT_FILE=$PWD/.temp_files/browser.json \
node scripts/smoke-browser-e2e.mjs --image=<candidate> -- \
  --project=setup --project=desktop --project=phone --project=desktop-compact --project=phone-compact \
  --reporter=list,json
```

Each N10 journey keeps what it measured as an attachment and an annotation named `n10-*` in the JSON report: clicks per task, the tabs and cards a layout hides, Tab stops, what each dialog does with the focus, unnamed controls, and the requests the page cost. `11-task-paths.spec.ts` holds the task matrix, `12-accessibility.spec.ts` the keyboard, focus, name and Turkish checks, and the N10 journeys in `phone.spec.ts` the phone drawer, tab strip, deep links and the member.

## The task matrix

Clicks from the dashboard to the control that starts each task, measured by the same walk in both layouts at 1366 × 900. The root page opens on the Organize group, so **Workspaces** is one click away there.

| Task | Classic | Compact | What compact hides for it |
| --- | ---: | ---: | --- |
| New deployment: **New** → **Docker image** | 2 | 2 | Nothing |
| Environment change: Services → service → **Environment** | 3 | 3 | Nothing |
| A deployment's log: … → **Deploys** | 3 | 3 | Nothing |
| The running container's log | 3 | 3 | Nothing. Classic offers **Runtime logs** in the header on any tab; compact shows the log on the **Logs** tab without asking |
| Rollback: … → **Deploys** → a release's rollback control | 3 | 3 | Nothing |
| PostgreSQL backup: Data → Databases → the database → **Backup now** | 3 | 3 | Nothing |
| Restore: Data → Backups → the snapshot's **Restore** | 2 | 2 | Nothing |
| Team access, create the account: System → Users → **New user…** | 2 | 2 | Nothing |
| Team access, give a seat: Organize → Workspaces → **Invite Member** | 2 | 2 | Nothing |

No task in the matrix is longer in compact, and none needs a tab or a card that compact puts away.

The journeys behind the matrix complete in both layouts: first deploy from an image, first source upload with a failed build and its recovery, environment change with rollback, PostgreSQL backup and restore of a protected row, an approval lane, a domain with its Traefik router, and a member who signs in, is seated and deploys.

## What compact hides, measured

Read from a real panel for the operator in the default Simple view.

| | Classic | Compact |
| --- | --- | --- |
| Service tabs up front | 14 | 6: Overview, Deploys, Environment, Domains, Logs, Settings |
| Service tabs under **More** | none | 8: Volumes & Storage, Terminal & Exec, File Browser, Manifest & Traefik, CI, Framework, Architecture, Danger Zone |
| Service settings cards folded under **More settings** while their feature is off | none | 9: target node, build placement, registry push, Swarm orchestrator, container options, canary releases, status badge, restart-loop limit, maintenance mode |
| Sidebar links | 22 in 5 groups | 22 in 5 groups; **Hub** is **New** |
| Tab stops across the service tabs | 14 | 6 |

A deep link to any of the 14 tabs lands on a selected, visible tab in both layouts; in compact **More** opens by itself when one of its tabs is the target. An unknown `?tab=` falls back to Overview. The layout choice survives reloads and direct links in both directions.

## Keyboard, focus and names

- **Keyboard.** Tab reaches the rail's group icons in 4 stops in both layouts (New resource, Deploy, Organize, Data) and the first link of an opened group 5 stops later; every stop is named. Enter opens a group and selects a tab, and selecting a tab leaves the focus on it. From the top of a service page it takes 35 Tab stops to reach the first service tab in classic and 34 in compact; crossing the service tabs then takes 14 and 6. In compact **More** opens from the keyboard and Tab carries on into the tabs it was hiding.
- **Focus in dialogs.** The rollback confirmation, the restore confirmation and **Invite Member** took the focus, kept Tab inside and handed it back. The deploy wizard and the new-database wizard did neither: they were the two dialogs still on a hand-rolled focus effect. They now use the shared hook (see the fixes below).
- **Names.** Four controls on the task pages had no name a screen reader could use: the environment card's add button (an icon), the value field of an existing variable (a placeholder that is empty for a plain variable), the PR-preview switch (its heading sits outside its `<label>`), and the deploy wizard's close button. Compact added none of its own; every page and dialog is clean in both layouts.
- **Turkish.** The compact names are translated and read correctly: `Loglar`, `Alan adları`, `Diğer`, `Diğer ayarlar`, `Yeni`.

## Phone width

At 412 px the tab strip is one row that scrolls sideways.

| | Classic | Compact |
| --- | --- | --- |
| Width of the tab strip | 1677 px | 701 px, plus 983 px for the tabs under **More** |
| A deep link to a tab that sits off-screen | Selected tab stayed outside the strip for 4 of 5 links | Same for the last primary tab and the last tab under **More** |

A group icon opens the drawer, each of the five groups reaches the pages the tasks start from, and the drawer closes behind the navigation. The member signs in, reaches a workspace service through the rail, and is refused an operator page with one sentence. Both are fixed below: the page now brings a deep-linked tab on screen, and an early tap on a group icon is no longer undone.

## The member

The operator creates the account under **Users** and seats it under **Workspaces** with the **member** role. In the member's own session the workspace names them a member and lists their account with that role, the workspace's services are visible, and a deploy from the picker succeeds.

Operator-only routes answer 403 to the member's token. In the page, `/users`, `/volumes` and `/activity` each show one sentence that ends in "operators only." and make no request that can only be refused. The member's sidebar never offers an operator page: Data lists Databases and Backups but not Volumes, and System lists Monitoring, Settings and About.

## Defects found and fixed

Each product fix has a unit test, and a journey that was red on the baseline image is green on the candidate. "Both" means the defect was the same in classic and compact; the journeys found them because they walk the same tasks in both. Four of the unit tests were written before their fix and their failing run is kept (`red-static-cache.log`, `red-workspaces-member.log`, `red-layout-drawer.log`, `red-phone.log`); the others were written after it.

| Finding | Where | Fix |
| --- | --- | --- |
| On the **Logs** tab the header button read **Runtime logs** while the log was already on the page, and changed to **Hide logs** without hiding it | Compact only | The button says what is on the page, and hides and shows the log on that tab (`service/index.tsx`) |
| The deploy and database wizards did not keep Tab inside and dropped the focus when closed; the deploy wizard's close button had no name | Both | Both use the shared `useDialogFocus` hook; the close button is named |
| The shared hook counted a control the browser skips as its last Tab stop: both wizards hide **Back** on the first step, so Tab left the dialog for the page behind it | Both | The hook counts only real Tab stops. This fix and its test came from a session running in the same checkout at the same time; N10's focus journey depends on it and verifies it |
| Four unnamed controls on the task pages | Both | Names added; an existing variable's value is named after its key |
| A member opening **Workspaces** asked for the invitations only an admin can list, and the console showed a 403 | Both | The page asks only when the user can manage invitations |
| Every page load asked the panel again for all 29 hashed files: a service page cost 52 requests, its Settings tab 72 | Both | A file whose name carries the build hash is served `immutable`; the entry page is still asked for every time (`staticFiles.ts`) |
| On a phone, tapping a group icon in the first moments of the page opened the drawer and lost it at once | Both | Only a navigation, or arriving at a phone width, closes the drawer (`Layout.tsx`) |
| On a phone, a deep link left the selected tab outside the strip | Both | The page brings the selected tab on screen once the strip exists |
| The browser harness selected its projects with patterns that Playwright matches against a file's whole path, so a checkout under a directory such as `n10-…` put every file into the desktop projects | Harness | Every pattern is anchored to the file's name (`e2e/playwright.config.ts`) |

## Result on the candidate

The candidate image is `sha256:47e82df0da212893c497a0179bfacade5f106b8e437478b7aa9eabcbbf04cb35`: `841b2b27` plus the N10 changes and the shared-hook fix, and nothing else. Another session was editing the checkout while this ran, so the image was built from a tree that holds only those files.

All five projects ran on a fresh panel each time: setup 1 journey, desktop 15, phone 16, desktop-compact 17, phone-compact 16.

| Run | Harness | Result | Playwright duration |
| --- | --- | --- | --- |
| 1 | before two measurement corrections below | 65 of 65 passed | 15.8 min |
| 2 | final | 65 of 65 passed | 14.9 min |
| 3 | final, started right after run 2 | 65 of 65 passed | 16.7 min |

No test was skipped, failed or retried in any run, and the Release workflow's report check accepts each report. The desktop project takes about 7 minutes and the compact one about 6.7; each phone project takes about half a minute.

The two corrections between runs 1 and 2 are in how the journeys measure, not in what they require. The keyboard walk now starts from the first control of the page, because a page that was moved by a click keeps its place in the Tab order. And the cost of a page load is read from what the browser fetched over the network: Playwright also reports the responses it served from its own cache, so a counter of `response` events did not move when the caching changed.

Measured on the candidate, in both layouts:

- The service page fetched 17 hashed files on a first visit and 0 on a later load in the same browser.
- Every dialog took the focus, kept Tab inside and handed it back.
- No page or dialog on the task paths has a control without a name.
- A deep link brings its tab on screen at phone width, and the drawer stays open when a group icon is tapped right after the page appears.
- A browser that never chose gets compact, a chosen Classic survives a reload, and another browser that never chose gets compact again.

## The default layout

**Compact is now the layout a browser gets until it chooses one.** The comparison above is the evidence: every allowed journey completes in compact at the same number of clicks, nothing the tasks need is put away, the service tabs take 8 Tab stops fewer to cross and the tab strip is less than half as wide on a phone, and the only defect specific to compact is fixed.

- **An explicit choice is kept.** Someone who chose Classic keeps it, exactly as a stored Compact was always kept.
- **The fallback for a new session.** A browser that never chose gets Compact: a first visit, a new browser profile, a private window, or a browser that refuses storage. Where storage is refused a choice lasts for the page only.
- **To hold the default back**, set `DEFAULT_LAYOUT` in `apps/web/src/lib/layout.ts` to `'classic'` and restore the two catalogue lines of the layout choice in `apps/web/src/locales/tr.ts`. Everything else stands: the journeys pin the layout of each project, and the unit suite runs against classic unless a test sets the layout itself. The README screenshots are files, so they are made again after such a change.

User feedback was not available for this decision. Everything here is browser evidence.

## Left open

Four items that were listed here first are closed.

**A `HEAD` request to a client-side route answered 404** while `GET` got the entry page, so a monitor that probes a page with `HEAD` read a panel that was down. `HEAD` now gets the answer of `GET` without the body, the consent page's frame refusal included; API paths and every other method keep their 404. The unit test was written first and failed on the committed code (`red-head-route.log`). The plugin was then built from the commit plus this one change, in a tree without the other sessions' files, and asked over a real socket. Before, `HEAD /services/42` answered 404. After, it answers 200 with the `content-type`, `content-length` and `cache-control` of `GET` and no body (`head-probe-before.log`, `head-probe-after.log`).

**The README screenshots** dated from November 9, with all fourteen tabs of a service page listed. They are made again from an image of `4b59ef29` (`sha256:e640bbc7c115dbe553585fc92e5662fc80ea3aa0058c64de50e79c6c866da6cf`, built from a tree that holds the committed files only) and show compact: six tabs and **More** on a service page, and the short sidebar. The `screens` project had run in classic, as every project does that names no layout. It now stores none (`storesLayout: false` in `e2e/playwright.config.ts`), so the README shows what a browser gets until it chooses. `security.jpg` came out byte for byte as before, because Settings does not change with the layout. Both runs are kept: `screens-run.log` in classic and `screens-run-2.log` in compact, each with its two journeys passed (`setup` and `screens`).

**On a phone, More was not on screen until the strip was scrolled.** It was the last item of a 701 px row in a 330 px strip, so the control that reaches the other eight tabs was the one a person had to swipe to find. Classic's strip is 1677 px wide, so most of its tabs are off-screen the same way. Below `lg` the six tabs of the compact layout now scroll inside their own box and **More** sits beside it, on screen before anything is scrolled. The phone journey asserts it instead of recording it: **More** lies inside the screen width when the service page opens, the first tab is beside it, and the box of tabs still scrolls. On the image without the change that journey failed and 48 passed (`more-red-run.log`, `red-phone-more.png`). With both changes of November 24 in the image, all 65 journeys passed (`more-gate-run.log`). Classic's row keeps its markup and the vertical list on `lg` is the same; a unit test pins that the compact tabs scroll in a box of their own with **More** beside it (`ServiceDetail.test.tsx`).

**A file of the build that no longer existed was answered with the entry page and 200.** A tab open from before an upgrade asks for a file of the previous build, and got a page it could not use as a script. Nothing under `assets/` is a page: such a request gets 404 now, to `GET` and to `HEAD`. The unit test was written first and failed on the committed code (`red-missing-asset.log`). The plugin, built in the isolated tree, answered 200 before and 404 after over a real socket (`head-probe-after.log`, `probe-missing-asset.log`).

- **On a phone, the tabs after the second still need a swipe.** On the 412 px screen of the journey the strip is 332 px wide and **More** takes 97 px of it, ending at 387 px; the six tabs overflow their box by 371 px. The first two are whole on screen and the third is cut at the box's edge, which is what says that the row scrolls (`more-evidence-run.log`, `phone-tabs-after.png`).
- **Closed on November 27 (A3): grouping instance Settings by task.** The page is the same in both layouts. Its 20 sections were in four groups of technical kinds, one of them nine sections long; they are in five groups named for the task a person comes for (Your account, Access & certificates, Services & deploys, Servers & data, Connections & alerts), six sections at the most in a group, with the sections' addresses unchanged. A unit test holds the groups and the bound (`Settings.test.tsx`).
- **The panel asks for a lot on each view.** Beyond the files of a first visit, a page view makes 13 to 17 shell requests (projects and labels three times each), and a service page 22 to 42, depending on the tab. Walking the nine operator tasks costs 105 to 110 API requests; four deep links into a service with two reloads of the Appearance page cost about 290. The panel admits a signed-in user 1,000 API requests a minute and an address 1,000 other requests a minute; a first draft of the N10 journeys exceeded that on a reloaded panel and received a 429 with the code `internal_error` as the whole document. The journeys now move through the panel's own navigation; the counts remain a fact for the capacity work.

## Hosted run

After the commit was pushed, hosted CI passed on `c4a8a0339095dee4e0ef19beff58dbadfb7f9345`: 20,183 tests in the eight workspace packages (14,744 server, 2,883 web, 1,206 CLI, 808 schemas, 397 SDK, 85 db, 53 MCP, 7 plugin-sdk), with server coverage above every floor (93.43 % statements, 88.40 % branches, 91.92 % functions, 96.60 % lines). The [Browser journeys workflow](https://github.com/ninedeploy/ninedeploy/actions/runs/45279201742) then ran all five projects on the published `main-c4a8a033` image and passed **65 of 65**, with the README screenshot test skipped by design. The [CI run](https://github.com/ninedeploy/ninedeploy/actions/runs/45270693627) is the first hosted evidence for every commit after v0.19.0.

The two follow-up commits, `4b59ef29` and `9df2e517`, were then checked the same way. Hosted CI passed on `9df2e5177f9cb757eecba94518feac5eb1cc12b0` ([run](https://github.com/ninedeploy/ninedeploy/actions/runs/45287926169)): 20,184 tests in the eight workspace packages, one more than before, the `HEAD` test among them, with server coverage at 93.43 % statements, 88.40 % branches, 91.92 % functions and 96.61 % lines. The [Browser journeys workflow](https://github.com/ninedeploy/ninedeploy/actions/runs/45295163420) passed **65 of 65** on the published `main-9df2e517` image, the first hosted run of every journey since `storesLayout` entered the fixtures, and the [Framework starters workflow](https://github.com/ninedeploy/ninedeploy/actions/runs/45295163302) passed. Both totals were read from the job logs by script (`ci-test-totals.mjs`, `ci-preflight-overlap.mjs`).

A later run, on `7c5f7a30` (documents only), was cut by the verify job's time limit and published nothing. It was not a hanging test: every package ran about 1.45 times slower than in the run before, by its own timing, on a runner that was slower that day. The job takes about 35 minutes on a normal one, against a limit of 45. The limit is 60 minutes since the commit after `7c5f7a30` (`.github/workflows/ci.yml`). Receipts: `ci-verify-timings.mjs`, `ci-7c5f7a30-verify-job.log`.

The first of those hosted runs, on the commit before, [failed one server test](https://github.com/ninedeploy/ninedeploy/actions/runs/45262642560). It was not N10's: the browser release gate job that N08 had added to `release-publish.yml` set Node up without the repository's runtime check. `c4a8a033` adds it. Ten older jobs in other workflows do the same and are not covered by that test.

## Limits of this evidence

- This is browser evidence from automated journeys, run on a local Docker Desktop panel and then in hosted CI. No person used either layout for this record, and no manual screen-reader session was held. "A control has a name" is decided by a script that follows the order a browser uses: `aria-label`, `aria-labelledby`, a `<label>`, the text, the `title`, and for fields the placeholder.
- The journeys check five deep links per layout on every run. All fourteen were checked once per layout, on the baseline image.
- The hosted runs cover the pushed commits only. The full release gate (`pnpm release:check`) and the release workflow's digest-pinned gate have not been run on a release candidate.

## Evidence

Under `.temp_files/n10-compact-20261123/` (git-ignored):

- `baseline-image.txt`: the baseline image, `841b2b27` built without any N10 change.
- `candidate2-image.txt`, `candidate2-base-head.txt`, `candidate2-source-hashes.txt`: the candidate image and the hash of every file that differs from `841b2b27` in it. The tree it was built from is `.temp_files/n10-candidate-tree/`.
- `iter5-desktop-classic.json`, `iter5-desktop-compact-n10.json`, `iter5-desktop-compact-core.json`, `iter6-phone-baseline.json`: the measurements on the baseline image, including the red journeys.
- `run5-candidate2-a.json`, `run6-candidate2-b.json`, `run7-candidate2-c.json`: the three runs of all five projects on the candidate. `run6-harness-hashes.txt` and `run5-smoke-copy.diff` record the journeys as run and the three lines that differ in the tree's copy of the smoke script (it launches the installed Playwright directly).
- `red-static-cache.log`, `red-workspaces-member.log`, `red-layout-drawer.log`, `red-phone.log`, and `green-*.log`: unit tests before and after the fixes. `web-full-flip.log` is the first complete web suite with the new default, in which two tests that encoded the old default failed and were corrected; `web-full-final.log` is the clean run of all 245 files. `server-focused.log` holds the server suites that read the changed files.
- `explore-*.mjs`: the probes behind the phone, fold, focus, member and cache facts.
- `red-head-route.log`, `green-head-route.log`: the `HEAD` unit test before and after its fix. `head-typecheck-server.log` and `head-focused-server.log` are the server typecheck and five server suites (1,180 tests) in the isolated tree. `head-probe.mjs`, `head-probe-before.log` and `head-probe-after.log` are the real-socket probe. `ci-test-totals.mjs` and `ci-preflight-overlap.mjs` read the hosted test count from the job log.
- `screens-build.log`, `screens-run.log`, `screens-run-2.log` and `screens-layout.mjs`: the README screenshots, first in classic (the `screens` project's old default) and then in the default layout.
- `red-missing-asset.log`, `green-missing-asset.log`, `probe-missing-asset.log`: a missing file of the build, before and after. `red-phone-more.png`, `more-red-run.log`, `phone-tabs-after.png`, `more-gate-run.log`, `more-evidence-run.log`: **More** on a phone, before and after, and the full gate with both changes of November 24 in the image.
