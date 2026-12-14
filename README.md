# OpenCode Usage Dashboard

A local web dashboard for OpenCode V2 on macOS, read-only by default. Uses the background service's HTTP API, not a plugin, SQLite, or a cloud service. The API contract was checked against this machine's OpenCode **v2.5.1** OpenAPI export.

## Install and run

1. Use Node 22.18 or newer and an already configured OpenCode V2 background service. Check with `opencode --version` and `opencode service status`; start it with `opencode service start` if needed.
2. From this directory, run `make install`, `make build`, then `make start`.
3. Open `http://127.0.0.1:4747/login`. In another Terminal tab, run `cat "$HOME/.local/state/opencode-dashboard/access-token"` and paste the token into the form. Do not share the token. On a successful exchange the file is removed, and the browser uses an `HttpOnly`, `SameSite=Strict` session cookie. Restart the dashboard for a fresh token if you lose the cookie.

The dashboard binds only to `127.0.0.1`. If port 4747 is in use, run
`DASHBOARD_PORT=4748 make start` and use the printed URL. This only changes the
dashboard port, not OpenCode's server URL. The dashboard obtains the OpenCode
URL from `$XDG_STATE_HOME/opencode/service.json` (default:
`~/.local/state/opencode/service.json`) and reads the Basic auth password from
`~/.config/opencode/service.json`. The password is not included in browser
data, the cache, or logs.

The first history scan can take a few minutes. It fetches assistant-message pages, then keeps the sanitized message index in `~/.local/state/opencode-dashboard/history.json` (`0600`). The cache includes titles and aggregate metadata, but not prompts, tool output, commands, permission resources, or credentials. Subsequent launches reuse unchanged sessions; live changes refresh affected sessions and invalidate derived views.

## Optional permission replies

For a foreground run, stop the dashboard and restart with
`make start-with-permission-approvals`. In **Live Activity**, select
**Review request** on a waiting session. Review the action and resources, then
choose **Approve once** or **Reject**. There is no bulk reply, automatic
approval, or persistent allow option. The dashboard rechecks the individual
request before forwarding a decision. Full request resources are displayed only
in the authenticated review and are not added to the history cache or event
feed. When disabled, answer requests in OpenCode as usual.

## Start at login

After `make install` and `make build`, stop any foreground dashboard and run
`make configure-auto-start` from this checkout in an interactive macOS Terminal.
It installs the per-user `~/Library/LaunchAgents/local.opencode-dashboard.plist`,
configured to start the dashboard from this checkout on registration and at
login, not before login.

If a plist already exists, type `yes` to confirm replacement. At the permission
prompt, choose `y` to enable manual permission replies or `n` for read-only
startup. There is no default: blank input or EOF leaves the configuration
unchanged. To turn off permission replies without disabling autostart, rerun
setup, confirm replacement, and choose `n`.

The helper prefers NVM's Node v22.20.0, then Node on `PATH`. To override it, run
`make configure-auto-start NODE_BIN=/absolute/path/to/node`. If you use a custom
`XDG_STATE_HOME`, export its absolute path before running setup.

If setup reports that port 4747 is occupied, free the port and retry; setup does
not stop unrelated listeners. Verify registration with
`launchctl print "gui/$(id -u)/local.opencode-dashboard"`, then open
<http://127.0.0.1:4747/login> to verify the dashboard responds and exchange the
new access token.

## Uninstall

Stop a foreground dashboard with Ctrl-C. To disable autostart, unload the agent
if it is loaded with `launchctl bootout "gui/$(id -u)/local.opencode-dashboard"`,
then remove the plist with
`rm "$HOME/Library/LaunchAgents/local.opencode-dashboard.plist"`.
To uninstall completely, delete this checkout and
`~/.local/state/opencode-dashboard`.
This does not change OpenCode's data or configuration.

## Metric definitions and known limits

