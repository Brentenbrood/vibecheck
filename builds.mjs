import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { syncWorktree } from './workspace.mjs';

const stamp = () => new Date().toISOString();
export const log = (...parts) => console.log('[' + stamp() + ']', ...parts);
export const logError = (...parts) => console.error('[' + stamp() + ']', ...parts);

const labels = ['homelab.vibecheck.build=true', 'homelab.support.build=true'];

function lineWriter(prefix, target) {
  let buffer = '';
  const write = chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) target.write('[' + stamp() + '] [' + prefix + '] ' + line + '\n');
  };
  write.flush = () => {
    if (buffer) target.write('[' + stamp() + '] [' + prefix + '] ' + buffer + '\n');
    buffer = '';
  };
  return write;
}

export function run(command, args, { cwd, env = process.env, timeout = 30_000, limit = 64_000, onOutput } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeout);
    const capture = (current, chunk) => limit === Infinity ? current + chunk : (current + chunk).slice(-limit);
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout = capture(stdout, chunk);
      onOutput?.('stdout', chunk);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr = capture(stderr, chunk);
      onOutput?.('stderr', chunk);
    });
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error('Could not start ' + command));
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0 && !timedOut) {
        resolve(stdout);
        return;
      }
      let reason = 'Command failed';
      if (timedOut) reason = 'Build command timed out';
      else if (signal) reason += ' with signal ' + signal;
      else if (code !== null) reason += ' with exit code ' + code;
      reject(new Error(reason + '.\n' + stdout + stderr));
    });
  });
}

export async function stopBuildContainer(sessionId, data) {
  for (const name of [
    'vibecheck-' + sessionId,
    'support-' + sessionId,
    'vibecheck-server-' + sessionId,
    'vibecheck-relay-' + sessionId,
  ]) {
    await run('docker', ['rm', '-f', name]).catch(() => {});
  }
  if (data) {
    for (const prefix of ['work-', 'staging-', 'server-']) {
      await rm(join(data, prefix + sessionId), { recursive: true, force: true }).catch(() => {});
    }
    await rm(join(data, 'preview-' + sessionId + '.old'), { recursive: true, force: true }).catch(() => {});
  }
}

export async function clearBuilds(data) {
  const ids = new Set();
  for (const label of labels) {
    const containers = await run('docker', ['ps', '-aq', '--filter', 'label=' + label]);
    for (const id of containers.trim().split(/\s+/).filter(Boolean)) ids.add(id);
  }
  for (const id of ids) {
    await run('docker', ['rm', '-f', id]);
  }
  if (ids.size) log('Removed ' + ids.size + ' stale build container(s).');
  for (const entry of await readdir(data)) {
    if (/^(work|staging)-[0-9a-f-]{36}$/.test(entry) || /^preview-[0-9a-f-]{36}\.old$/.test(entry)) {
      await rm(join(data, entry), { recursive: true, force: true });
    }
  }
}

export async function publish(source, staging, release) {
  let files = 0;
  let bytes = 0;

  async function copy(from, to) {
    const info = await lstat(from);
    if (++files > 20_000) throw new Error('Preview has too many files.');
    if (info.isDirectory()) {
      await mkdir(to);
      for (const name of await readdir(from)) await copy(join(from, name), join(to, name));
      return;
    }
    if (!info.isFile() || info.nlink !== 1) throw new Error('Preview output contains a special file or link.');
    bytes += info.size;
    if (bytes > 512 * 1024 * 1024) throw new Error('Preview output exceeds 512 MiB.');
    await copyFile(from, to, constants.COPYFILE_EXCL);
  }

  if (!(await lstat(source)).isDirectory()) throw new Error('Output must be a directory.');
  if (!(await lstat(join(source, 'index.html'))).isFile()) throw new Error('Output needs an index.html.');
  await copy(source, staging);

  const previous = release + '.old';
  await rm(previous, { recursive: true, force: true });
  let moved = false;
  try {
    if (await lstat(release).then(() => true).catch(() => false)) {
      await rename(release, previous);
      moved = true;
    }
    await rename(staging, release);
  } catch (error) {
    if (moved) await rename(previous, release).catch(() => {});
    throw error;
  }
  if (moved) await rm(previous, { recursive: true, force: true });
}

