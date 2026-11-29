# Execution Plan: VibeCheck Separation, Redesign & Feature Enhancements

## 1. Overview & Objectives
1. **Separate Project**: Extract the webapp source code and container build files from `/workspace/homelab/support` into `/workspace/vibecheck`, keeping the homelab deployment stack in `/workspace/homelab/support` pointing to `/workspace/vibecheck`.
2. **Rebrand to VibeCheck**: Update UI branding, container naming, logging, and environment variables to `VibeCheck` / `VIBECHECK_*` while preserving backwards compatibility with `SUPPORT_*` environment variables and domains.
3. **Session Deletion**: Add full backend and frontend support for deleting sessions (cleaning up SQLite records, preview directories, and any active build containers/workspaces).
4. **Resizable & Collapsible Sidebar Layout**: Redesign the UI into a full-viewport application shell with a draggable, collapsible sidebar for controls, PR notes, and feedback so the preview iframe gets maximum screen space.
5. **GitHub Theme & Dark Mode**: Implement a GitHub Primer-inspired Light theme by default with a persisted Dark mode toggle.
6. **Small Easy-Win Features**:
   - Preview toolbar with **Reload preview** button and **Device viewport presets** (`Full`, `Tablet 768×1024`, `Mobile 375×667`).
   - **Collapsible sidebar toggle** (button + `Ctrl/Cmd + B` shortcut).
   - **Status badges**, **click-to-copy commit SHA**, **relative timestamps**, and a **live elapsed build timer** with adaptive polling.

---

## 2. Directory & File Migration Plan

### A. Create `/workspace/vibecheck` (Standalone Application Repo)
Move/create the application files in `/workspace/vibecheck`:
- `/workspace/vibecheck/package.json` *(new)* — `"name": "vibecheck"`, `"type": "module"`, `"engines": { "node": ">=24" }`, scripts for `start` and `demo`.
- `/workspace/vibecheck/server.mjs` *(moved & updated from `/workspace/homelab/support/server.mjs`)*
- `/workspace/vibecheck/builds.mjs` *(moved & updated from `/workspace/homelab/support/builds.mjs`)*
- `/workspace/vibecheck/demo.mjs` *(moved & updated from `/workspace/homelab/support/demo.mjs`)*
- `/workspace/vibecheck/demo-fixtures.mjs` *(moved from `/workspace/homelab/support/demo-fixtures.mjs`)*
- `/workspace/vibecheck/demo-preview/` *(moved from `/workspace/homelab/support/demo-preview/`)*
  - `index.html`, `game.js`, `game.css`
- `/workspace/vibecheck/public/` *(moved & redesigned from `/workspace/homelab/support/public/`)*
  - `index.html`, `app.js`, `style.css`
- `/workspace/vibecheck/projects.json` *(copied default config for standalone runs)*
- `/workspace/vibecheck/Dockerfile` *(moved from `/workspace/homelab/support/Dockerfile`)*
- `/workspace/vibecheck/docker-entrypoint.sh` *(moved & updated from `/workspace/homelab/support/docker-entrypoint.sh`)*
- `/workspace/vibecheck/.dockerignore` *(moved from `/workspace/homelab/support/.dockerignore`)*
- `/workspace/vibecheck/.gitignore` *(moved from `/workspace/homelab/support/.gitignore`)*
- `/workspace/vibecheck/start-demo.cmd` *(moved & updated from `/workspace/homelab/support/start-demo.cmd`)*
- `/workspace/vibecheck/README.md` *(standalone documentation for VibeCheck)*

