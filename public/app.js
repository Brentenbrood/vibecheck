import { manualRebuildVisible, sourceModeState } from './state.mjs';

const el = id => document.getElementById(id);
let projects = new Map();
let current;
let frame;
let branchRequest = 0;
let viewRequest = 0;
let sessionRequest = 0;
let noticeTimer;
let polling = false;
let lastPoll = 0;

const THEME_KEY = 'vibecheck:theme';
const SIDEBAR_WIDTH_KEY = 'vibecheck:sidebar-width';
const SIDEBAR_COLLAPSED_KEY = 'vibecheck:sidebar-collapsed';
const DEFAULT_SIDEBAR_WIDTH = 380;
const MIN_SIDEBAR_WIDTH = 280;
const statusLabels = {
  queued: 'Queued',
  building: 'Building',
  ready: 'Ready',
  failed: 'Failed',
  expired: 'Expired',
};
const defaultProjectTemplate = {
  image: 'docker.io/library/node:24-bookworm',
  command: 'npm ci --no-audit --no-fund && npm run build',
  output: 'dist',
};
const projectName = id => projects.get(id)?.name || id;
let editingProject;
let repositorySearchRequest = 0;
let repositoryTemplateRequest = 0;
let repositorySearchTimer;
let worktreesLoaded = false;

function notice(message, clear = false) {
  clearTimeout(noticeTimer);
  el('notice').textContent = message;
  if (clear) noticeTimer = setTimeout(() => { el('notice').textContent = ''; }, 3500);
}

async function api(path, data, method) {
  let options = {};
  if (data !== undefined) {
    options = { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) };
  } else if (method) {
    options = { method };
  }
  const response = await fetch('/api/' + path, options);
  if (!response.headers.get('Content-Type')?.includes('application/json')) {
    throw new Error('Reload the dashboard to continue.');
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function act(id, event, fn) {
  el(id).addEventListener(event, async e => {
    e.preventDefault();
    const button = event === 'submit' ? e.submitter : e.currentTarget;
    if (button) button.disabled = true;
    try {
      await fn(e);
    } catch (error) {
      notice(error.message);
    } finally {
      if (button) button.disabled = false;
    }
  });
}

/* Theme */
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const dark = theme === 'dark';
  const toggle = el('theme-toggle');
  toggle.textContent = dark ? 'Light' : 'Dark';
  toggle.setAttribute('aria-pressed', String(dark));
  toggle.title = dark ? 'Switch to light theme' : 'Switch to dark theme';
}

el('theme-toggle').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem(THEME_KEY, next); } catch (error) {}
});
let storedTheme;
try { storedTheme = localStorage.getItem(THEME_KEY); } catch (error) {}
applyTheme(storedTheme === 'dark' || storedTheme === 'light'
  ? storedTheme
  : (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'));

/* Sidebar: collapse + resize */
const maxSidebarWidth = () => Math.min(640, Math.round(window.innerWidth * 0.65));

function setSidebarWidth(px, persist) {
  const width = Math.round(Math.min(Math.max(px, MIN_SIDEBAR_WIDTH), maxSidebarWidth()));
  document.documentElement.style.setProperty('--sidebar-width', width + 'px');
  if (persist) {
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, width + 'px'); } catch (error) {}
  }
}

function isCollapsed() {
  return document.documentElement.dataset.sidebarCollapsed === '1';
}

function setCollapsed(collapsed, persist) {
  if (collapsed) document.documentElement.dataset.sidebarCollapsed = '1';
  else delete document.documentElement.dataset.sidebarCollapsed;
  if (persist) {
    try { localStorage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? '1' : '0'); } catch (error) {}
  }
}

el('sidebar-collapse').addEventListener('click', () => setCollapsed(true, true));
el('sidebar-expand').addEventListener('click', () => setCollapsed(false, true));
document.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'b') {
    event.preventDefault();
    setCollapsed(!isCollapsed(), true);
  }
});

