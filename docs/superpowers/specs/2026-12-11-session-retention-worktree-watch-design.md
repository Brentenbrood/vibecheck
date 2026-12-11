# Session retention and OpenCode worktree watch sessions

Date: 2026-12-11
Status: Draft for approval

## Intent and why

VibeCheck sessions are shared for testing a built preview. Two gaps make them
awkward for the current workflow:

1. A preview expires seven days after its last successful build, with no way to
   keep one longer. A tester who wants a long-lived preview has to rebuild or
   lose it.
2. Testing an OpenCode worktree requires pushing a branch and building a new
   GitHub session. The tester wants one stable preview URL that redeploys
   automatically as an agent edits the worktree.

This design adds an explicit per-session **retain** flag and a second kind of
session that watches an OpenCode worktree and rebuilds in place.

## Goals

- Sessions created without retain still expire seven days after their last
  successful build, exactly as they do today.
- Retained sessions never expire their preview. Session records and feedback
  continue to behave as they do today.
- The dashboard can list OpenCode worktrees found under a configured root.
- A user can create one stable session for a chosen worktree ("Watch worktree").
- Editing the worktree queues a rebuild after a short debounce; a successful
  rebuild swaps the preview in place under the same session URL and session id.
- Worktree sessions use the existing project build configuration, matched by the
  worktree's git remote.
- Watchers are cleaned up on delete, expiry, and server shutdown, and restored
  for live worktree sessions on startup.
- Existing sessions and the demo mode keep working without configuration.

## Non-goals

- Auto-creating a session for every discovered worktree (option B). The user
  chooses a worktree explicitly.
- A live development server or hot module replacement. VibeCheck still builds a
  static output and serves it.
- Browsing arbitrary paths on the host. Only worktrees under the configured root
  are visible.
- Push/PR automation for worktree sessions. Notes, feedback, sharing, and the
  agent handoff stay the same.
- Changing the homelab deployment stack in this repository. The design documents
  the required mount; applying it is a deployment step.

## Constraints

- Production VibeCheck runs in a read-only container with only `/app/data`
  mounted. OpenCode worktrees live on the host, so the deployment must bind-mount
  the worktree root read-only and set `VIBECHECK_WORKTREE_ROOT`.
- Builds run in a separate project container and can only use paths visible under
  `VIBECHECK_HOST_DATA_DIR`. The worktree is therefore copied into a per-session
  workspace under the data directory before building.
- The existing SQLite database must migrate in place; no reset is allowed.
- The demo must continue to run with neither Docker nor a worktree root.

## Approaches considered

### Creating the session

- **A. Explicit "Watch worktree" (chosen).** The dashboard lists worktrees and
  the user picks one. One worktree maps to one stable session. Predictable, no
  surprise builds, and the user controls when a watch starts.
- **B. Auto-discover every worktree.** Starts builds for every agent worktree,
  including abandoned ones, and needs duplicate/ownership rules. Rejected.

### Getting source into the build

- **Copy the worktree into a per-session workspace (chosen).** Keeps build
  side-effects (installs, generated files) out of the user's worktree and reuses
  the existing `data/work-<id>` mount flow.
- **Bind-mount the worktree directly into the build container.** Faster, but the
  project command can mutate the worktree, and the container needs a host path
  for a source tree that VibeCheck otherwise treats as read-only. Rejected.
- **Run the project's dev server in the worktree.** No static output, long-lived
  untrusted process, and a second lifecycle to manage. Rejected.

### Detecting changes

- **Recursive `fs.watch` with a debounce (chosen).** Reacts quickly, ignores
  `.git` and `node_modules`, and needs no polling loop.
- **Poll `git status`/mtimes.** Catches fewer cases (ignored files, generated
  assets) and costs more as repositories grow. Kept only as a fallback if a watch
  cannot be established.

### Updating a watch session

- **Rebuild the same session in place (chosen).** The URL, notes, and feedback
  stay stable, which is the point of watch mode.