- Totals and charts use assistant message creation times, the dashboard process's local timezone, Monday-start weeks, and half-open period boundaries. Following OpenCode stats, they exclude messages inherited before a fork. Total tokens sum ordinary input, output, reasoning, cache reads, and cache writes. The card's displayed input is ordinary input plus cache reads; cache writes are shown separately in the tooltip. A zero denominator shows `cache n/a`.
- A call is an assistant message, not a tool invocation. Build/Plan use the recorded agent for root messages. Child messages use the latest observed Build/Plan on the root at delegation time. If there is no evidence for either mode, the row remains unattributed.
- Overview charts and rankings share the period selector. Today shows hourly buckets; the other periods show local calendar days. Overall starts on the earliest available assistant activity. The token chart averages up to five trailing buckets within the period, and the stacked chart groups lower-volume models under “Other models”; bucket tooltips list individual models. Heatmap intensity uses assistant calls. Streaks, busiest hour, and most active day remain all-time summaries.
- Experimental stats are checked independently for each period with the same timezone and cutoffs. The dashboard reports field-by-field differences against assistant history and API failures without silently substituting one source for the other. It does not assume the sources always count identically.
- SSE is volatile. On reconnect the dashboard checks the active and pending-permission state, refreshes changed history, and backfills durable events for active and recent sessions. Volatile events missed during disconnection (such as resolved permission requests) cannot be reconstructed. The feed shows recent events rather than an audit log.
- The dashboard and login share a dark palette sampled from the OpenCode terminal screenshot. Running or waiting sessions appear first and have a green border on their cards and live activity rows. The Top Agents leaderboard compares calls, tokens, and share of the selected metric.
- The navigation footer contains Log out. Live Activity shows project labels and event-derived phases without showing prompts, reasoning content, shell arguments, or tool output.
- Running and waiting sessions show a read-only checklist when OpenCode has recorded a successful `todowrite` call. The dashboard checks context and assistant history on connect or execution start, then updates from live tool events and their saved messages. It does not create or persist todos.
- Tool counts and outcomes come from OpenCode's experimental tool statistics; skill counts use activation messages, user attachments, and successful skill tool loads. Only skill names, IDs, and timestamps are indexed. Existing caches receive a one-time skill backfill. Flows come from parent/child session links. Rankings for agents, flows, and skills cover all available history in the selected project; tool rankings have a period selector.
- Permission rankings use observed requests and pending snapshots, not an all-time audit log. Shell requests are grouped by recognized executable name; unknown forms are grouped together. The cache stores sanitized categories, outcomes, timestamps, and opaque IDs, never command arguments, paths, or permission messages. The dashboard retains up to 10,000 observed requests.

## Validate

Run `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build`. Tests replay real, sanitized step events and cover simulated transport, pagination, pending permissions, stats shape changes, and HTTP access controls. For a live acceptance check, open the running dashboard while using OpenCode normally with a subagent and a permission request; verify the child is nested and switches from waiting when OpenCode resolves the request. Check the period reconciliation text against the OpenCode stats API, and confirm `curl -i http://127.0.0.1:4747/api/dashboard` returns `401` and `curl -i -H 'Host: wrong' http://127.0.0.1:4747/login` returns `403`.

For the screenshot review, capture the full page in Chrome DevTools (“Capture full size screenshot”) at a desktop viewport and compare it with `docs/mock.png`. Live counts, model legends, dates, and card heights depend on your actual history. Keep the screenshot local if it contains private session titles or IDs.

## GitHub Actions

- **CI** runs `make check` and a loopback HTTP smoke test on Apple Silicon macOS with Node 22.18 and Node 24. The smoke test uses an isolated home, no OpenCode credentials, and no LaunchAgent. Main-branch builds also upload `dist/web` as a short-lived artifact.
- **Dependency audit** checks the lockfile for high-severity or worse npm advisories on dependency changes and weekly. **Workflow lint** validates Actions definitions with `actionlint`. Dependabot proposes weekly npm and Actions updates.
- **CodeQL vulnerability scan** checks JavaScript/TypeScript and GitHub Actions workflows on pull requests to `main`, pushes to `main`, weekly, and on demand. Findings appear under **Security → Code scanning**. The workflow uses advanced setup: if CodeQL default setup is active, switch it off before using this workflow. Private repositories need GitHub Code Security enabled.
- **Release bundle** publishes a tarball and SHA-256 checksum when a `vX.Y.Z` tag matching `package.json` is pushed from a commit on `main`. Extract the bundle and run `make start` with Node 22.18+ and an existing local OpenCode service; the web UI is already built. No workflow deploys the dashboard or publishes to npm.

To run the HTTP smoke test locally, build first and run `bash scripts/smoke-test.sh`. Set `SMOKE_PORT` if port 14747 is in use.