const resizer = el('resizer');
let resizing = false;
resizer.addEventListener('pointerdown', event => {
  if (isCollapsed()) return;
  resizing = true;
  try { resizer.setPointerCapture(event.pointerId); } catch (error) {}
  document.body.classList.add('is-resizing');
});
resizer.addEventListener('pointermove', event => {
  if (!resizing) return;
  setSidebarWidth(event.clientX, false);
});
function endResize() {
  if (!resizing) return;
  resizing = false;
  document.body.classList.remove('is-resizing');
  const width = parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width'));
  if (Number.isFinite(width)) setSidebarWidth(width, true);
}
resizer.addEventListener('pointerup', endResize);
resizer.addEventListener('pointercancel', endResize);
resizer.addEventListener('dblclick', () => setSidebarWidth(DEFAULT_SIDEBAR_WIDTH, true));
resizer.addEventListener('keydown', event => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  const width = parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width'));
  const base = Number.isFinite(width) ? width : DEFAULT_SIDEBAR_WIDTH;
  setSidebarWidth(base + (event.key === 'ArrowRight' ? 16 : -16), true);
});
window.addEventListener('resize', () => {
  const width = parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width'));
  if (Number.isFinite(width)) setSidebarWidth(width, false);
});
(function initSidebar() {
  const width = parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width'));
  if (Number.isFinite(width)) setSidebarWidth(width, false);
})();

/* Viewport presets */
const viewportButtons = document.querySelectorAll('.viewport-group [data-viewport]');
viewportButtons.forEach(button => {
  button.addEventListener('click', () => {
    el('viewport-stage').dataset.viewport = button.dataset.viewport;
    viewportButtons.forEach(item => item.classList.toggle('is-active', item === button));
  });
});

function formatRelative(timestamp) {
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return seconds + 's ago';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + 'm ago';
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + 'h ago';
  return Math.round(hours / 24) + 'd ago';
}

function renderDescription(markdown) {
  const result = document.createDocumentFragment();
  let block;
  let code;
  for (const line of (markdown || '').split('\n')) {
    if (line.startsWith('```')) {
      if (!code) {
        code = result.appendChild(document.createElement('pre'));
      } else {
        code = null;
      }
      block = null;
      continue;
    }
    if (code) {
      code.append(document.createTextNode(line + '\n'));
      continue;
    }
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    const item = /^[*+-]\s+(.+)$/.exec(line);
    if (heading) {
      result.appendChild(document.createElement('h3')).textContent = heading[1];
      block = null;
    } else if (item) {
      if (block?.tagName !== 'UL') block = result.appendChild(document.createElement('ul'));
      block.appendChild(document.createElement('li')).textContent = item[1];
    } else if (line.trim()) {
      if (block?.tagName !== 'P') block = result.appendChild(document.createElement('p'));
      block.append(document.createTextNode(line + ' '));
    } else {
      block = null;
    }
  }
  el('description').replaceChildren(result);
}

async function loadBranches(selected) {
  const request = ++branchRequest;
  const project = el('project').value;
  const gitMode = el('source').value !== 'worktree';
  if (gitMode) el('build-button').disabled = true;
  if (!project || !projects.has(project)) {
    el('branch').replaceChildren(new Option('Select a project', ''));
    return;
  }
  el('branch').replaceChildren(new Option('Loading branches…', ''));
  try {
    const branches = await api('projects/' + project + '/branches');
    if (request !== branchRequest) return;
    el('branch').replaceChildren(new Option('Select a branch', ''), ...branches.map(branch => new Option(branch.name, branch.name)));
    if (branches.some(branch => branch.name === selected)) el('branch').value = selected;
  } catch (error) {
    if (request !== branchRequest) return;
    el('branch').replaceChildren(new Option('Branches unavailable', ''));
    notice(error.message);
  } finally {
    if (request === branchRequest) {
      el('build-button').disabled = gitMode ? false : !el('worktree').value;
    }
  }
}

function updateProjectControls() {
  const project = projects.get(el('project').value);
  el('project-edit').disabled = !project;
}

async function loadProjects(selected) {
  const list = await api('projects');
  projects = new Map(list.map(project => [project.id, project]));
  const previous = selected ?? el('project').value;
  el('project').replaceChildren(...list.map(project => new Option(project.name, project.id)));
  if (previous && projects.has(previous)) el('project').value = previous;
  else if (list.length) el('project').value = list[0].id;
  updateProjectControls();
}

function updateBuildButton() {
  if (el('source').value === 'worktree') {
    el('build-button').disabled = !el('worktree').value;
  }
}

