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
| `VIBECHECK_GITHUB_TOKEN` | GitHub token (Contents: Read, Pull requests: Read) |
| `VIBECHECK_GITHUB_TOKEN_FILE` | Path to a file containing the GitHub token |
| `VIBECHECK_HOST_DATA_DIR` | Host path of the data dir for build bind mounts |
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

## Layout

```
server.mjs         HTTP server, API, sessions, SQLite
builds.mjs         Git fetch + container build + static publish
public/            Dashboard (index.html, style.css, app.js)
demo.mjs           Demo launcher
demo-fixtures.mjs  Demo projects/branches/builds
demo-preview/      Sample game served by the demo
Dockerfile         Production image
docker-entrypoint.sh
```
