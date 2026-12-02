import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { log, logError, run } from './builds.mjs';

const RELAY_SCRIPT = 'sidecar-relay.mjs';
const RELAY_LABEL = 'homelab.vibecheck.relay=true';
const SIDECAR_LABEL = 'homelab.vibecheck.sidecar=true';
const RELAY_IMAGE = process.env.VIBECHECK_SIDECAR_RELAY_IMAGE
  || process.env.SUPPORT_SIDECAR_RELAY_IMAGE
  || 'docker.io/library/node:24-alpine';
const DEFAULT_IDLE_TIMEOUT = 30 * 60 * 1000;
const MAX_PROXY_BODY = 16 * 1024 * 1024;
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

const states = new Map();

const containerName = id => 'vibecheck-server-' + id;
const relayName = id => 'vibecheck-relay-' + id;
const socketPath = (data, id) => join(data, 'sidecars', id + '.sock');
const workspacePath = (data, id) => join(data, 'server-' + id);

function hostDataDir(data) {
  return process.env.VIBECHECK_HOST_DATA_DIR || process.env.SUPPORT_HOST_DATA_DIR || data;
}

function failure(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function isConnectionError(error) {
  return ['ECONNREFUSED', 'ECONNRESET', 'ENOENT', 'EPIPE', 'EHOSTUNREACH'].includes(error.code);
}

export function matchesSidecarPath(server, pathname) {
  return server.paths.some(prefix => {
    const path = prefix === '/' ? '/' : prefix.replace(/\/+$/, '');
    return path === '/' || pathname === path || pathname.startsWith(path + '/');
  });
}

export async function prepareSidecars(data) {
  const directory = join(data, 'sidecars');
  await mkdir(directory, { recursive: true });
  // The relay runs in a separate container and may see a different UID mapping
  // than VibeCheck. Keep this socket-only directory writable by the relay and
  // readable by VibeCheck; the socket itself is chmod 0666 by the relay.
  await chmod(directory, 0o777).catch(error => {
    logError('Could not set sidecar socket directory permissions: ' + (error.message || error));
  });
  const source = await readFile(new URL('./sidecar-relay.mjs', import.meta.url));
  await writeFile(join(directory, RELAY_SCRIPT), source, { mode: 0o644 });
  await chmod(join(directory, RELAY_SCRIPT), 0o644).catch(() => {});
}

async function containerRunning(name) {
  try {
    const value = await run('docker', ['inspect', '--format', '{{.State.Running}}', name], { timeout: 10_000 });
    return value.trim() === 'true';
  } catch {
    return false;
  }
}

async function containerLogs(name) {
  let output = '';
  try {
    await run('docker', ['logs', '--tail', '200', name], {
      timeout: 10_000,
      onOutput: (_stream, chunk) => {
        output = (output + chunk).slice(-64_000);
      },
    });
  } catch {}
  return output.trim();
}

function probe(socket, path) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      socketPath: socket,
      path,
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'vibecheck-sidecar-probe' },
    }, response => {
      response.resume();
      response.on('error', reject);
      response.on('end', () => {
        if (response.statusCode && response.statusCode < 500) resolve();
        else reject(new Error('readiness returned HTTP ' + response.statusCode));
      });
    });
    request.setTimeout(4_000, () => request.destroy(new Error('readiness probe timed out')));
    request.on('error', reject);
    request.end();
  });
}

async function removeContainers(id) {
  for (const name of [relayName(id), containerName(id)]) {
    await run('docker', ['rm', '-f', name], { timeout: 30_000 }).catch(() => {});
  }
}