### B. Update `/workspace/homelab/support` (Homelab Deployment Stack)
Remove the migrated app source files (`server.mjs`, `builds.mjs`, `demo.mjs`, `demo-fixtures.mjs`, `demo-preview/`, `public/`, `Dockerfile`, `docker-entrypoint.sh`, `.dockerignore`, `start-demo.cmd`) from `/workspace/homelab/support` and retain/update the deployment files:
- `/workspace/homelab/support/compose.yaml` — Update `build: /workspace/vibecheck` (or `${VIBECHECK_BUILD_CONTEXT:-../../vibecheck}`), pass `VIBECHECK_*` and fallback `SUPPORT_*` environment variables, and include `vibecheck.local.lan` alongside existing Caddy labels.
- `/workspace/homelab/support/.env.example` — Document `VIBECHECK_*` variables alongside legacy `SUPPORT_*` compatibility notes.
- `/workspace/homelab/support/projects.json` — Mounted read-only into `/app/projects.json`.
- `/workspace/homelab/support/README.md` — Update deployment documentation to reference `/workspace/vibecheck`.
- `/workspace/homelab/support/data/.gitkeep` & `/workspace/homelab/support/secrets/.gitkeep` — Unchanged.

---

## 3. Backend Changes (`/workspace/vibecheck`)

### Step 3.1: Environment Variable & Branding Updates (`server.mjs`, `builds.mjs`, `docker-entrypoint.sh`, `demo.mjs`)
1. **`env` resolution helper in `server.mjs`**:
   - Read `VIBECHECK_*` variables first and fall back to `SUPPORT_*`:
     - `VIBECHECK_HOST` ?? `SUPPORT_HOST`
     - `VIBECHECK_HOSTS` ?? `SUPPORT_HOSTS`
     - `VIBECHECK_PREVIEW_DOMAIN` ?? `SUPPORT_PREVIEW_DOMAIN`
     - `VIBECHECK_PREVIEW_DOMAINS` ?? `SUPPORT_PREVIEW_DOMAINS`
     - `VIBECHECK_PUBLIC_PORT` ?? `SUPPORT_PUBLIC_PORT` (default `'8443'`)
     - `VIBECHECK_DATA_DIR` ?? `SUPPORT_DATA_DIR`
     - `VIBECHECK_GITHUB_TOKEN` ?? `SUPPORT_GITHUB_TOKEN`
     - `VIBECHECK_GITHUB_TOKEN_FILE` ?? `SUPPORT_GITHUB_TOKEN_FILE`
2. **`docker-entrypoint.sh`**:
   - Support `VIBECHECK_UID` / `SUPPORT_UID`, `VIBECHECK_GID` / `SUPPORT_GID`, and `VIBECHECK_DATA_DIR` / `SUPPORT_DATA_DIR`.
3. **`builds.mjs`**:
   - Use `VIBECHECK_HOST_DATA_DIR || SUPPORT_HOST_DATA_DIR || data` for bind-mounting workspace directories.
   - Prefix build containers with `vibecheck-${session.id}` and label with `homelab.vibecheck.build=true`.
   - In `clearBuilds(data)`, clean up containers matching either `label=homelab.vibecheck.build=true` or `label=homelab.support.build=true`.
   - Export a new `stopBuildContainer(sessionId)` helper that removes `vibecheck-${sessionId}` (and `support-${sessionId}`) plus `work-${sessionId}` and `staging-${sessionId}` if a session is deleted mid-build.
4. **`demo.mjs`**:
   - Configure `VIBECHECK_HOSTS: 'vibecheck.localhost,playtests.localhost'` and `VIBECHECK_PREVIEW_DOMAIN: 'builds.localhost'` on port `4170`.

### Step 3.2: Session Deletion Endpoint (`server.mjs`)
1. **Route handling**:
   - Support `DELETE /api/sessions/:id` (and `POST /api/sessions/:id/delete`).
   - Validate request `Origin` header against `dashboardOrigins` (same CSRF protection as `readBody`).
   - Verify `:id` matches UUID format and exists in `sessions`.
2. **Cleanup sequence**:
   - Delete associated rows in SQLite within a transaction:
     ```js
     db.prepare('DELETE FROM feedback WHERE session = ?').run(id);
     db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
     ```
   - Remove the published preview folder: `await rm(join(data, 'preview-' + id), { recursive: true, force: true })`.
   - If the session status was `building` (and not in demo mode), call `await stopBuildContainer(id)` to kill/remove the container and temporary build folders.
   - In `pump()`, before and after `buildSession` resolves/rejects, check `sessionById.get(session.id)` before writing status updates or publishing so a session deleted mid-build does not leave orphaned files or log spurious errors.
   - Return `200` with `{ id, deleted: true }`.

