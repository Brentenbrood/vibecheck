import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { buildSession, clearBuilds, log, logError, run, stopBuildContainer } from './builds.mjs';
import {
  clearSidecars, matchesSidecarPath, prepareSidecars, proxyToSidecar, proxyUpgrade,
  stopIdleSidecars, stopSidecar,
} from './sidecars.mjs';
import {
  createProjectStore, normalizeRepository, templateForRepository, validateProject,
} from './projects.mjs';
import { initializeSessions, previewAvailable, previewLifetime, shouldExpire } from './sessions.mjs';
import {
  projectForRepository, readWorktree, resolveWorktreePath, resolveWorktreeRoot, scanWorktrees,
} from './worktrees.mjs';
import { createWatcherManager } from './watchers.mjs';

const demo = process.argv.includes('--local-demo') ? await import('./demo-fixtures.mjs') : null;

const env = name => process.env['VIBECHECK_' + name] ?? process.env['SUPPORT_' + name];
const hostValue = env('HOST');
const hostsValue = env('HOSTS');
const previewValue = env('PREVIEW_DOMAIN');
const previewsValue = env('PREVIEW_DOMAINS');
const port = env('PUBLIC_PORT') ?? '8443';
const data = env('DATA_DIR');
const hostData = process.env.VIBECHECK_HOST_DATA_DIR || process.env.SUPPORT_HOST_DATA_DIR || data;
const tokenValue = env('GITHUB_TOKEN');
const tokenFile = env('GITHUB_TOKEN_FILE');
const domainPattern = /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/;
const list = (...values) => [...new Set(values
  .filter(Boolean)
  .flatMap(value => value.split(','))
  .map(value => value.trim().toLowerCase())
  .filter(Boolean))];
const dashboardHosts = list(hostsValue, hostValue);
const previewDomains = list(previewsValue, previewValue);
if (!dashboardHosts.length || !previewDomains.length
    || dashboardHosts.some(host => !domainPattern.test(host))
    || previewDomains.some(domain => !domainPattern.test(domain))
    || dashboardHosts.some(host => previewDomains.some(domain => host === domain || host.endsWith('.' + domain)))
    || !data) {
  throw new Error('Configure one or more dashboard hostnames and separate preview domains.');
}
const authority = hostname => port === '443' ? hostname : hostname + ':' + port;
const scheme = demo ? 'http://' : 'https://';
const origin = hostname => scheme + authority(hostname);
const dashboardAuthorities = dashboardHosts.map(authority);
const dashboardOrigins = new Set(dashboardHosts.map(origin));
const previewAuthorities = previewDomains.map(authority);
const primaryDashboardOrigin = origin(dashboardHosts[0]);
function previewDomainFor(host) {
  const index = dashboardAuthorities.indexOf(host);
  return previewDomains[index] ?? previewDomains[0];
}
const baseProjectConfigs = demo?.projects
  ?? JSON.parse(await readFile(new URL('./projects.json', import.meta.url), 'utf8'));
const baseProjects = {};
for (const [id, project] of Object.entries(baseProjectConfigs)) {
  // The remote is always derived from the repository; ignore stale values in
  // hand-edited projects.json files.
  const config = { ...project };
  delete config.remote;
  baseProjects[id] = validateProject(id, config);
}
let projects;
let projectStore;
let token = (tokenValue || '').trim();
if (!token && tokenFile) {
  try {
    token = (await readFile(tokenFile, 'utf8')).trim();
  } catch (error) {
    throw new Error('Could not read VIBECHECK_GITHUB_TOKEN_FILE at ' + tokenFile + ': ' + (error.code || error.message));
  }
}
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
if (token) {
  gitEnv.GIT_CONFIG_COUNT = '1';
  gitEnv.GIT_CONFIG_KEY_0 = 'http.https://github.com/.extraHeader';
  gitEnv.GIT_CONFIG_VALUE_0 = 'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64');
}
const git = (args, options) => run('git', args, { ...options, env: gitEnv });
await mkdir(data, { recursive: true });
const worktreeRootValue = env('WORKTREE_ROOT');
const worktreeRoot = await resolveWorktreeRoot(worktreeRootValue);
if (worktreeRootValue && !worktreeRoot) {
  logError('Worktree root is unavailable: ' + worktreeRootValue);
}
const db = new DatabaseSync(join(data, 'sessions.sqlite'));
initializeSessions(db);
projectStore = createProjectStore({ db, baseProjects });
projects = projectStore.snapshot();
const sessionById = db.prepare('SELECT * FROM sessions WHERE id = ?');
const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const publicRoot = fileURLToPath(new URL('./public/', import.meta.url));
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.wasm': 'application/wasm', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
  '.wav': 'audio/wav', '.mp4': 'video/mp4', '.webm': 'video/webm',
};
let active = 0;
const branchRequests = new Map();
const pendingWatches = new Set();
const watchers = createWatcherManager({
  onChange: id => requestWatchBuild(id),
  logError: message => logError(message),
});