async function startSidecar({ session, project, data, hostData }) {
  const id = session.id;
  const server = project.server;
  const workspace = workspacePath(data, id);
  let workspaceInfo;
  try {
    workspaceInfo = await stat(workspace);
  } catch {
    throw failure(409, 'This session has no retained server workspace. Build a new session to run its server.');
  }
  if (!workspaceInfo.isDirectory()) {
    throw failure(409, 'The retained server workspace for this session is invalid. Build a new session.');
  }

  await prepareSidecars(data);
  await removeContainers(id);
  await rm(socketPath(data, id), { force: true }).catch(() => {});

  const hostWorkspace = join(hostData, 'server-' + id);
  const hostSockets = join(hostData, 'sidecars');
  const image = server.image || project.image;
  const network = server.network || 'bridge';
  const memory = server.memory || '1g';
  const tmpfsSize = server.tmpfsSize || '512m';
  const readOnly = server.readOnly !== false;
  const workdir = '/work' + (server.workdir ? '/' + server.workdir : '');

  const args = [
    'create', '--name', containerName(id),
    '--label', SIDECAR_LABEL,
    '--label', 'homelab.vibecheck.session=' + id,
    '--memory', memory, '--memory-swap', memory,
    '--cpus', String(server.cpus ?? '1'),
    '--pids-limit', String(server.pids ?? 256),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--read-only',
    '--tmpfs', '/tmp:rw,nosuid,nodev,exec,size=' + tmpfsSize + ',mode=1777',
    '--env', 'HOME=/tmp', '--env', 'TMPDIR=/tmp', '--env', 'PORT=' + server.port,
    '--log-driver', 'json-file', '--log-opt', 'max-size=1m', '--log-opt', 'max-file=1',
    '--user', process.getuid() + ':' + process.getgid(),
    '--mount', 'type=bind,source=' + hostWorkspace + ',target=/work' + (readOnly ? ',readonly' : ''),
    '--workdir', workdir,
    '--entrypoint', '/bin/sh',
  ];
  if (network !== 'bridge') args.push('--network', network);
  for (const name of server.env ?? []) {
    if (process.env[name] !== undefined) args.push('--env', name);
  }
  args.push(image, '-ec', server.command);

  log('Starting server sidecar for session ' + id + '.');
  try {
    await run('docker', args, { timeout: 180_000 });
    await run('docker', ['start', containerName(id)], { timeout: 30_000 });

    await run('docker', [
      'create', '--name', relayName(id),
      '--label', RELAY_LABEL,
      '--label', 'homelab.vibecheck.session=' + id,
      '--network', 'container:' + containerName(id),
      '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,exec,size=64m,mode=1777',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--user', process.getuid() + ':' + process.getgid(),
      '--mount', 'type=bind,source=' + hostSockets + ',target=/sockets',
      '--log-driver', 'json-file', '--log-opt', 'max-size=1m', '--log-opt', 'max-file=1',
      '--entrypoint', 'node',
      RELAY_IMAGE,
      '/sockets/' + RELAY_SCRIPT,
      '/sockets/' + id + '.sock',
      String(server.port),
      server.host || '127.0.0.1',
    ], { timeout: 180_000 });
    await run('docker', ['start', relayName(id)], { timeout: 30_000 });

    const timeout = server.startTimeout ?? 120_000;
    const deadline = Date.now() + timeout;
    let lastError;
    while (Date.now() < deadline) {
      const running = await Promise.all([
        containerRunning(containerName(id)),
        containerRunning(relayName(id)),
      ]);
      if (!running[0] || !running[1]) {
        const logs = [
          await containerLogs(containerName(id)),
          await containerLogs(relayName(id)),
        ].filter(Boolean).join('\n');
        throw new Error('Server sidecar or relay exited before it was ready.'
          + (logs ? '\n' + logs : ''));
      }
      try {
        await probe(socketPath(data, id), server.readyPath || '/');
        log('Server sidecar ready for session ' + id + '.');
        return;
      } catch (error) {
        lastError = error;
        await delay(350);
      }
    }

    const logs = [
      await containerLogs(containerName(id)),
      await containerLogs(relayName(id)),
    ].filter(Boolean).join('\n');
    throw new Error('Server sidecar did not become ready within '
      + Math.round(timeout / 1000) + 's.'
      + (lastError ? ' ' + lastError.message : '')
      + (logs ? '\n' + logs : ''));
  } catch (error) {
    await removeContainers(id);
    await rm(socketPath(data, id), { force: true }).catch(() => {});
    throw error;
  }
}

export async function ensureSidecar({ session, project, data, hostData = hostDataDir(data) }) {
  if (!project?.server) throw new Error('No server is configured for this project.');

  const id = session.id;
  let state = states.get(id);
  if (state?.stopping) {
    await state.stopping.catch(() => {});
    state = states.get(id);
  }
  if (state?.promise) return state.promise;
  if (state?.ready) {
    state.lastUsed = Date.now();
    return state;
  }

  state = {
    promise: null,
    ready: false,
    stopping: null,
    active: 0,
    lastUsed: Date.now(),
    idleTimeout: project.server.idleTimeout ?? DEFAULT_IDLE_TIMEOUT,
  };
  states.set(id, state);
  state.promise = startSidecar({ session, project, data, hostData })
    .then(() => {
      state.ready = true;
      state.promise = null;
      state.lastUsed = Date.now();
      return state;
    })
    .catch(error => {
      states.delete(id);
      logError('Server sidecar failed for session ' + id + ': ' + (error.message || error));
      throw error;
    });
  return state.promise;
}