async function loadWorktrees() {
  worktreesLoaded = true;
  el('worktree').replaceChildren(new Option('Loading worktrees…', ''));
  try {
    const result = await api('worktrees');
    if (!result.configured) {
      el('worktree').replaceChildren(new Option('Worktree access is not configured', ''));
      el('worktree-hint').textContent = 'Set VIBECHECK_WORKTREE_ROOT and mount the OpenCode worktree root.';
      return;
    }
    if (!result.worktrees.length) {
      el('worktree').replaceChildren(new Option('No OpenCode worktrees found', ''));
      el('worktree-hint').textContent = 'No worktrees were found under the configured root.';
      return;
    }
    const options = [new Option('Select a worktree', '')];
    let unmatched = 0;
    let dirty = 0;
    for (const worktree of result.worktrees) {
      const option = new Option(
        worktree.name + ' · ' + (worktree.branch || 'unknown') + ' · '
          + (worktree.projectName || worktree.repository || 'no matching project')
          + (worktree.dirty ? ' (uncommitted changes)' : ''),
        worktree.id,
      );
      option.disabled = !worktree.project;
      if (!worktree.project) unmatched++;
      if (worktree.dirty) dirty++;
      options.push(option);
    }
    el('worktree').replaceChildren(...options);
    el('worktree-hint').textContent = unmatched
      ? 'Add a matching project before watching ' + unmatched + ' unmatched worktree(s).'
      : dirty ? 'Uncommitted changes in a worktree are deployed automatically.' : '';
    updateBuildButton();
  } catch (error) {
    el('worktree').replaceChildren(new Option('Worktrees unavailable', ''));
    el('worktree-hint').textContent = error.message;
  }
}

function setSourceMode(mode) {
  const state = sourceModeState(mode);
  el('source').value = mode;
  el('git-source').hidden = mode !== 'git';
  el('worktree-source').hidden = mode === 'git';
  el('project').disabled = state.projectDisabled;
  el('branch').disabled = state.branchDisabled;
  el('worktree').disabled = state.worktreeDisabled;
  el('project').required = state.projectRequired;
  el('branch').required = state.branchRequired;
  el('worktree').required = state.worktreeRequired;
  el('build-button').textContent = state.buttonLabel;
  if (mode !== 'git') {
    el('build-button').disabled = !el('worktree').value;
    if (!worktreesLoaded) loadWorktrees().catch(error => notice(error.message));
  } else {
    el('build-button').disabled = false;
  }
}

async function loadHistory() {
  const sessions = await api('sessions');
  el('history').replaceChildren(new Option('Select a session', ''), ...sessions.map(session => {
    const label = session.source === 'worktree'
      ? projectName(session.project) + ' / ' + (session.worktree || 'worktree') + ' / watch'
      : projectName(session.project) + ' / ' + session.branch + ' / ' + session.sha.slice(0, 8);
    return new Option(label, session.id);
  }));
  el('history').value = current?.id || '';
}

function previewMessage(session) {
  const elapsed = Math.max(0, Math.floor((Date.now() - session.created) / 1000));
  const watched = session.source === 'worktree';
  switch (session.status) {
    case 'queued': return 'Waiting for a build slot… ' + elapsed + 's';
    case 'building': return watched
      ? 'Building the watched worktree… ' + elapsed + 's'
      : 'Building the pinned commit… ' + elapsed + 's';
    case 'failed': return 'Build failed. Review the error log below, then rebuild.';
    case 'expired': return 'Preview expired. Rebuild this commit to run it again.';
    default: return 'Preview unavailable. Rebuild this commit to run it again.';
  }
}

function previewSource(session) {
  if (!session.preview) return null;
  if (!session.built) return session.preview;
  return session.preview + (session.preview.includes('?') ? '&' : '?') + 'v=' + session.built;
}

function renderPreview(session) {
  const source = previewSource(session);
  const hasPreview = Boolean(source);
  el('open').hidden = !hasPreview;
  el('reload-preview').hidden = !hasPreview;
  el('fullscreen').hidden = !hasPreview || !document.fullscreenEnabled;
  el('retry').hidden = !manualRebuildVisible(session);
  el('download-error').hidden = !session.error;
  el('error').hidden = !session.error;
  el('error').textContent = session.error || '';
  el('empty-state').hidden = true;
  el('preview-state').hidden = hasPreview;
  el('preview-state').textContent = hasPreview ? '' : previewMessage(session);
  if (!hasPreview) {
    frame?.remove();
    frame = null;
    return;
  }
  el('open').href = session.preview;
  if (frame?.dataset.source === source) return;
  frame?.remove();
  frame = document.createElement('iframe');
  frame.title = 'Application preview';
  frame.allowFullscreen = true;
  frame.dataset.source = source;
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-pointer-lock');
  frame.src = source;
  el('viewport').append(frame);
}