- **Create a new session per change.** Spams history and changes the link. Rejected.

## Data model

Add columns to `sessions` with an idempotent startup migration
(`PRAGMA table_info(sessions)` then `ALTER TABLE`):

| Column | Type | Meaning |
| --- | --- | --- |
| `source` | `TEXT NOT NULL DEFAULT 'git'` | `git` or `worktree` |
| `worktree` | `TEXT` | Relative worktree id under the configured root; null for git sessions |
| `watch` | `INTEGER NOT NULL DEFAULT 0` | Watch the worktree and rebuild automatically |
| `retain` | `INTEGER NOT NULL DEFAULT 0` | Do not expire the preview |
| `built` | `INTEGER` | Time of the last successful build; used to auto-reload the iframe |

Existing rows migrate with `source='git'`, `watch=0`, and `retain=0`. `built`
is backfilled from the existing expiry stamp, because a non-null `expires` means
a previous build succeeded: `built = expires - 604800000` when `expires` is set,
otherwise `NULL`. A failed or queued session that never succeeded therefore keeps
`built = NULL` and is never treated as having a preview.

Worktree sessions derive these values from git when created and after each
successful build:

- `repository`: normalized `owner/repo` from the worktree's `origin` remote.
- `branch`: current branch (`git symbolic-ref --short HEAD`, fallback `HEAD`).
- `sha`: current `HEAD`.
- Project: the configured project whose `repository` matches. Exactly one match
  is required; no match or an ambiguous match is an error asking the user to add
  or fix the project first.

Because a worktree build copies the working tree, uncommitted and untracked
changes are deployed. `sha` is context, not a pin, for worktree sessions.

## Worktree discovery and validation

- `VIBECHECK_WORKTREE_ROOT` is an absolute path. At startup VibeCheck resolves it
  with `realpath`; if it is unset or missing, worktree support is disabled and
  the API reports that state.
- `GET /api/worktrees` scans the root to a depth of three for directories that
  contain a `.git` file or directory, skipping `.git` and `node_modules` while
  walking. OpenCode's layout
  (`<root>/<project-hash>/<worktree-name>/`) is covered.
- Each entry returns a relative id, display name, branch, sha, repository, dirty
  state, and the matching project id/name when one exists. Absolute host paths
  are never sent to the browser.
- On create, the client sends only the relative id. The server joins it to the
  root, resolves the real path, and requires the result to stay under the root.
  Traversal and symlink escapes are rejected.
- Git metadata is read with short timeouts and `GIT_TERMINAL_PROMPT=0`; no
  network calls are made.

## Build behavior

`buildSession` gains a workspace-preparation step:

- Git sessions keep the existing init/fetch/checkout of the pinned commit.
- Worktree sessions sync the worktree into `data/work-<id>`:
  - skip `.git` and `node_modules`;
  - remove destination files that no longer exist in the source;
  - preserve an existing `node_modules` directory across rebuilds so installs
    can be incremental;
  - enforce a sane file-count and byte limit while copying;
  - fail with a clear message if the worktree path no longer exists.
- The existing Docker build, publish, and sidecar-workspace flow is unchanged
  after the workspace is ready.

Publishing changes so a watch rebuild does not blank the current preview:

- The previous `preview-<id>` directory is moved aside, the new build is renamed
  into place, then the old directory is removed.
- The build no longer deletes the release directory at the start.
- A session with a previous successful build (`built` set) keeps serving that
  preview while the next build runs. The route continues to serve until the new
  release is swapped in.

On success VibeCheck sets `status = 'ready'`, `built = Date.now()`, refreshes
`expires`, and for worktree sessions refreshes `branch` and `sha` from the
worktree. On failure it sets `status = 'failed'` and records the error, leaving
`built` and `expires` untouched.

Before a watched rebuild with a server sidecar, VibeCheck stops the sidecar so
the new workspace can replace the retained one. The next matching request starts
it lazily, as today.