export async function stopSidecar(sessionId, data, { keepWorkspace = true, force = false } = {}) {
  const state = states.get(sessionId);
  if (state) {
    if (!force && keepWorkspace && state.active > 0) return;
    state.stopping = (async () => {
      if (state.promise) await state.promise.catch(() => {});
      await removeContainers(sessionId);
      await rm(socketPath(data, sessionId), { force: true }).catch(() => {});
      if (!keepWorkspace) {
        await rm(workspacePath(data, sessionId), { recursive: true, force: true }).catch(() => {});
      }
      states.delete(sessionId);
      log('Stopped server sidecar for session ' + sessionId + '.');
    })();
    await state.stopping;
    return;
  }

  await removeContainers(sessionId);
  await rm(socketPath(data, sessionId), { force: true }).catch(() => {});
  if (!keepWorkspace) {
    await rm(workspacePath(data, sessionId), { recursive: true, force: true }).catch(() => {});
  }
}

export async function stopIdleSidecars(data) {
  const now = Date.now();
  for (const [id, state] of [...states]) {
    if (!state.ready || state.promise || state.stopping || state.active > 0) continue;
    if (!state.idleTimeout || now - state.lastUsed < state.idleTimeout) continue;
    log('Stopping idle server sidecar for session ' + id + '.');
    await stopSidecar(id, data, { keepWorkspace: true }).catch(error => {
      logError('Could not stop idle server sidecar for session ' + id + ': ' + (error.message || error));
    });
  }
}

export async function clearSidecars(data, validSessionIds = new Set()) {
  const containers = new Set();
  for (const label of [SIDECAR_LABEL, RELAY_LABEL]) {
    const output = await run('docker', ['ps', '-aq', '--filter', 'label=' + label], { timeout: 30_000 })
      .catch(error => {
        logError('Could not list stale server sidecars: ' + (error.message || error));
        return '';
      });
    for (const id of output.trim().split(/\s+/).filter(Boolean)) containers.add(id);
  }
  if (containers.size) {
    await run('docker', ['rm', '-f', ...containers], { timeout: 60_000 })
      .catch(error => logError('Could not remove stale server sidecars: ' + (error.message || error)));
  }

  const directory = join(data, 'sidecars');
  for (const name of await readdir(directory).catch(() => [])) {
    if (name.endsWith('.sock')) await rm(join(directory, name), { force: true }).catch(() => {});
  }
  for (const entry of await readdir(data).catch(() => [])) {
    if (/^server-[0-9a-f-]{36}$/.test(entry) && !validSessionIds.has(entry.slice(7))) {
      await rm(join(data, entry), { recursive: true, force: true }).catch(() => {});
    }
  }

  states.clear();
  if (containers.size) log('Removed ' + containers.size + ' stale server sidecar container(s).');
}

function forwardedHeaders(request, session, proto) {
  const headers = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (!HOP_BY_HOP.has(name)) headers[name] = value;
  }
  const host = request.headers.host;
  if (host) headers.host = host;
  headers['x-forwarded-host'] = host || '';
  headers['x-forwarded-proto'] = proto;
  headers['x-forwarded-prefix'] = '/' + session.id;
  headers['x-forwarded-for'] = [request.headers['x-forwarded-for'], request.socket?.remoteAddress]
    .filter(Boolean).join(', ');
  return headers;
}

function upgradeHeaders(request, session, proto) {
  const headers = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (!['proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding'].includes(name)) {
      headers[name] = value;
    }
  }
  const host = request.headers.host;
  if (host) headers.host = host;
  headers['x-forwarded-host'] = host || '';
  headers['x-forwarded-proto'] = proto;
  headers['x-forwarded-prefix'] = '/' + session.id;
  headers['x-forwarded-for'] = [request.headers['x-forwarded-for'], request.socket?.remoteAddress]
    .filter(Boolean).join(', ');
  return headers;
}

function forwardedResponseHeaders(headers) {
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(name)) result[name] = value;
  }
  return result;
}