function renderFeedback(feedback) {
  el('feedback-count').textContent = String(feedback.length);
  el('feedback-list').replaceChildren(...feedback.map(entry => {
    const item = document.createElement('div');
    item.className = 'feedback-entry';
    item.appendChild(document.createElement('strong')).textContent =
      entry.category + ' · ' + entry.author + ' · ' + new Date(entry.created).toLocaleString();
    item.appendChild(document.createElement('p')).textContent = entry.body;
    return item;
  }));
}

function show(session) {
  const changed = current?.id !== session.id;
  current = session;
  const name = projectName(session.project);
  const revision = session.source === 'worktree' ? (session.worktree || 'worktree') : session.branch;
  el('session').hidden = false;
  el('sidebar-empty').hidden = true;
  el('history').value = session.id;
  el('build-button').textContent = el('source').value === 'worktree' ? 'Watch worktree' : 'Build latest';
  el('revision').textContent = name + ' / ' + revision;
  const badge = el('status-badge');
  badge.className = 'status-badge status-' + session.status;
  badge.textContent = statusLabels[session.status] || session.status;
  el('copy-sha').textContent = session.sha.slice(0, 8);
  el('created').textContent = formatRelative(session.created);
  el('metadata').textContent = 'Session ' + session.id;
  if (session.source === 'worktree') {
    el('watch-info').hidden = false;
    el('watch-info').textContent = (session.watch && session.status !== 'expired' ? 'Watching ' : 'Watch stopped · ')
      + (session.worktree || 'worktree')
      + (session.built ? ' · last deployed ' + formatRelative(session.built) : '');
  } else {
    el('watch-info').hidden = !session.built;
    el('watch-info').textContent = session.built ? 'Last deployed ' + formatRelative(session.built) : '';
  }
  el('session-retain').checked = Boolean(session.retain);
  el('session-retain').disabled = session.status === 'expired';
  el('toolbar-title').textContent = name + ' / ' + revision;
  el('toolbar-sub').textContent = session.sha.slice(0, 8) + ' · ' + (statusLabels[session.status] || session.status);
  el('pr').hidden = !session.pr_url;
  if (session.pr_url) el('pr').href = session.pr_url;
  renderDescription(session.description);
  if (changed || el('note').value === el('note').defaultValue) {
    el('note').defaultValue = session.note;
    el('note').value = session.note;
  }
  if (changed) el('feedback-form').reset();
  renderPreview(session);
  renderFeedback(session.feedback);
}

async function refresh(id, view) {
  const request = ++sessionRequest;
  const session = await api('sessions/' + id);
  if (view === viewRequest && request === sessionRequest) show(session);
}

function resetWorkspace() {
  current = null;
  frame?.remove();
  frame = null;
  el('session').hidden = true;
  el('sidebar-empty').hidden = false;
  el('build-button').textContent = sourceModeState(el('source').value).buttonLabel;
  el('toolbar-title').textContent = 'No session selected';
  el('toolbar-sub').textContent = '';
  el('empty-state').hidden = false;
  el('preview-state').hidden = true;
  for (const id of ['error', 'reload-preview', 'open', 'fullscreen', 'retry', 'download-error']) el(id).hidden = true;
}

async function navigate(id, push = true) {
  const view = ++viewRequest;
  if (push) history.pushState(null, '', id ? '/session/' + id : '/');
  if (!id) {
    resetWorkspace();
    return;
  }
  el('session').hidden = true;
  await refresh(id, view);
  if (view !== viewRequest || !current) return;
  if (projects.has(current.project)) {
    el('project').value = current.project;
    updateProjectControls();
    await loadBranches(current.branch);
  }
}

function fromLocation() {
  return /^\/session\/([0-9a-f-]+)$/.exec(location.pathname)?.[1];
}

async function update(action, payload) {
  const { id } = current;
  const view = viewRequest;
  await api('sessions/' + id + '/' + action, payload);
  if (view !== viewRequest) return false;
  await refresh(id, view);
  return view === viewRequest;
}

async function deleteCurrent() {
  if (!current) return;
  if (!confirm('Delete this session and its preview files? This cannot be undone.')) return;
  await api('sessions/' + current.id, undefined, 'DELETE');
  await loadHistory();
  await navigate(null);
  notice('Session deleted.', true);
}

/* Projects */
function showProjectError(message) {
  el('project-error').textContent = message || '';
  el('project-error').hidden = !message;
}

function hideRepositoryResults() {
  repositorySearchRequest++;
  el('repository-results').hidden = true;
  el('repository-results').replaceChildren();
}

