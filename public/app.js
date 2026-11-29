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
  el('build-button').disabled = true;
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
    if (request === branchRequest) el('build-button').disabled = false;
  }
}

async function loadHistory() {
  const sessions = await api('sessions');
  el('history').replaceChildren(new Option('Select a session', ''), ...sessions.map(session => new Option(
    (projects.get(session.project) || session.project) + ' / ' + session.branch + ' / ' + session.sha.slice(0, 8), session.id,
  )));
  el('history').value = current?.id || '';
}

function previewMessage(session) {
  const elapsed = Math.max(0, Math.floor((Date.now() - session.created) / 1000));
  switch (session.status) {
    case 'queued': return 'Waiting for a build slot… ' + elapsed + 's';
    case 'building': return 'Building the pinned commit… ' + elapsed + 's';
    case 'failed': return 'Build failed. Review the error log below, then rebuild.';
    case 'expired': return 'Preview expired. Rebuild this commit to run it again.';
    default: return 'Preview unavailable. Rebuild this commit to run it again.';
  }
}

function renderPreview(session) {
  const hasPreview = Boolean(session.preview);
  el('open').hidden = !hasPreview;
  el('reload-preview').hidden = !hasPreview;
  el('fullscreen').hidden = !hasPreview || !document.fullscreenEnabled;
  el('retry').hidden = !['expired', 'failed'].includes(session.status);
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
  if (frame?.src === session.preview) return;
  frame?.remove();
  frame = document.createElement('iframe');
  frame.title = 'Application preview';
  frame.allowFullscreen = true;
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-pointer-lock');
  frame.src = session.preview;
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
  const projectName = projects.get(session.project) || session.project;
  el('session').hidden = false;
  el('sidebar-empty').hidden = true;
  el('history').value = session.id;
  el('build-button').textContent = 'Build latest';
  el('revision').textContent = projectName + ' / ' + session.branch;
  const badge = el('status-badge');
  badge.className = 'status-badge status-' + session.status;
  badge.textContent = statusLabels[session.status] || session.status;
  el('copy-sha').textContent = session.sha.slice(0, 8);
  el('created').textContent = formatRelative(session.created);
  el('metadata').textContent = 'Session ' + session.id;
  el('toolbar-title').textContent = projectName + ' / ' + session.branch;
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
  el('build-button').textContent = 'Build preview';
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

act('build', 'submit', async () => {
  const view = viewRequest;
  const { id } = await api('sessions', { project: el('project').value, branch: el('branch').value });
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
el('reload-preview').addEventListener('click', () => {
  if (!frame || !current?.preview) return;
  const target = frame;
  const source = current.preview;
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
    'VibeCheck: ' + (projects.get(project) || project),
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
el('project').addEventListener('change', () => loadBranches());
window.addEventListener('popstate', () => navigate(fromLocation(), false).catch(error => notice(error.message)));

async function start() {
  const list = await api('projects');
  projects = new Map(list.map(project => [project.id, project.name]));
  el('project').replaceChildren(...list.map(project => new Option(project.name, project.id)));
  await loadHistory();
  if (fromLocation()) await navigate(fromLocation(), false);
  else if (list.length) await loadBranches();
}
start().catch(error => notice(error.message));

setInterval(() => {
  if (!current || current.id !== fromLocation()) return;
  el('created').textContent = formatRelative(current.created);
  const building = current.status === 'queued' || current.status === 'building';
  if (building) el('preview-state').textContent = previewMessage(current);
  const interval = building ? 1500 : 4000;
  if (polling || Date.now() - lastPoll < interval) return;
  lastPoll = Date.now();
  polling = true;
  refresh(current.id, viewRequest)
    .catch(error => notice(error.message))
    .finally(() => { polling = false; });
}, 500);
