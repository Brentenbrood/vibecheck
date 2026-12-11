# VibeCheck

Pick an allowlisted GitHub project and branch, build it, and run it live in the
browser. A session pins the exact commit and keeps its testing note, PR
description snapshot, and feedback. Share the session link with another tester or
copy the feedback into an agent chat. Build a new session to test changes pushed
to the same branch. Preview files expire after seven days; session records and
feedback remain in SQLite until you delete them.

## Features

- **Live previews** of any allowlisted repository/branch, pinned to a commit and
  served at `https://<preview-domain>/<session-id>/`.
- **Saved retention**: keep a preview past the normal seven-day expiry.
- **OpenCode worktree sessions** that watch a local worktree and redeploy the
  same preview URL when files change.
- **Server sidecars** for projects that need a live API or runtime behind their
  static preview (for example, CopilotKit).
- **Project management** with GitHub repository search, prefilled build
  templates, editable configurations, and a SQLite overlay over `projects.json`.
- **Session history** with status badges, relative timestamps, and click-to-copy
  commit SHAs.
- **Delete sessions** and their preview files from the dashboard.
- **Resizable, collapsible sidebar** for build controls, PR notes, and feedback so
  the preview gets as much room as possible (toggle with `Ctrl/Cmd + B`).
- **GitHub-style light theme by default** with a persisted dark mode.
- **Preview toolbar** with reload, open-in-new-tab, fullscreen, and device
  presets (`Full`, `Tablet`, `Mobile`).
- **Live build timer** with adaptive polling while a build is running.
- **Feedback capture** (Bug / Add / Remove) and an agent handoff export.

## Try it locally (Demo Mode)

Run `start-demo.cmd` on Windows, or run:

```bash
node demo.mjs
```

with Node.js 24 or newer. Open either of these in your browser:

- http://vibecheck.localhost:4170/
- http://playtests.localhost:4170/ (legacy alias)

The demo binds to `0.0.0.0` on port `4170`, uses sample branches and a small
stacking game, and needs no Docker or GitHub credentials.

## Production

Production is deployed from the homelab stack in
`/workspace/homelab/support` (container `vibecheck`), which builds this project
and routes `vibecheck.local.lan` plus preview domains through Caddy.

## Configuration

The server reads `VIBECHECK_*` variables and falls back to legacy `SUPPORT_*`
names:

| Variable | Purpose |
| --- | --- |
| `VIBECHECK_HOST` / `VIBECHECK_HOSTS` | Comma-separated dashboard hostnames |
| `VIBECHECK_PREVIEW_DOMAIN` / `VIBECHECK_PREVIEW_DOMAINS` | Comma-separated preview domains, paired by order |
| `VIBECHECK_PUBLIC_PORT` | Public HTTPS port used to build links (`443` in production) |
| `VIBECHECK_DATA_DIR` | Persistent data directory (SQLite + previews) |
| `VIBECHECK_WORKTREE_ROOT` | Absolute container path of the OpenCode worktree root; enables worktree watch sessions |
| `VIBECHECK_GITHUB_TOKEN` | GitHub token (Contents: Read, Pull requests: Read) |
| `VIBECHECK_GITHUB_TOKEN_FILE` | Path to a file containing the GitHub token |
| `VIBECHECK_HOST_DATA_DIR` | Host path of the data dir for build and sidecar bind mounts |
| `VIBECHECK_SIDECAR_RELAY_IMAGE` | Image for the trusted Unix-socket relay (default `docker.io/library/node:24-alpine`) |
| `VIBECHECK_UID` / `VIBECHECK_GID` | Ownership applied to the data dir on startup |

Allowlisted repositories live in `projects.json`:

```json
{
  "tower-of-steaks": {
    "name": "Tower of Steaks",
    "repository": "Brentenbrood/towerofsteaks-web",
    "remote": "https://github.com/Brentenbrood/towerofsteaks-web.git",
    "image": "docker.io/library/node:24-bookworm",
    "command": "npx --yes bun install --frozen-lockfile && npm run build",
    "output": "dist"
  }
}
```

`projects.json` is the base allowlist. The dashboard can also add and edit
projects; those changes are stored in `data/sessions.sqlite` and layered over
the JSON file at startup. The file can remain read-only in production. Use the
dashboard’s **Reset to default** action to remove an override for a built-in
project. The `remote` field is optional; VibeCheck derives it from `repository`.

## Managing projects

Use **Add** or **Edit** next to the Project dropdown to open the project modal.
The modal lets you:

- Search repositories visible to `VIBECHECK_GITHUB_TOKEN` and select one, or
  paste an `owner/repo` value or GitHub URL.
- Load a prefilled template (Node 24, npm build, `dist`) and adjust the image,
  build command, and output directory.
- Configure an optional server sidecar with the same fields supported by
  `projects.json`.
- Edit built-in projects or reset them to their `projects.json` defaults.
- Delete custom projects.

Public repositories can be loaded without a token. Private repositories and
private repository search require a token with access to those repositories
(Contents: Read and Pull requests: Read for builds). The token is never returned
to the browser. Existing sessions stay pinned to their commit; changing a
project’s repository only affects future builds.

## Server sidecars

Projects can optionally run a long-lived HTTP server alongside the static
preview. VibeCheck proxies configured path prefixes from the preview domain to
that server, so API calls such as CopilotKit's `/api/copilotkit` stay
same-origin and work inside the preview iframe.