function setRepositoryMeta(repository) {
  const meta = el('repository-meta');
  meta.replaceChildren();
  if (!repository) {
    meta.hidden = true;
    return;
  }
  const tag = document.createElement('span');
  tag.className = 'tag ' + (repository.private ? 'tag-private' : 'tag-public');
  tag.textContent = repository.private ? 'Private' : 'Public';
  meta.append(tag);
  if (repository.defaultBranch) {
    const branch = document.createElement('span');
    branch.textContent = 'Default branch: ' + repository.defaultBranch;
    meta.append(branch);
  }
  if (repository.description) {
    const description = document.createElement('span');
    description.className = 'repo-meta-description';
    description.textContent = repository.description;
    meta.append(description);
  }
  const link = document.createElement('a');
  link.href = repository.htmlUrl;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = 'Open on GitHub';
  meta.append(link);
  meta.hidden = false;
}

function renderRepositoryResults(result) {
  const results = el('repository-results');
  results.replaceChildren();
  const repositories = result.repositories || [];
  if (!repositories.length) {
    const hint = document.createElement('p');
    hint.className = 'repo-empty';
    hint.textContent = result.needsToken
      ? 'No token is configured. Enter owner/repo manually or configure a GitHub token.'
      : 'No repositories found.';
    results.append(hint);
    results.hidden = false;
    return;
  }
  for (const repository of repositories) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'repo-result';
    const name = document.createElement('span');
    name.className = 'repo-result-name';
    name.textContent = repository.fullName;
    const details = document.createElement('span');
    details.className = 'repo-result-meta';
    details.textContent = (repository.private ? 'Private' : 'Public')
      + (repository.defaultBranch ? ' · ' + repository.defaultBranch : '')
      + (repository.description ? ' · ' + repository.description : '');
    button.append(name, details);
    button.addEventListener('click', () => {
      el('project-repository').value = repository.fullName;
      hideRepositoryResults();
      loadProjectTemplate();
    });
    results.append(button);
  }
  results.hidden = false;
}

async function searchRepositories(query) {
  const request = ++repositorySearchRequest;
  try {
    const result = await api('github/repositories?query=' + encodeURIComponent(query));
    if (request === repositorySearchRequest) renderRepositoryResults(result);
  } catch (error) {
    if (request !== repositorySearchRequest) return;
    const results = el('repository-results');
    results.replaceChildren();
    const hint = document.createElement('p');
    hint.className = 'repo-empty';
    hint.textContent = error.message;
    results.append(hint);
    results.hidden = false;
  }
}

function applyProjectTemplate(template) {
  el('project-name').value = template.name || '';
  el('project-image').value = template.image || defaultProjectTemplate.image;
  el('project-command').value = template.command || defaultProjectTemplate.command;
  el('project-output').value = template.output || defaultProjectTemplate.output;
}

async function loadProjectTemplate() {
  const repository = el('project-repository').value.trim();
  if (!repository) {
    showProjectError('Enter a GitHub repository.');
    return;
  }
  showProjectError('');
  const request = ++repositoryTemplateRequest;
  el('project-template').disabled = true;
  el('project-save').disabled = true;
  el('project-template-note').textContent = 'Loading repository…';
  el('project-template-note').hidden = false;
  try {
    const result = await api('github/repository?repository=' + encodeURIComponent(repository));
    if (request !== repositoryTemplateRequest) return;
    hideRepositoryResults();
    el('project-repository').value = result.repository.fullName;
    setRepositoryMeta(result.repository);
    applyProjectTemplate(result.template);
    el('project-template-note').textContent =
      'Template loaded from ' + result.repository.fullName + '. Adjust any field before saving.';
  } catch (error) {
    if (request !== repositoryTemplateRequest) return;
    setRepositoryMeta(null);
    el('project-template-note').hidden = true;
    showProjectError(error.message);
  } finally {
    if (request === repositoryTemplateRequest) {
      el('project-template').disabled = false;
      el('project-save').disabled = false;
    }
  }
}