---

## 4. Frontend UI & Theme Architecture (`/workspace/vibecheck/public/`)

### Step 4.1: Resizable & Collapsible Sidebar Layout (`index.html` & `style.css`)
Replace the single-column stacked layout with a full-viewport (`100dvh`) split workspace:

```
+-----------------------------------+--+--------------------------------------------------+
| VibeCheck          [Theme] [Hide] |  | [=] Project / branch  [Ready] 1a2b3c4  | Devices |
|-----------------------------------|  |     [Reload] [New Tab] [Fullscreen]              |
| Session History: [Select...    v] |  |--------------------------------------------------|
| Project: [Tower of Steaks      v] |  |                                                  |
| Branch:  [main                 v] |R |                                                  |
| [        Build preview          ] |E |                                                  |
|-----------------------------------|S |                                                  |
| ACTIVE SESSION                    |I |               APPLICATION PREVIEW                |
| Tower of Steaks / main    [Ready] |Z |                    (iframe)                      |
| 1a2b3c4d (Copy) · 2m ago          |E |            Maximized available space             |
| [Copy link] [Agent] [Delete]      |R |                                                  |
|-----------------------------------|  |                                                  |
| v What to test                    |  |                                                  |
|   [Open Pull Request]             |  |                                                  |
|   PR Description...               |  |                                                  |
|   Session Note: [textarea] [Save] |  |                                                  |
|-----------------------------------|  |                                                  |
| v Feedback (2)                    |  |                                                  |
|   [Bug v] [textarea] [Add]        |  |                                                  |
|   - Bug · Anonymous · 1m ago      |  |                                                  |
+-----------------------------------+--+--------------------------------------------------+
```

1. **Sidebar (`<aside id="sidebar">`)**:
   - Controlled via CSS variable `--sidebar-width: 380px` (clamped between `280px` and `min(640px, 65vw)`).
   - Persists width in `localStorage.getItem('vibecheck:sidebar-width')`.
   - Collapsible via `.sidebar-collapsed` class on `<body>` (persisted in `localStorage.getItem('vibecheck:sidebar-collapsed')`), triggered by button or `Ctrl/Cmd + B`.
   - Contains:
     - **App Header**: Brand mark + `VibeCheck` title, theme toggle button (Sun/Moon icon + label), and collapse sidebar button.
     - **Build & History Panel**: Session history `<select>`, project `<select>`, branch `<select>`, and primary `#build-button`.
     - **Status Notice Banner (`#notice`)**.
     - **Session Inspector (`#session-sidebar`)**:
       - Header with project/branch name, color-coded status badge, clickable commit SHA pill (copies full SHA), creation time, and live build timer.
       - Action buttons: `Copy link` (`#share`), `Copy for agent` (`#handoff`), and `Delete` (`#delete-session` with `.btn-danger` styling).
       - Collapsible `<details class="sidebar-section" open>` for **What to test** (PR link, rendered markdown description, session note form).
       - Collapsible `<details class="sidebar-section" open>` for **Feedback** (feedback count badge, add feedback form, feedback list with category badges).