export async function proxyToSidecar({ request, response, session, project, data, hostData, path, proto }) {
  const length = Number(request.headers['content-length']);
  if (Number.isFinite(length) && length > MAX_PROXY_BODY) {
    throw failure(413, 'Request is too large.');
  }

  let state;
  try {
    state = await ensureSidecar({ session, project, data, hostData });
  } catch (error) {
    logError('Could not start server sidecar for session ' + session.id + ': ' + (error.message || error));
    throw error.status ? error : failure(502, 'Preview server is unavailable.');
  }
  if (response.destroyed) return;

  state.active++;
  state.lastUsed = Date.now();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    state.active = Math.max(0, state.active - 1);
    state.lastUsed = Date.now();
  };
  response.once('close', release);
  response.once('finish', release);

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const target = httpRequest({
        socketPath: socketPath(data, session.id),
        path,
        method: request.method,
        headers: forwardedHeaders(request, session, proto),
      }, upstream => {
        settled = true;
        try {
          response.writeHead(upstream.statusCode || 502, forwardedResponseHeaders(upstream.headers));
        } catch (error) {
          upstream.resume();
          reject(error);
          return;
        }
        upstream.on('error', () => response.destroy());
        upstream.pipe(response);
        resolve();
      });
      target.on('error', error => {
        if (settled) response.destroy();
        else reject(error);
      });
      request.on('aborted', () => target.destroy());
      request.on('error', () => target.destroy());
      response.once('close', () => target.destroy());
      request.pipe(target);
    });
  } catch (error) {
    release();
    logError('Server sidecar proxy failed for session ' + session.id + ': ' + (error.message || error));
    if (isConnectionError(error)) {
      void stopSidecar(session.id, data, { keepWorkspace: true }).catch(stopError => {
        logError('Could not recycle server sidecar for session ' + session.id + ': ' + (stopError.message || stopError));
      });
    }
    throw failure(502, 'Preview server is unavailable.');
  }
}

function rawResponseHead(statusCode, statusMessage, rawHeaders) {
  let head = 'HTTP/1.1 ' + (statusCode || 502) + ' ' + (statusMessage || 'Bad Gateway') + '\r\n';
  for (let index = 0; index < rawHeaders.length; index += 2) {
    head += rawHeaders[index] + ': ' + rawHeaders[index + 1] + '\r\n';
  }
  return head + '\r\n';
}

function writeUpgradeError(socket, status, message) {
  if (socket.destroyed) return;
  const body = JSON.stringify({ error: message });
  socket.end('HTTP/1.1 ' + status + ' Bad Gateway\r\n'
    + 'Content-Type: application/json; charset=utf-8\r\n'
    + 'Content-Length: ' + Buffer.byteLength(body) + '\r\n'
    + 'Connection: close\r\n\r\n' + body);
}

export async function proxyUpgrade({ request, socket, head, session, project, data, hostData, path, proto }) {
  socket.pause();

  let state;
  try {
    state = await ensureSidecar({ session, project, data, hostData });
  } catch (error) {
    logError('Could not start server sidecar for upgrade session ' + session.id + ': ' + (error.message || error));
    writeUpgradeError(socket, 502, 'Preview server is unavailable.');
    return;
  }
  if (socket.destroyed) return;

  state.active++;
  state.lastUsed = Date.now();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    state.active = Math.max(0, state.active - 1);
    state.lastUsed = Date.now();
  };
  socket.once('close', release);

  let settled = false;
  const target = httpRequest({
    socketPath: socketPath(data, session.id),
    path,
    method: request.method,
    headers: upgradeHeaders(request, session, proto),
  }, response => {
    settled = true;
    socket.write(rawResponseHead(response.statusCode, response.statusMessage, response.rawHeaders));
    response.on('error', () => socket.destroy());
    response.pipe(socket);
  });

  target.on('upgrade', (response, upstream, upstreamHead) => {
    settled = true;
    socket.write(rawResponseHead(response.statusCode, response.statusMessage, response.rawHeaders));
    if (upstreamHead.length) socket.write(upstreamHead);
    if (head?.length) upstream.write(head);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    upstream.pipe(socket).pipe(upstream);
    socket.resume();
  });

  target.on('error', error => {
    if (settled) {
      socket.destroy();
      return;
    }
    logError('Server sidecar upgrade failed for session ' + session.id + ': ' + (error.message || error));
    if (isConnectionError(error)) {
      void stopSidecar(session.id, data, { keepWorkspace: true }).catch(stopError => {
        logError('Could not recycle server sidecar for session ' + session.id + ': ' + (stopError.message || stopError));
      });
    }
    writeUpgradeError(socket, 502, 'Preview server is unavailable.');
  });

  socket.once('close', () => target.destroy());
  target.end();
}