function setServerFields(server) {
  el('project-server-details').open = Boolean(server);
  el('project-server-enabled').checked = Boolean(server);
  el('project-server-fields').hidden = !server;
  el('server-workdir').value = server?.workdir || '';
  el('server-command').value = server?.command || '';
  el('server-port').value = server?.port ?? '';
  el('server-paths').value = Array.isArray(server?.paths) ? server.paths.join(', ') : '';
  el('server-ready-path').value = server?.readyPath || '';
  el('server-env').value = Array.isArray(server?.env) ? server.env.join(', ') : '';
  el('server-image').value = server?.image || '';
  el('server-network').value = server?.network || 'bridge';
  el('server-memory').value = server?.memory || '';
  el('server-cpus').value = server?.cpus ?? '';
  el('server-pids').value = server?.pids ?? '';
  el('server-start-timeout').value = server?.startTimeout ?? '';
  el('server-idle-timeout').value = server?.idleTimeout ?? '';
  el('server-tmpfs-size').value = server?.tmpfsSize || '';
  el('server-host').value = server?.host || '';
  el('server-read-only').checked = server?.readOnly !== false;
}

function splitValues(value) {
  return value.split(/[\n,]+/).map(item => item.trim()).filter(Boolean);
}

function optionalInteger(id, label) {
  const raw = el(id).value.trim();
  if (!raw) return undefined;
  const number = Number(raw);
  if (!Number.isInteger(number)) throw new Error(label + ' must be a whole number.');
  return number;
}

function readServerFields() {
  if (!el('project-server-enabled').checked) return undefined;
  const command = el('server-command').value.trim();
  if (!command) throw new Error('Enter the sidecar start command.');
  const port = optionalInteger('server-port', 'Sidecar port');
  if (port === undefined) throw new Error('Enter the sidecar port.');
  const paths = splitValues(el('server-paths').value);
  if (!paths.length) throw new Error('Enter at least one sidecar proxy path.');

  const server = { command, port, paths };
  const workdir = el('server-workdir').value.trim();
  if (workdir) server.workdir = workdir;
  const readyPath = el('server-ready-path').value.trim();
  if (readyPath) server.readyPath = readyPath;
  const env = splitValues(el('server-env').value);
  if (env.length) server.env = env;
  const image = el('server-image').value.trim();
  if (image) server.image = image;
  const network = el('server-network').value;
  if (network) server.network = network;
  server.readOnly = el('server-read-only').checked;
  const memory = el('server-memory').value.trim();
  if (memory) server.memory = memory;
  const cpus = el('server-cpus').value.trim();
  if (cpus) server.cpus = cpus;
  const pids = optionalInteger('server-pids', 'PIDs');
  if (pids !== undefined) server.pids = pids;
  const startTimeout = optionalInteger('server-start-timeout', 'Start timeout');
  if (startTimeout !== undefined) server.startTimeout = startTimeout;
  const idleTimeout = optionalInteger('server-idle-timeout', 'Idle timeout');
  if (idleTimeout !== undefined) server.idleTimeout = idleTimeout;
  const tmpfsSize = el('server-tmpfs-size').value.trim();
  if (tmpfsSize) server.tmpfsSize = tmpfsSize;
  const host = el('server-host').value.trim();
  if (host) server.host = host;
  return server;
}

function readProjectForm() {
  const repository = el('project-repository').value.trim();
  if (!repository) throw new Error('Enter a GitHub repository.');
  const name = el('project-name').value.trim();
  if (!name) throw new Error('Enter a project name.');
  const image = el('project-image').value.trim();
  if (!image) throw new Error('Enter a container image.');
  const command = el('project-command').value.trim();
  if (!command) throw new Error('Enter a build command.');
  const output = el('project-output').value.trim();
  if (!output) throw new Error('Enter an output directory.');
  const project = { repository, name, image, command, output };
  const server = readServerFields();
  if (server) project.server = server;
  return project;
}

function openProjectDialog(project) {
  editingProject = project || null;
  el('project-form').reset();
  showProjectError('');
  hideRepositoryResults();
  setRepositoryMeta(null);
  el('project-template-note').hidden = true;
  el('project-dialog-title').textContent = project ? 'Edit project' : 'Add project';
  el('project-dialog-subtitle').textContent = project
    ? (project.builtin
      ? 'Built-in project from projects.json. Changes can be reset later.'
      : 'Custom project stored in the VibeCheck data directory.')
    : 'Add a GitHub repository and adjust its build configuration.';
  el('project-repository').value = project?.repository || '';
  el('project-name').value = project?.name || '';
  el('project-image').value = project?.image || defaultProjectTemplate.image;
  el('project-command').value = project?.command || defaultProjectTemplate.command;
  el('project-output').value = project?.output || defaultProjectTemplate.output;
  setServerFields(project?.server);
  el('project-delete').hidden = !project || project.builtin;
  el('project-reset').hidden = !project || !project.builtin || !project.overridden;
  el('project-save').disabled = false;
  el('project-template').disabled = false;
  el('project-dialog').showModal();
  el('project-repository').focus();
}