function branches(project) {
  if (demo) return demo.branches(project);
  const existing = branchRequests.get(project.remote);
  if (existing && Date.now() < existing.until) return existing.result;
  const result = git(['ls-remote', '--heads', project.remote], { limit: 4 * 1024 * 1024 })
    .then(stdout => stdout.trim().split('\n').flatMap(line => {
      const match = /^([a-f0-9]{40})\trefs\/heads\/(.+)$/.exec(line.trimEnd());
      return match ? [{ sha: match[1], name: match[2] }] : [];
    }))
    .catch(error => {
      branchRequests.delete(project.remote);
      logError('Could not list branches for ' + project.repository + ': ' + error.message);
      throw new HttpError(502, token
        ? 'Could not list branches from GitHub.'
        : 'Could not list branches from GitHub. Configure VIBECHECK_GITHUB_TOKEN or VIBECHECK_GITHUB_TOKEN_FILE if the repository is private.');
    });
  branchRequests.set(project.remote, { result, until: Date.now() + 15_000 });
  return result;
}

function githubHeaders() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'vibecheck',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = 'Bearer ' + token;
  return headers;
}

async function githubJson(pathname, { timeout = 8000 } = {}) {
  let response;
  try {
    response = await fetch('https://api.github.com' + pathname, {
      headers: githubHeaders(),
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw new HttpError(502, 'Could not reach GitHub.');
  }
  if (!response.ok) {
    let message = 'GitHub request failed.';
    if (response.status === 401) message = 'GitHub rejected the configured token.';
    else if (response.status === 404) {
      message = 'Repository not found or not accessible with the configured token.';
    } else if (response.status === 403 || response.status === 429) {
      message = response.headers.get('x-ratelimit-remaining') === '0'
        ? 'GitHub API rate limit reached. Try again later.'
        : 'GitHub denied the request.';
    }
    throw new HttpError(response.status === 404 ? 404 : 502, message);
  }
  return response.json();
}

function repositoryView(repository) {
  return {
    fullName: repository.full_name,
    name: repository.name,
    owner: repository.owner?.login || repository.full_name.split('/')[0],
    private: Boolean(repository.private),
    defaultBranch: repository.default_branch || '',
    description: repository.description || '',
    htmlUrl: repository.html_url || 'https://github.com/' + repository.full_name,
    updatedAt: repository.updated_at || null,
  };
}

async function findPullRequest(project, branch) {
  if (demo) return demo.pullRequest(project, branch);
  const query = new URLSearchParams({
    head: project.repository.split('/')[0] + ':' + branch,
    state: 'open',
    per_page: '1',
  });
  try {
    const [pr] = await githubJson('/repos/' + project.repository.split('/').map(encodeURIComponent).join('/')
      + '/pulls?' + query, { timeout: 4000 });
    return pr ? {
      url: 'https://github.com/' + project.repository + '/pull/' + pr.number,
      description: pr.body?.slice(0, 20_000) || '',
    } : {};
  } catch {
    return {};
  }
}

function describe(session) {
  return 'session ' + session.id + ' (' + session.project + ' ' + session.branch
    + ' @ ' + String(session.sha).slice(0, 8) + ')';
}

async function discardSessionArtifacts(id) {
  if (!demo) {
    await stopSidecar(id, data, { keepWorkspace: false }).catch(error => {
      logError('Could not stop server sidecar for session ' + id + ': ' + (error.message || error));
    });
    await stopBuildContainer(id, data).catch(error => {
      logError('Could not stop build container for session ' + id + ': ' + (error.message || error));
    });
  }
  await rm(join(data, 'preview-' + id), { recursive: true, force: true });
  await rm(join(data, 'preview-' + id + '.old'), { recursive: true, force: true });
}

async function requestWatchBuild(id) {
  const session = sessionById.get(id);
  if (!session || !session.watch || session.status === 'expired') {
    watchers.stop(id);
    return;
  }
  if (session.status === 'queued') return;
  if (session.status === 'building') {
    pendingWatches.add(id);
    return;
  }
  const project = Object.hasOwn(projects, session.project) ? projects[session.project] : null;
  if (project?.server && !demo) {
    await stopSidecar(id, data, { keepWorkspace: false }).catch(error => {
      logError('Could not stop server sidecar before watched rebuild of session ' + id + ': ' + (error.message || error));
    });
    const current = sessionById.get(id);
    if (!current || current.status === 'expired') return;
  }
  db.prepare("UPDATE sessions SET status = 'queued', error = NULL WHERE id = ?").run(id);
  log('Watched change detected for ' + describe(session) + '.');
  pump();
}

function pump() {
  while (active < 2) {
    const session = db.prepare("SELECT * FROM sessions WHERE status = 'queued' ORDER BY created LIMIT 1").get();
    if (!session) return;
    const project = Object.hasOwn(projects, session.project) ? projects[session.project] : null;
    if (project?.repository !== session.repository) {
      db.prepare("UPDATE sessions SET status = 'failed', error = ? WHERE id = ?")
        .run('This repository is no longer configured for the session project.', session.id);
      logError('Failed ' + describe(session) + ': repository is no longer configured.');
      continue;
    }
    let worktreePath;
    if (session.source === 'worktree') {
      worktreePath = worktreeRoot ? resolveWorktreePath(worktreeRoot, session.worktree) : null;
      if (!worktreePath) {
        watchers.stop(session.id);
        db.prepare("UPDATE sessions SET status = 'failed', error = ? WHERE id = ?")
          .run('The watched worktree is no longer available.', session.id);
        logError('Failed ' + describe(session) + ': worktree is no longer available.');
        continue;
      }
    }
    db.prepare("UPDATE sessions SET status = 'building', error = NULL WHERE id = ?").run(session.id);
    active++;
    const started = Date.now();
    log('Building ' + describe(session) + '.');
    (demo?.build ?? buildSession)({ session, project, data, git, worktreePath })
      .then(async () => {
        let branch = session.branch;
        let sha = session.sha;
        if (session.source === 'worktree' && worktreeRoot) {
          const info = await readWorktree(worktreeRoot, session.worktree).catch(() => null);
          if (info) {
            branch = info.branch || branch;
            sha = info.sha || sha;
          }
        }
        const current = sessionById.get(session.id);
        if (!current || current.status === 'expired') {
          await rm(join(data, 'preview-' + session.id), { recursive: true, force: true });
          await rm(join(data, 'server-' + session.id), { recursive: true, force: true });
          return;
        }
        const now = Date.now();
        db.prepare(`UPDATE sessions SET status = 'ready', expires = ?, built = ?, branch = ?, sha = ?
          WHERE id = ? AND status != 'expired'`)
          .run(now + previewLifetime, now, branch, sha, session.id);
        if (session.source === 'worktree' && worktreePath) {
          watchers.start({ id: session.id, path: worktreePath, output: project.output });
        }
        log('Ready ' + describe(session) + ' in ' + ((Date.now() - started) / 1000).toFixed(1) + 's.');
      })
      .catch(error => {
        const current = sessionById.get(session.id);
        if (!current || current.status === 'expired') return;
        const message = String(error?.message || error);
        db.prepare("UPDATE sessions SET status = 'failed', error = ? WHERE id = ?")
          .run(message, session.id);
        logError('Failed ' + describe(session) + ':\n' + message);
      })
      .finally(() => {
        active--;
        if (pendingWatches.delete(session.id)) {
          const current = sessionById.get(session.id);
          if (current && current.watch && current.status !== 'expired') {
            void requestWatchBuild(session.id);
          }
        }
        pump();
      });
  }
}

async function expireSession(session) {
  watchers.stop(session.id);
  if (!demo) await stopSidecar(session.id, data, { keepWorkspace: false }).catch(error => {
    logError('Could not stop server sidecar for expired session ' + session.id + ': ' + (error.message || error));
  });
  const current = sessionById.get(session.id);
  if (!current || !shouldExpire(current)) return;
  await rm(join(data, 'preview-' + session.id), { recursive: true, force: true });
  await rm(join(data, 'preview-' + session.id + '.old'), { recursive: true, force: true });
  db.prepare("UPDATE sessions SET status = 'expired' WHERE id = ? AND status != 'expired'").run(session.id);
  log('Expired ' + describe(session) + '.');
}

async function expire() {
  for (const session of db.prepare(
    `SELECT * FROM sessions WHERE built IS NOT NULL AND retain = 0 AND expires <= ?
      AND status NOT IN ('expired', 'queued', 'building')`,
  ).all(Date.now())) {
    await expireSession(session);
  }
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function checkOrigin(request, required = false) {
  const requestOrigin = request.headers.origin;
  if (requestOrigin === undefined) {
    if (required) throw new HttpError(403, 'Request origin rejected.');
    return;
  }
  if (!dashboardOrigins.has(requestOrigin)) {
    throw new HttpError(403, 'Request origin rejected.');
  }
}

async function readBody(request) {
  checkOrigin(request, true);
  if (request.headers['content-type'] !== 'application/json') {
    throw new HttpError(403, 'Request content type rejected.');
  }
  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > 32_768) throw new HttpError(413, 'Request is too large.');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch {
    throw new HttpError(400, 'Invalid JSON object.');
  }
}

async function file(response, request, root, pathname, transformHtml) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'Invalid path.');
  }
  if (/[\\\u0000]/.test(decoded) || decoded.split('/').some(part => part.startsWith('.'))) {
    throw new HttpError(404, 'File not found.');
  }
  const target = resolve(root, '.' + decoded);
  if (target !== resolve(root) && !target.startsWith(resolve(root) + sep)) throw new HttpError(404, 'File not found.');
  let path = decoded.endsWith('/') ? join(target, 'index.html') : target;
  let info = await stat(path).catch(() => null);
  if (!info?.isFile() && !extname(path) && request.headers.accept?.includes('text/html')) {
    path = join(root, 'index.html');
    info = await stat(path).catch(() => null);
  }
  if (!info?.isFile()) throw new HttpError(404, 'File not found.');
  const type = mime[extname(path).toLowerCase()] || 'application/octet-stream';
  if (transformHtml && type.startsWith('text/html')) {
    const body = transformHtml(await readFile(path, 'utf8'));
    response.writeHead(200, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
    return response.end(request.method === 'HEAD' ? undefined : body);
  }
  response.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size });
  if (request.method === 'HEAD') response.end();
  else createReadStream(path).on('error', () => response.destroy()).pipe(response);
}