2. **Drag Resizer (`<div id="resizer">`)**:
   - Vertical drag handle between `#sidebar` and `#workspace`.
   - On `pointerdown`, adds a `.is-resizing` class to `<body>` (which sets `pointer-events: none` on `iframe` and `user-select: none` so mouse movement over the iframe doesn't lose tracking).
   - Double-clicking `#resizer` resets `--sidebar-width` to `380px`.
   - Keyboard accessible (`ArrowLeft` / `ArrowRight` adjusts width by `16px`).
3. **Main Preview Workspace (`<main id="workspace">`)**:
   - **Preview Toolbar (`<header class="preview-toolbar">`)**:
     - Sidebar expand toggle button (shown when sidebar is collapsed).
     - Active session summary (or `"No session selected"`).
     - Device viewport switcher group (`Full`, `Tablet`, `Mobile`) setting `data-viewport="full|tablet|mobile"` on `#viewport-stage`.
     - Action controls: `#reload-preview` (Reload), `#open` (Open in new tab), `#fullscreen` (Fullscreen), `#retry` (Rebuild commit), `#download-error` (Download error log).
   - **Viewport Stage (`#viewport-stage` & `#viewport`)**:
     - Takes `flex: 1; min-height: 0;`.
     - Houses the empty state prompt (when no session is loaded), build status state (`#preview-state` + live elapsed timer), build error output (`#error`), or the sandboxed `<iframe>`.

### Step 4.2: GitHub Light (Default) & Dark Mode Theme (`style.css` & `app.js`)
1. **CSS Custom Properties**:
   - Default `:root, [data-theme="light"]` uses GitHub Primer Light tokens (`#ffffff` main bg, `#f6f8fa` sidebar/toolbar bg, `#d0d7de` borders, `#1f2328` text, `#656d76` muted text, `#1f883d` primary green buttons, `#0969da` links/accents, `#cf222e` danger).
   - `[data-theme="dark"]` uses GitHub Primer Dark tokens (`#0d1117` main bg, `#161b22` sidebar/toolbar bg, `#30363d` borders, `#e6edf3` text, `#8b949e` muted text, `#238636` primary green buttons, `#2f81f7` links/accents, `#f85149` danger).
2. **Theme Initialization & Toggle**:
   - Inline `<script>` or immediate module initialization reads `localStorage.getItem('vibecheck:theme')` (defaulting to `'light'`) and sets `document.documentElement.dataset.theme` to prevent flash of wrong theme.
   - `#theme-toggle` button switches between `'light'` and `'dark'` and updates `localStorage`.

### Step 4.3: Frontend Logic & Easy-Win Features (`app.js`)
1. **Delete Session Flow**:
   - Clicking `#delete-session` prompts confirmation (`confirm('Delete this session and its preview files?')`), sends `DELETE /api/sessions/${current.id}`, reloads the session history dropdown, navigates to `/`, and displays `"Session deleted."`.
2. **Preview Toolbar Controls**:
   - **Reload Preview**: `#reload-preview` reloads the iframe (`frame.src = current.preview`).
   - **Device Viewport Presets**: Buttons for `Full`, `Tablet` (`768px × 1024px`), and `Mobile` (`375px × 667px`) toggle active state and resize `#viewport` within `#viewport-stage`.
3. **Status Badges, Copy SHA & Live Build Timer**:
   - Render semantic status badge (`queued`, `building`, `ready`, `failed`, `expired`).
   - Clicking the commit SHA button copies `current.sha` to clipboard with notice `"Commit SHA copied."`.
   - When `current.status` is `queued` or `building`, run a `1s` interval updating the elapsed build time (`Math.floor((Date.now() - current.created) / 1000) + 's'`) in the status message and poll `/api/sessions/:id` every `1.5s` (falling back to `4s` otherwise).

---

## 5. Verification & Testing Plan
1. **Syntax & Static Checks**:
   - Run `node --check /workspace/vibecheck/server.mjs` and `node --check /workspace/vibecheck/builds.mjs`.
2. **Functional & API Verification (Demo Mode)**:
   - Launch `node /workspace/vibecheck/demo.mjs` and test against `http://vibecheck.localhost:4170`:
     - `GET /` serves the updated VibeCheck HTML, CSS, and JS.
     - `GET /api/projects` and `GET /api/projects/tower-of-steaks/branches` return projects and branches.
     - `POST /api/sessions` creates and builds a session.
     - `POST /api/sessions/:id/note` and `POST /api/sessions/:id/feedback` save notes and feedback.
     - `DELETE /api/sessions/:id` deletes the session, removes its preview directory from `.demo-data`, and returns `404` on subsequent `GET /api/sessions/:id`.
3. **Homelab Compose Validation**:
   - Verify `/workspace/homelab/support/compose.yaml` with `docker compose config` to ensure all variable interpolations and build paths resolve cleanly.