async function afterProjectChange(id) {
  await loadProjects(id);
  await loadHistory();
  if (current?.project === id) await refresh(current.id, viewRequest).catch(() => {});
  await loadBranches();
  worktreesLoaded = false;
  if (el('source').value === 'worktree') await loadWorktrees();
}

async function saveProject(event) {
  event.preventDefault();
  showProjectError('');
  let project;
  try {
    project = readProjectForm();
  } catch (error) {
    showProjectError(error.message);
    return;
  }
  const save = el('project-save');
  save.disabled = true;
  try {
    const result = editingProject
      ? await api('projects/' + editingProject.id, project, 'PUT')
      : await api('projects', project);
    el('project-dialog').close();
    await afterProjectChange(result.id);
    notice(editingProject ? 'Project updated.' : 'Project added.', true);
  } catch (error) {
    if (el('project-dialog').open) showProjectError(error.message);
    else notice(error.message);
  } finally {
    save.disabled = false;
  }
}

async function resetProject() {
  if (!editingProject?.builtin || !editingProject.overridden) return;
  if (!confirm('Reset this project to the default configuration from projects.json?')) return;
  const id = editingProject.id;
  const button = el('project-reset');
  button.disabled = true;
  try {
    await api('projects/' + id + '/reset', {}, 'POST');
    el('project-dialog').close();
    await afterProjectChange(id);
    notice('Project reset to its default configuration.', true);
  } catch (error) {
    if (el('project-dialog').open) showProjectError(error.message);
    else notice(error.message);
  } finally {
    button.disabled = false;
  }
}

async function deleteProject() {
  if (!editingProject || editingProject.builtin) return;
  if (!confirm('Delete this project? Existing sessions remain, but they cannot be rebuilt after the project is removed.')) return;
  const id = editingProject.id;
  const button = el('project-delete');
  button.disabled = true;
  try {
    await api('projects/' + id, undefined, 'DELETE');
    el('project-dialog').close();
    await loadProjects();
    await loadHistory();
    if (current?.project === id) await refresh(current.id, viewRequest).catch(() => {});
    await loadBranches();
    worktreesLoaded = false;
    if (el('source').value === 'worktree') await loadWorktrees();
    notice('Project deleted.', true);
  } catch (error) {
    if (el('project-dialog').open) showProjectError(error.message);
    else notice(error.message);
  } finally {
    button.disabled = false;
  }
}