function prefixPreviewHtml(html, prefix) {
  const base = '<base href="' + prefix + '/">';
  const prefixed = html.replace(/(\s(?:href|src|poster|action)=)(["'])\/(?!\/)/gi,
    (_, attribute, quote) => attribute + quote + prefix + '/');
  if (/<base[\s>]/i.test(prefixed)) return prefixed;
  return /<head(?:\s[^>]*)?>/i.test(prefixed)
    ? prefixed.replace(/<head(?:\s[^>]*)?>/i, head => head + base)
    : base + prefixed;
}

function previewRequest(url, request) {
  const segments = url.pathname.split('/');
  if (sessionId.test(segments[1])) {
    return { id: segments[1], path: '/' + segments.slice(2).join('/') };
  }
  const sources = [url.searchParams.get('session'), request.headers.referer];
  for (const source of sources) {
    if (!source) continue;
    let candidate;
    try {
      candidate = new URL(source, primaryDashboardOrigin);
    } catch {
      continue;
    }
    const match = /^\/([^/]+)(?:\/|$)/.exec(candidate.pathname);
    if (match && sessionId.test(match[1])) return { id: match[1], path: url.pathname };
    const query = candidate.searchParams.get('session');
    if (query && sessionId.test(query)) return { id: query, path: url.pathname };
  }
  return null;
}

function publicSession(session, domain) {
  return {
    ...session,
    localDemo: Boolean(demo),
    preview: previewAvailable(session)
      ? scheme + authority(domain) + '/' + session.id + '/' : null,
  };
}

async function deleteSession(session) {
  watchers.stop(session.id);
  db.prepare('DELETE FROM feedback WHERE session = ?').run(session.id);
  db.prepare('DELETE FROM sessions WHERE id = ?').run(session.id);
  await discardSessionArtifacts(session.id);
  log('Deleted ' + describe(session) + '.');
}

async function handle(request, response) {
  const author = demo ? 'Local tester' : 'Anonymous';
  const url = new URL(request.url, primaryDashboardOrigin);
  const { pathname } = url;
  const host = request.headers.host?.toLowerCase();
  const method = request.method;
  if (!dashboardAuthorities.includes(host)) {
    if (!previewAuthorities.includes(host)) throw new HttpError(404, 'Not found.');
    const resolved = previewRequest(url, request);
    if (!resolved) {
      if (pathname === '/') {
        response.writeHead(303, { Location: primaryDashboardOrigin + '/' });
        return response.end();
      }
      throw new HttpError(404, 'Preview not found.');
    }
    if (pathname === '/' + resolved.id) {
      response.writeHead(308, { Location: '/' + resolved.id + '/' + url.search });
      return response.end();
    }
    const session = sessionById.get(resolved.id);
    if (!previewAvailable(session)) throw new HttpError(404, 'Preview unavailable.');
    response.setHeader('Content-Security-Policy', "frame-ancestors " + [...dashboardOrigins].join(' ')
      + "; object-src 'none'; base-uri 'self'; form-action 'none'");
    response.setHeader('Referrer-Policy', 'same-origin');
    const project = Object.hasOwn(projects, session.project) ? projects[session.project] : null;
    if (project?.server && project.repository === session.repository
      && matchesSidecarPath(project.server, resolved.path)) {
      return proxyToSidecar({
        request, response, session, project, data, hostData,
        path: resolved.path + url.search, proto: scheme.slice(0, -3),
      });
    }
    if (!['GET', 'HEAD'].includes(method)) throw new HttpError(404, 'Preview not found.');
    const prefix = '/' + resolved.id;
    return file(response, request, join(data, 'preview-' + resolved.id), resolved.path,
      html => prefixPreviewHtml(html, prefix));
  }
  const previewDomain = previewDomainFor(host);
  response.setHeader('Content-Security-Policy', "default-src 'self'; frame-src "
    + previewDomains.map(domain => scheme + authority(domain)).join(' ')
    + "; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
  if (method === 'GET' && pathname === '/api/projects') {
    return json(response, 200, projectStore.list());
  }
  if (method === 'GET' && pathname === '/api/github/repositories') {
    const query = (url.searchParams.get('query') || '').trim().slice(0, 100);
    if (query) {
      const result = await githubJson('/search/repositories?' + new URLSearchParams({
        q: query, per_page: '30', sort: 'updated', order: 'desc',
      }));
      return json(response, 200, { repositories: (result.items || []).map(repositoryView) });
    }
    if (!token) return json(response, 200, { repositories: [], needsToken: true });
    const result = await githubJson('/user/repos?' + new URLSearchParams({
      per_page: '50', sort: 'updated', affiliation: 'owner,collaborator,organization_member',
    }));
    return json(response, 200, { repositories: (Array.isArray(result) ? result : []).map(repositoryView) });
  }
  if (method === 'GET' && pathname === '/api/github/repository') {
    const repository = normalizeRepository(url.searchParams.get('repository') || '');
    const [owner, name] = repository.split('/');
    const result = await githubJson('/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(name));
    const fullName = result.full_name || repository;
    return json(response, 200, {
      repository: repositoryView({ ...result, full_name: fullName }),
      template: templateForRepository(fullName),
    });
  }
  if (method === 'POST' && pathname === '/api/projects') {
    const input = await readBody(request);
    const result = projectStore.create(input);
    projects = projectStore.snapshot();
    branchRequests.clear();
    return json(response, 201, projectStore.view(result.id));
  }
  if (method === 'GET' && pathname === '/api/sessions') {
    return json(response, 200, db.prepare(`
      SELECT id, project, branch, sha, status, created, source, worktree, watch, retain, built
      FROM sessions ORDER BY created DESC LIMIT 100
    `).all());
  }
  if (method === 'GET' && pathname === '/api/worktrees') {
    if (!worktreeRoot) return json(response, 200, { configured: false, worktrees: [] });
    const list = await scanWorktrees(worktreeRoot);
    return json(response, 200, {
      configured: true,
      worktrees: list.map(info => {
        const project = projectForRepository(projects, info.repository);
        return {
          id: info.id, name: info.name, branch: info.branch, sha: info.sha,
          repository: info.repository, dirty: info.dirty, project,
          projectName: project ? projects[project].name : null,
        };
      }),
    });
  }
  const projectRoute = /^\/api\/projects\/([a-z0-9-]+)\/branches$/.exec(pathname);
  if (method === 'GET' && projectRoute && Object.hasOwn(projects, projectRoute[1])) {
    return json(response, 200, await branches(projects[projectRoute[1]]));
  }
  const projectMutationRoute = /^\/api\/projects\/([a-z0-9-]+)(?:\/(reset))?$/.exec(pathname);
  if (projectMutationRoute) {
    const [, id, action] = projectMutationRoute;
    if (action === 'reset') {
      if (method !== 'POST') throw new HttpError(404, 'Not found.');
      checkOrigin(request);
      projectStore.reset(id);
      projects = projectStore.snapshot();
      branchRequests.clear();
      return json(response, 200, projectStore.view(id));
    }
    if (method === 'PUT') {
      const input = await readBody(request);
      projectStore.update(id, input);
      projects = projectStore.snapshot();
      branchRequests.clear();
      return json(response, 200, projectStore.view(id));
    }
    if (method === 'DELETE') {
      checkOrigin(request);
      projectStore.remove(id);
      projects = projectStore.snapshot();
      branchRequests.clear();
      return json(response, 200, { id, deleted: true });
    }
  }
  if (method === 'POST' && pathname === '/api/sessions') {
    const input = await readBody(request);
    if (input.retain !== undefined && typeof input.retain !== 'boolean') {
      throw new HttpError(400, 'Choose whether to retain the session.');
    }
    const retain = input.retain === true ? 1 : 0;
    if (input.worktree !== undefined) {
      if (input.project !== undefined || input.branch !== undefined) {
        throw new HttpError(400, 'Choose either a branch or a worktree.');
      }
      if (!worktreeRoot) throw new HttpError(409, 'OpenCode worktrees are not configured.');
      if (typeof input.worktree !== 'string') throw new HttpError(400, 'Choose a worktree.');
      const info = await readWorktree(worktreeRoot, input.worktree);
      if (!info) throw new HttpError(404, 'Worktree not found.');
      const projectId = projectForRepository(projects, info.repository);
      if (!projectId) {
        throw new HttpError(409, 'No VibeCheck project matches '
          + (info.repository || 'this worktree') + '. Add the project first.');
      }
      const existing = db.prepare(`SELECT id FROM sessions
        WHERE source = 'worktree' AND worktree = ? AND status != 'expired'
        ORDER BY created DESC LIMIT 1`).get(info.id);
      if (existing) return json(response, 200, { id: existing.id, existing: true });
      const id = randomUUID();
      db.prepare(`INSERT INTO sessions
        (id, project, repository, branch, sha, author, created, status, pr_url, description, source, worktree, watch, retain)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, 'worktree', ?, 1, ?)`)
        .run(id, projectId, projects[projectId].repository, info.branch, info.sha, author, Date.now(), info.id, retain);
      log('Queued worktree ' + info.id + ' for session ' + id + '.');
      watchers.start({ id, path: info.path, output: projects[projectId].output });
      pump();
      return json(response, 201, { id });
    }
    if (typeof input.project !== 'string' || !Object.hasOwn(projects, input.project)) throw new HttpError(404, 'Unknown project.');
    const project = projects[input.project];
    branchRequests.delete(project.remote);
    const branch = (await branches(project)).find(item => item.name === input.branch);
    if (!branch) throw new HttpError(404, 'Branch no longer exists.');
    const pr = await findPullRequest(project, branch.name);
    const id = randomUUID();
    db.prepare(`INSERT INTO sessions
      (id, project, repository, branch, sha, author, created, status, pr_url, description, retain)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`)
      .run(id, input.project, project.repository, branch.name, branch.sha, author, Date.now(), pr.url ?? null, pr.description ?? null, retain);
    log('Queued ' + describe({ id, project: input.project, branch: branch.name, sha: branch.sha }) + '.');
    pump();
    return json(response, 201, { id });
  }
  const sessionRoute = /^\/api\/sessions\/([0-9a-f-]+)(?:\/(note|feedback|rebuild|delete|retain))?$/.exec(pathname);
  if (sessionRoute) {
    const [, id, action] = sessionRoute;
    const session = sessionById.get(id);
    if (!session) throw new HttpError(404, 'Session not found.');
    if (method === 'DELETE' && !action) {
      checkOrigin(request);
      await deleteSession(session);
      return json(response, 200, { id, deleted: true });
    }
    if (method === 'GET' && !action) {
      const feedback = db.prepare('SELECT * FROM feedback WHERE session = ? ORDER BY id').all(id);
      return json(response, 200, { ...publicSession(session, previewDomainFor(host)), feedback });
    }
    if (method === 'POST' && action) {
      if (action === 'delete') {
        checkOrigin(request);
        await deleteSession(session);
        return json(response, 200, { id, deleted: true });
      }
      const input = await readBody(request);
      if (action === 'note') {
        if (typeof input.note !== 'string' || input.note.length > 4000) throw new HttpError(400, 'Enter up to 4,000 characters.');
        db.prepare('UPDATE sessions SET note = ? WHERE id = ?').run(input.note.trim(), id);
      } else if (action === 'feedback') {
        if (!['Bug', 'Add', 'Remove'].includes(input.category) || typeof input.body !== 'string'
          || !input.body.trim() || input.body.length > 4000) throw new HttpError(400, 'Choose a category and enter feedback.');
        db.prepare('INSERT INTO feedback (session, author, category, body, created) VALUES (?, ?, ?, ?, ?)')
          .run(id, author, input.category, input.body.trim(), Date.now());
      } else if (action === 'retain') {
        if (typeof input.retain !== 'boolean') throw new HttpError(400, 'Choose whether to retain the session.');
        db.prepare('UPDATE sessions SET retain = ? WHERE id = ?').run(input.retain ? 1 : 0, id);
        const updated = sessionById.get(id);
        if (!input.retain && shouldExpire(updated)) await expireSession(updated);
        return json(response, 200, { id, retain: input.retain });
      } else {
        if (!Object.hasOwn(projects, session.project) || projects[session.project].repository !== session.repository) {
          throw new HttpError(409, 'This repository is no longer configured for the session project.');
        }
        const watchRebuild = session.source === 'worktree' && session.watch
          && !['queued', 'building'].includes(session.status);
        if (!['expired', 'failed'].includes(session.status) && !watchRebuild) {
          throw new HttpError(409, 'This session cannot be rebuilt right now.');
        }
        const worktreePath = watchRebuild && worktreeRoot
          ? resolveWorktreePath(worktreeRoot, session.worktree) : null;
        if (watchRebuild && !worktreePath) {
          throw new HttpError(409, 'The watched worktree is no longer available.');
        }
        if (!demo) await stopSidecar(id, data, { keepWorkspace: false }).catch(error => {
          logError('Could not stop server sidecar before rebuilding session ' + id + ': ' + (error.message || error));
        });
        if (worktreePath) {
          watchers.start({ id, path: worktreePath, output: projects[session.project]?.output });
        }
        db.prepare("UPDATE sessions SET status = 'queued', error = NULL WHERE id = ?").run(id);
        log('Requeued ' + describe(session) + '.');
        pump();
      }
      return json(response, 200, { id });
    }
  }
  if (['GET', 'HEAD'].includes(method)) {
    if (pathname === '/' || /^\/session\/[0-9a-f-]+$/.test(pathname)) return file(response, request, publicRoot, '/index.html');
    if (['/app.js', '/state.mjs', '/theme.js', '/style.css'].includes(pathname)) return file(response, request, publicRoot, pathname);
  }
  throw new HttpError(404, 'Not found.');
}

if (!demo) {
  log('Starting VibeCheck service for ' + dashboardHosts.join(', ')
    + ' (previews: ' + previewDomains.join(', ') + ').');
  await prepareSidecars(data);
  await clearBuilds(data);
  const validServerSessions = new Set(
    db.prepare("SELECT id, project, repository FROM sessions WHERE status = 'ready'").all()
      .filter(session => Object.hasOwn(projects, session.project))
      .filter(session => projects[session.project].server
        && projects[session.project].repository === session.repository)
      .map(session => session.id),
  );
  await clearSidecars(data, validServerSessions);
}
const interrupted = db.prepare("SELECT id, built FROM sessions WHERE status = 'building'").all();
for (const session of interrupted) {
  if (session.built == null) await rm(join(data, 'preview-' + session.id), { recursive: true, force: true });
}
db.exec("UPDATE sessions SET status = 'queued' WHERE status = 'building'");
if (interrupted.length) log('Requeued ' + interrupted.length + ' interrupted build(s).');
await expire();
for (const session of db.prepare(
  "SELECT * FROM sessions WHERE source = 'worktree' AND watch = 1 AND status != 'expired'",
).all()) {
  const path = worktreeRoot ? resolveWorktreePath(worktreeRoot, session.worktree) : null;
  if (!path) {
    logError('Watched worktree unavailable for ' + describe(session) + '.');
    continue;
  }
  watchers.start({ id: session.id, path, output: projects[session.project]?.output });
}
process.once('SIGTERM', () => {
  watchers.stopAll();
  process.exit(0);
});
process.once('SIGINT', () => {
  watchers.stopAll();
  process.exit(0);
});
async function expirePeriodically() {
  try {
    await expire();
  } catch (error) {
    logError('Could not expire previews: ' + (error.message || error));
  }
  try {
    await stopIdleSidecars(data);
  } catch (error) {
    logError('Could not stop idle server sidecars: ' + (error.message || error));
  } finally {
    setTimeout(expirePeriodically, 60_000).unref();
  }
}
setTimeout(expirePeriodically, 60_000).unref();
pump();

async function handleUpgrade(request, socket, head) {
  const host = request.headers.host?.toLowerCase();
  if (!previewAuthorities.includes(host) || request.method !== 'GET') return socket.destroy();
  const url = new URL(request.url || '/', primaryDashboardOrigin);
  const resolved = previewRequest(url, request);
  if (!resolved) return socket.destroy();
  const session = sessionById.get(resolved.id);
  if (!previewAvailable(session)) return socket.destroy();
  const project = Object.hasOwn(projects, session.project) ? projects[session.project] : null;
  if (!project?.server || project.repository !== session.repository
    || !matchesSidecarPath(project.server, resolved.path)) {
    return socket.destroy();
  }
  await proxyUpgrade({
    request, socket, head, session, project, data, hostData,
    path: resolved.path + url.search, proto: scheme.slice(0, -3),
  });
}

const server = createServer((request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  handle(request, response).catch(error => {
    if (response.headersSent) return response.destroy();
    if (!error.status) {
      logError('Request failed ' + request.method + ' ' + request.url + ': ' + (error.stack || error.message));
    }
    json(response, error.status || 500, { error: error.status ? error.message : 'Request failed.' });
  });
});
server.on('upgrade', (request, socket, head) => {
  handleUpgrade(request, socket, head).catch(error => {
    logError('Upgrade failed ' + request.method + ' ' + request.url + ': ' + (error.message || error));
    socket.destroy();
  });
});
server.listen(demo ? Number(port) : 8080, demo ? '0.0.0.0' : undefined, () => {
  if (demo) log('VibeCheck demo: ' + primaryDashboardOrigin);
  else log('VibeCheck dashboard listening on :8080 for ' + dashboardHosts.join(', ') + '.');
});