```json
{
  "copilotkit-demo": {
    "name": "CopilotKit Demo",
    "repository": "RHeckers/copilotkit-demo",
    "remote": "https://github.com/RHeckers/copilotkit-demo.git",
    "image": "docker.io/library/node:24-bookworm",
    "command": "cd app && npm ci --no-audit --no-fund && npm run build && rm -rf ../preview && mkdir -p ../preview && cp -R dist/ck-app/browser/. ../preview/ && cd ../runtime && npm ci --no-audit --no-fund && rm -rf ../app/node_modules ../app/dist ../app/.angular",
    "output": "preview",
    "server": {
      "workdir": "runtime",
      "command": "node server.mjs",
      "port": 4000,
      "paths": ["/api/copilotkit"],
      "readyPath": "/api/copilotkit/info",
      "env": ["ANTHROPIC_API_KEY", "COPILOTKIT_TELEMETRY_DISABLED"],
      "memory": "1g",
      "cpus": "1"
    }
  }
}
```

`command` installs runtime dependencies during the build; `server.command`
starts the server from `/work/<workdir>`. The build workspace is retained as
`server-<session>` so the sidecar can start later. Sidecars start lazily on the
first matching request and stop after 30 minutes idle; the next request starts
them again.

`server` fields:

| Field | Purpose |
| --- | --- |
| `command` | Shell command that starts the server (required) |
| `port` | Internal HTTP port (required, 1–65535) |
| `paths` | Path prefixes to proxy, e.g. `["/api"]` (required) |
| `workdir` | Working directory under `/work` |
| `readyPath` | Path polled before proxying (default `/`) |
| `image` | Override the project image |
| `env` | Environment variable names copied from the VibeCheck container |
| `readOnly` | Mount the workspace read-only (default `true`) |
| `network` | `bridge` (default) or `none` |
| `memory` / `cpus` / `pids` | Container limits |
| `startTimeout` / `idleTimeout` | Milliseconds; idle `0` disables idle stop |
| `tmpfsSize` | Size of the sidecar `/tmp` tmpfs |
| `host` | Upstream address for the relay (default `127.0.0.1`) |

Sidecars are untrusted project code and run with dropped capabilities,
`no-new-privileges`, a read-only root filesystem, resource limits, only their
workspace mounted, and only the environment variables listed in `server.env`.
The GitHub token is never passed. The proxy process reaches the sidecar through
a small trusted relay container that shares the sidecar's network namespace and
listens on a Unix socket under the data directory; no host ports are opened.

View server logs with `docker logs vibecheck-server-<session-id>` and VibeCheck
logs for start/stop/readiness failures. Sessions built before sidecar support
need a new build because their workspace was not retained.

## OpenCode worktree sessions

VibeCheck can watch a local OpenCode worktree and keep one stable preview
session updated as the worktree changes. This is for testing an agent's working
tree without pushing a branch or creating a new GitHub session.

Set `VIBECHECK_WORKTREE_ROOT` to a directory containing the worktrees, and mount
it read-only. Worktree `.git` files point at the main repository's gitdir, so the
main checkouts must also be readable at their original absolute paths:

```yaml
volumes:
  - /home/opencode/.local/share/opencode/worktree:/worktrees:ro
  - /workspace:/workspace:ro
environment:
  VIBECHECK_WORKTREE_ROOT: /worktrees
```

Choose **OpenCode worktree** in the build panel, pick a discovered worktree, and
press **Watch worktree**. The worktree's `origin` remote is matched to an existing
project; the project supplies the image, build command, and output directory.
Uncommitted and untracked files are part of the deployed source.

After creation, edits debounce for 1.5 seconds and rebuild the same session. The
previous preview stays visible while the build runs, and the iframe reloads when
the new build is published. A failed build leaves the last good preview in place.
Deleting or expiring the session stops its watcher. Worktrees removed from disk
mark their session failed on the next build attempt; the last good preview remains
until its normal expiry.

Sessions still expire seven days after their last successful build unless
**Keep preview after 7 days** is checked. Because every successful watch rebuild
refreshes that clock, an actively edited worktree stays alive; an idle one closes
like any other session. The worktree feature is disabled when
`VIBECHECK_WORKTREE_ROOT` is unset.

## Layout

```
server.mjs         HTTP server, API, sessions, SQLite
sessions.mjs       Session schema/migration, preview availability, expiry
worktrees.mjs      Worktree discovery, metadata, safe path resolution
workspace.mjs      Worktree-to-build-workspace sync
watchers.mjs       Debounced worktree change watchers
projects.mjs       Project validation, templates, SQLite overlay
builds.mjs         Git fetch + container build + static publish
sidecars.mjs       Sidecar lifecycle + HTTP/upgrade proxy
sidecar-relay.mjs  Trusted Unix-socket-to-TCP relay for sidecars
public/            Dashboard (index.html, style.css, app.js, state.mjs)
demo.mjs           Demo launcher
demo-fixtures.mjs  Demo projects/branches/builds
demo-preview/      Sample game served by the demo
sessions.test.mjs  Session migration/retention tests
worktrees.test.mjs Worktree discovery/path tests
workspace.test.mjs Worktree sync tests
watchers.test.mjs  Watcher debounce/filter tests
builds.test.mjs    Workspace preparation/publish tests
ui-state.test.mjs  Dashboard control-state tests
projects.test.mjs  Project normalization/store tests
Dockerfile         Production image
docker-entrypoint.sh
```

Run the focused project tests with `npm test`.