act('build', 'submit', async () => {
  const view = viewRequest;
  const source = el('source').value;
  if (source === 'worktree' && !el('worktree').value) throw new Error('Choose a worktree.');
  const payload = source === 'worktree'
    ? { worktree: el('worktree').value, retain: el('retain').checked }
    : { project: el('project').value, branch: el('branch').value, retain: el('retain').checked };
  const { id } = await api('sessions', payload);
  if (view === viewRequest) await navigate(id);
  await loadHistory();
});
act('testing-note', 'submit', async () => {
  const saved = el('note').value;
  if (await update('note', { note: saved }) && el('note').value === saved) {
    el('note').defaultValue = current.note;
    el('note').value = current.note;
    notice('Session note saved.', true);
  }
});
act('feedback-form', 'submit', async () => {
  const body = el('feedback').value;
  if (await update('feedback', { category: el('category').value, body }) && el('feedback').value === body) {
    el('feedback').value = '';
  }
});
act('retry', 'click', () => update('rebuild', {}));
act('delete-session', 'click', deleteCurrent);
el('session-retain').addEventListener('change', async () => {
  if (!current) return;
  const retain = el('session-retain').checked;
  if (!retain && current.expires != null && current.expires <= Date.now()
    && !confirm('This session is already past seven days and will expire now. Continue?')) {
    el('session-retain').checked = true;
    return;
  }
  const view = viewRequest;
  try {
    await api('sessions/' + current.id + '/retain', { retain });
    if (view === viewRequest) await refresh(current.id, view);
    notice(retain ? 'Session retained.' : 'Session retention removed.', true);
  } catch (error) {
    el('session-retain').checked = !retain;
    notice(error.message);
  }
});
el('reload-preview').addEventListener('click', () => {
  if (!frame || !current?.preview) return;
  const target = frame;
  const source = previewSource(current);
  target.src = 'about:blank';
  setTimeout(() => { if (target === frame) target.src = source; }, 50);
  notice('Preview reloaded.', true);
});
el('copy-sha').addEventListener('click', async () => {
  if (!current) return;
  try {
    await navigator.clipboard.writeText(current.sha);
    notice('Commit SHA copied.', true);
  } catch (error) {
    notice('Could not copy commit SHA.');
  }
});
el('download-error').addEventListener('click', () => {
  if (!current?.error) return;
  const blob = new Blob([current.error], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'vibecheck-' + current.id.slice(0, 8) + '-build.log';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notice('Error log downloaded.', true);
});
act('share', 'click', async () => {
  await navigator.clipboard.writeText(location.origin + '/session/' + current.id);
  notice('Session link copied.', true);
});
act('handoff', 'click', async () => {
  const { project, repository, branch, sha, pr_url, description, note, feedback } = current;
  const lines = [
    'VibeCheck: ' + projectName(project),
    'Repository: https://github.com/' + repository,
    'Branch: ' + branch,
    'Commit: ' + sha,
    'Session: ' + location.origin + '/session/' + current.id,
    pr_url, description, note,
    ...feedback.map(entry => '[' + entry.category + '] ' + entry.author + ': ' + entry.body),
  ];
  await navigator.clipboard.writeText(lines.filter(Boolean).join('\n\n'));
  notice('Agent handoff copied.', true);
});
act('fullscreen', 'click', () => el('viewport').requestFullscreen());
el('history').addEventListener('change', () => navigate(el('history').value).catch(error => notice(error.message)));
el('source').addEventListener('change', () => setSourceMode(el('source').value));
el('worktree').addEventListener('change', updateBuildButton);
el('worktree-refresh').addEventListener('click', () => loadWorktrees().catch(error => notice(error.message)));
el('project').addEventListener('change', () => {
  updateProjectControls();
  loadBranches().catch(error => notice(error.message));
});
el('project-add').addEventListener('click', () => openProjectDialog(null));
el('project-edit').addEventListener('click', () => {
  const project = projects.get(el('project').value);
  if (project) openProjectDialog(project);
});
el('project-close').addEventListener('click', () => el('project-dialog').close());
el('project-cancel').addEventListener('click', () => el('project-dialog').close());
el('project-template').addEventListener('click', loadProjectTemplate);
el('project-delete').addEventListener('click', deleteProject);
el('project-reset').addEventListener('click', resetProject);
el('project-server-enabled').addEventListener('change', () => {
  el('project-server-fields').hidden = !el('project-server-enabled').checked;
});
el('project-form').addEventListener('submit', saveProject);
el('project-repository').addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  loadProjectTemplate();
});
el('project-repository').addEventListener('change', () => {
  if (!el('project-repository').value.trim() || !el('repository-meta').hidden) return;
  loadProjectTemplate();
});
el('project-repository').addEventListener('input', () => {
  setRepositoryMeta(null);
  el('project-template-note').hidden = true;
  clearTimeout(repositorySearchTimer);
  const query = el('project-repository').value.trim();
  if (query.length < 2) {
    hideRepositoryResults();
    return;
  }
  repositorySearchTimer = setTimeout(() => searchRepositories(query), 300);
});
el('project-dialog').addEventListener('click', event => {
  if (event.target === el('project-dialog')) el('project-dialog').close();
});
el('project-dialog').addEventListener('close', () => {
  clearTimeout(repositorySearchTimer);
  repositorySearchRequest++;
  repositoryTemplateRequest++;
  hideRepositoryResults();
});
window.addEventListener('popstate', () => navigate(fromLocation(), false).catch(error => notice(error.message)));

async function start() {
  await loadProjects();
  setSourceMode(el('source').value);
  await loadHistory();
  if (fromLocation()) await navigate(fromLocation(), false);
  else await loadBranches();
}
start().catch(error => notice(error.message));

setInterval(() => {
  if (!current || current.id !== fromLocation()) return;
  el('created').textContent = formatRelative(current.created);
  const building = current.status === 'queued' || current.status === 'building';
  if (building) el('preview-state').textContent = previewMessage(current);
  const interval = current.watch ? 2000 : (building ? 1500 : 4000);
  if (polling || Date.now() - lastPoll < interval) return;
  lastPoll = Date.now();
  polling = true;
  refresh(current.id, viewRequest)
    .catch(error => notice(error.message))
    .finally(() => { polling = false; });
}, 500);