### Last-good preview model

Status and preview availability are intentionally separate. `built` records the
last successful build; status records the latest attempt.

A preview is available when all of these are true:

- `built IS NOT NULL` (at least one build succeeded);
- the session is not `expired`;
- `retain = 1` or `expires > Date.now()`.

This applies regardless of whether the latest attempt is `ready`, `building`, or
`failed`. Therefore:

- A watch rebuild keeps serving the previous release while the new one builds.
- A failed rebuild shows the error and still serves the last good release until
  the seven-day clock runs out.
- A first build that fails has `built = NULL`, so no iframe is shown.

`publicSession` uses this rule for the `preview` URL, and the preview route
serves a session whenever this rule passes and the preview directory exists.
The preview route no longer requires `status === 'ready'`.

`expire()` selects any session where `built IS NOT NULL`, `retain = 0`, and
`expires <= Date.now()`. That includes failed sessions with an old good preview,
not only ready ones. On expiry it stops the watcher, removes the preview and
runtime artifacts, and sets `status = 'expired'`.

On startup, interrupted `building` sessions are requeued. Their preview directory
is only deleted when `built IS NULL`; a watch session with a last good release
keeps serving it through the restart.

## Retention and expiry

- The build form has a "Keep preview after 7 days" checkbox, sent as `retain` on
  session creation.
- The session inspector also has a retain checkbox. Changing it calls
  `POST /api/sessions/:id/retain` with `{ "retain": true|false }`.
- `expire()` selects sessions where `built IS NOT NULL`, `retain = 0`, and
  `expires <= Date.now()`. Retained sessions keep their preview files and keep
  their current status.
- Enabling retain on a session whose timestamp has passed but which has not yet
  been swept rescues it: the preview is still on disk and the new rule serves it.
  Enabling retain on an already-`expired` session does not recreate files; the UI
  says a rebuild is required.
- Disabling retain applies the seven-day rule immediately. If `expires` is
  already in the past, the retain endpoint expires the session right away instead
  of granting a fresh week. The UI confirms this before turning retain off for an
  overdue session.
- `expires` always means "last successful build + seven days"; retain only
  bypasses the comparison, so turning retain on and off cannot extend the clock.
- Watch sessions default to `retain = 0`. Every successful rebuild refreshes
  their seven-day clock, so an actively edited worktree stays alive. An idle
  watch session expires like any other and its watcher stops; rebuilding it
  re-arms the watcher.

## Watch lifecycle

- An in-memory `watchers` map is keyed by session id.
- `startWatcher(id)` resolves the worktree, establishes a recursive `fs.watch`,
  and ignores paths containing `.git` or `node_modules`, plus the project output
  directory when known.
- Events debounce for 1.5 seconds. `requestWatchBuild(id)` then:
  - does nothing if the session is missing, not watched, or expired;
  - records a pending request if the session is already queued or building;
  - otherwise marks the session `queued`, clears the previous error, and calls
    `pump()`.
- When a build finishes, `pump()` re-queues any session with a pending watch
  request.
- A ready watch session can be rebuilt manually (in addition to automatic
  changes). The rebuild action stops the sidecar, queues the build, and re-arms
  the watcher on success. Git sessions keep the existing rule that only
  `expired` and `failed` sessions can be rebuilt.
- One non-expired watch session exists per worktree. If a create request targets
  a worktree that already has one, the API returns the existing session id with
  `existing: true` instead of starting a second watcher. If the existing session
  is `expired`, a new session is created. Retain is changed on the existing
  session rather than by creating a duplicate.
- Watchers start after a worktree session is created or rebuilt, and on startup
  for existing non-expired worktree sessions whose path still exists. That
  includes `ready` and `failed` sessions, so a failed build retries on the next
  edit after a restart.
- Watchers stop on delete, on expiry, when the session is marked failed because
  the worktree disappeared, and on server shutdown. A failed build from ordinary
  code errors keeps the watcher alive so the next edit retries.