export async function prepareWorkspace({ session, project, data, git, worktreePath }) {
  const workspace = join(data, 'work-' + session.id);
  if (session.source === 'worktree') {
    if (!worktreePath) throw new Error('The watched worktree is not available.');
    log('Syncing worktree for session ' + session.id + '.');
    await syncWorktree(worktreePath, workspace);
    return workspace;
  }

  await mkdir(workspace);
  log('Fetching ' + project.repository + ' @ ' + session.sha.slice(0, 8) + ' for session ' + session.id + '.');
  try {
    await git(['init', '--quiet'], { cwd: workspace });
    await git(['fetch', '--quiet', '--depth=1', '--no-tags', project.remote, session.sha], { cwd: workspace });
    await git(['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', session.sha], { cwd: workspace });
  } catch {
    throw new Error('Could not retrieve the pinned commit from GitHub. It may no longer be available.');
  }
  return workspace;
}

export async function buildSession({ session, project, data, git, worktreePath }) {
  const workspace = join(data, 'work-' + session.id);
  const serverWorkspace = join(data, 'server-' + session.id);
  const staging = join(data, 'staging-' + session.id);
  const release = join(data, 'preview-' + session.id);
  const container = 'vibecheck-' + session.id;
  let created = false;
  let keepWorkspace = false;

  try {
    await rm(release + '.old', { recursive: true, force: true });
    await rm(serverWorkspace, { recursive: true, force: true });
    await prepareWorkspace({ session, project, data, git, worktreePath });

    // The workspace owner maps to root in the dedicated rootless engine.
    const hostData = process.env.VIBECHECK_HOST_DATA_DIR || process.env.SUPPORT_HOST_DATA_DIR || data;
    const hostWorkspace = join(hostData, 'work-' + session.id);
    log('Starting build container ' + container + ' for session ' + session.id + '.');
    await run('docker', [
      'create', '--name', container, '--label', 'homelab.vibecheck.build=true',
      '--memory', '4g', '--memory-swap', '4g', '--cpus', '2', '--pids-limit', '256',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,exec,size=1g,mode=1777', '--env', 'HOME=/tmp',
      '--env', 'NODE_OPTIONS=--max-old-space-size=3072',
      '--log-driver', 'none', '--user', process.getuid() + ':' + process.getgid(),
      '--mount', 'type=bind,source=' + hostWorkspace + ',target=/work', '--workdir', '/work',
      '--entrypoint', '/bin/sh', project.image, '-ec', project.command,
    ], { timeout: 180_000 });
    created = true;
    const prefix = 'build ' + session.id.slice(0, 8);
    const stdoutLog = lineWriter(prefix, process.stdout);
    const stderrLog = lineWriter(prefix, process.stderr);
    try {
      await run('docker', ['start', '-a', container], {
        timeout: 600_000,
        limit: Infinity,
        onOutput: (stream, chunk) => (stream === 'stderr' ? stderrLog : stdoutLog)(chunk),
      });
    } catch (error) {
      const state = await run('docker', ['inspect', '--format',
        '{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.State.Error}}', container], { timeout: 10_000 }).catch(() => '');
      const [exitCode, oomKilled, stateError] = state.trim().split('|');
      if (state.trim()) {
        error.message += '\nContainer exit code: ' + (exitCode || 'unknown')
          + ', OOM killed: ' + (oomKilled || 'unknown')
          + (stateError ? ', error: ' + stateError : '') + '.';
      }
      throw error;
    } finally {
      stdoutLog.flush();
      stderrLog.flush();
    }
    await run('docker', ['rm', '-f', container]);
    created = false;
    log('Publishing preview for session ' + session.id + '.');
    await publish(join(workspace, project.output), staging, release);
    if (project.server) {
      await rm(join(workspace, project.output), { recursive: true, force: true });
      await rename(workspace, serverWorkspace);
      keepWorkspace = true;
      log('Keeping server workspace for session ' + session.id + '.');
    }
  } finally {
    if (created) await run('docker', ['rm', '-f', container]);
    await rm(staging, { recursive: true, force: true });
    if (!keepWorkspace) await rm(workspace, { recursive: true, force: true });
  }
}