- If `fs.watch` cannot be established, VibeCheck logs the error and falls back to
  a low-frequency mtime check rather than failing the session.

## API changes

- `GET /api/worktrees` returns
  `{ configured: boolean, worktrees: [{ id, name, branch, sha, repository, dirty, project, projectName }] }`.
- `POST /api/sessions` accepts either:
  - `{ project, branch, retain? }`, or
  - `{ worktree, retain? }`.
  Mixing both sources is a validation error. Worktree values are re-read on the
  server; client-supplied repository/sha values are ignored. A worktree that
  already has a non-expired watch session returns `{ id, existing: true }` (200)
  and starts no additional watcher.
- `GET /api/sessions` includes `retain`, `watch`, and `source` so history can
  show watch sessions.
- `GET /api/sessions/:id` includes `retain`, `watch`, `source`, `worktree`, and
  `built` through `publicSession`.
- `POST /api/sessions/:id/retain` toggles retention.
- `POST /api/sessions/:id/rebuild` accepts watch sessions and re-arms the watcher
  after a successful rebuild. If the worktree is gone, it returns `409`.
- Delete and expiry stop the watcher and remove preview, workspace, and sidecar
  artifacts as they do today.

## Dashboard changes

### Build panel

- Add a source selector: **GitHub branch** / **OpenCode worktree**.
- GitHub mode keeps the current project and branch controls.
- Worktree mode shows a worktree select with entries such as
  `clever-lagoon · feature/menu-splash-screen · towerofsteaks-web`, a **Refresh**
  chip, and a short hint when the root is not configured or no worktrees exist.
- Worktrees with no matching project are listed but cannot be selected for a
  build; the hint says to add the matching project first.
- Add the **Keep preview after 7 days** checkbox next to the primary button.
- The primary button reads **Build preview** in GitHub mode and **Watch
  worktree** in worktree mode.

### Session inspector

- Show a **Watching worktree** label and the worktree name for watch sessions,
  plus the last successful deploy time.
- Add the retain checkbox with the current state.
- Keep the existing status badge, commit pill, share, handoff, rebuild, and
  delete actions.

### Live preview

- Poll faster for watch sessions (about every two seconds).
- Keep the iframe mounted while a watch rebuild runs, and show the building
  status in the badge/toolbar rather than blanking the stage.
- Reload the iframe when `built` changes, using a `?v=<built>` query on the
  preview URL so the browser fetches the new output.
- Show a clear message when a watch session is failed or its worktree has
  disappeared.

## Configuration and deployment

Add `VIBECHECK_WORKTREE_ROOT` to the documented environment variables. The
feature is disabled when it is unset or the path does not exist.

Production needs read-only access to the host worktree root and to the workspace
root that holds the main repository gitdirs, for example:

```yaml
services:
  vibecheck:
    environment:
      VIBECHECK_WORKTREE_ROOT: /worktrees
    volumes:
      - ${VIBECHECK_WORKTREE_HOST_DIR:-/home/opencode/.local/share/opencode/worktree}:/worktrees:ro
      - ${VIBECHECK_WORKSPACE_HOST_DIR:-/workspace}:/workspace:ro
```

The homelab stack in `/workspace/homelab/support` is updated with these settings
and the matching `.env.example` entries as part of this work.

The container already runs as `VIBECHECK_UID`/`VIBECHECK_GID`, so the mounts must
be readable by that user. Worktree source is copied into `data/work-<id>`; the
worktree and workspace mounts are never written.

## Deployment metadata access

Worktree `.git` files point at the main repository's gitdir, which lives outside
the worktree root. On this host, for example:

```text
/home/opencode/.local/share/opencode/worktree/418591/clever-lagoon/.git
  -> gitdir: /workspace/towerofsteaks-web/.git/worktrees/clever-lagoon
```

A container that mounts only the worktree root cannot run `git` metadata
commands, so it cannot report branch/sha/dirty state or match a project by its
remote. The chosen deployment mounts the workspace root read-only at the same
absolute path:

```yaml
volumes:
  - ${VIBECHECK_WORKTREE_HOST_DIR:-/home/opencode/.local/share/opencode/worktree}:/worktrees:ro
  - /workspace:/workspace:ro
```

The homelab stack in `/workspace/homelab/support` is updated alongside this app:
`VIBECHECK_WORKTREE_ROOT=/worktrees`, the worktree-root bind, the read-only
workspace bind, and the documented variables in `.env.example`. The workspace
mount is read-only; builds still copy source into `data/work-<id>` and never write
to it. VibeCheck already holds the Docker socket, so read-only source access adds
little practical exposure.

If the workspace path differs, `VIBECHECK_WORKSPACE_HOST_DIR` can override the
left side of the mount. The container path must stay `/workspace` because the
worktree `.git` files contain absolute host paths.

## Failure handling

- Root unset or missing: worktree API reports disabled; UI explains the
  configuration; GitHub sessions are unaffected.
- Worktree missing at creation: `404`/`409` with a readable message.
- Worktree disappears later: the next build fails, the session shows the error,
  the watcher stops, and the last good preview remains until expiry.
- No matching or ambiguous project: creation is rejected with a message.
- Build already running: the change is marked pending and rebuilt once the
  current build finishes, so rapid edits collapse into the next build.
- Project deleted while watched: rebuilds fail the same way removed GitHub
  projects do today; the user can delete or re-add the project.
- Retain toggled during a build: the flag is stored immediately; the success
  handler writes `expires` but retention is checked by `expire()`.

## Demo mode

With no `VIBECHECK_WORKTREE_ROOT`, the demo shows the worktree source as
unconfigured and all existing demo flows keep working. Watch builds are exercised
by tests with temporary git repositories rather than by changing the demo game.

## Testing and verification

- `node --check` for every changed module.
- Database migration is idempotent across repeated startups.
- Worktree discovery finds nested worktrees, ignores `.git`/`node_modules`, and
  parses repository/branch/sha.
- Path validation rejects `..`, absolute paths, and symlink escapes.
- Workspace sync copies changes, deletes removed files, preserves
  `node_modules`, and skips `.git`.
- Retention tests: retained sessions are skipped by expiry; unretained sessions
  expire; toggling retain updates the stored flag.
- Manual verification with a temporary git worktree and a temporary worktree
  root: create a watch session, edit a file, confirm one debounced rebuild, a
  stable session id, and an updated `built` value.
- Manual demo check: `node demo.mjs` still serves the dashboard and builds a
  normal session with no worktree configuration.
- Expiry check with manipulated timestamps for both retained and unretained
  sessions.

## Decisions made in this design

- **Retain** pauses preview expiry; it does not delete or preserve session
  records differently. Records still remain until explicitly deleted, as today.
- **Close** means the existing expire behavior: mark `expired` and remove preview
  and runtime artifacts, keeping the session record and feedback.
- The worktree root is configured explicitly and mounted read-only.
- The workspace root is mounted read-only at the same absolute path so worktree
  git metadata resolves; the homelab compose and env example are updated with
  this mount, the worktree-root mount, and `VIBECHECK_WORKTREE_ROOT`.
- Retention defaults to off, including for watch sessions.
- Build settings are matched from the existing project configuration, not
  entered a second time.
- Status and preview availability are separate. `built` records the last
  successful build, and a failed or in-progress rebuild keeps serving that
  release until it expires.
- Turning retain off applies the seven-day rule immediately; it never grants a
  new week.
- A worktree has at most one non-expired watch session; a duplicate create
  returns the existing session.
- A ready watch session can be rebuilt manually. Git sessions keep their existing
  rebuild rules.
- The startup migration derives `built` from `expires` (or leaves it null),
  rather than treating every historical row as successfully built.
