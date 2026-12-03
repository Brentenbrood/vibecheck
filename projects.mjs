export class ProjectError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const repositoryPart = /^[A-Za-z0-9_.-]+$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const projectIdPattern = /^[a-z0-9-]+$/;
const outputPattern = /^[\w-]+(?:\.[\w-]+)*$/;
const envNamePattern = /^[A-Z_][A-Z0-9_]*$/;
const workdirPattern = /^[\w.-]+(?:\/[\w.-]+)*$/;
const sizePattern = /^\d+(?:\.\d+)?(?:[kmg])?$/i;

export function normalizeRepository(value) {
  if (typeof value !== 'string') {
    throw new ProjectError(400, 'Enter a GitHub repository.');
  }
  let repository = value.trim();
  if (!repository) throw new ProjectError(400, 'Enter a GitHub repository.');

  const ssh = /^git@github\.com:([^/]+)\/(.+)$/i.exec(repository);
  if (ssh) {
    repository = ssh[1] + '/' + ssh[2];
  } else if (/^https?:\/\//i.test(repository) || /^(?:www\.)?github\.com\//i.test(repository)) {
    if (!/^https?:\/\//i.test(repository)) repository = 'https://' + repository;
    let url;
    try {
      url = new URL(repository);
    } catch {
      throw new ProjectError(400, 'Enter a GitHub repository as owner/repo or a GitHub URL.');
    }
    if (!['github.com', 'www.github.com'].includes(url.hostname.toLowerCase())) {
      throw new ProjectError(400, 'Only github.com repositories are supported.');
    }
    try {
      repository = decodeURIComponent(url.pathname);
    } catch {
      throw new ProjectError(400, 'Enter a GitHub repository as owner/repo or a GitHub URL.');
    }
  }

  repository = repository.replace(/^\/+|\/+$/g, '');
  if (/\.git$/i.test(repository)) repository = repository.slice(0, -4);
  const parts = repository.split('/');
  if (parts.length !== 2 || !repositoryPattern.test(repository)
    || parts.some(part => part === '.' || part === '..' || part.includes('..'))
    || !repositoryPart.test(parts[0]) || !repositoryPart.test(parts[1])
    || repository.length > 200) {
    throw new ProjectError(400, 'Enter a GitHub repository as owner/repo or a GitHub URL.');
  }
  return parts[0] + '/' + parts[1];
}

export function repositoryRemote(repository) {
  return 'https://github.com/' + normalizeRepository(repository) + '.git';
}

export function uniqueProjectId(repository, existingIds) {
  const name = normalizeRepository(repository).split('/')[1];
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
    || 'project';
  let id = base;
  let index = 2;
  while (existingIds.has(id)) id = base + '-' + index++;
  return id;
}

function humanizeRepositoryName(name) {
  return name.replace(/[-_.]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/\b\w/g, character => character.toUpperCase()) || 'Project';
}

export function templateForRepository(repository) {
  const normalized = normalizeRepository(repository);
  return {
    name: humanizeRepositoryName(normalized.split('/')[1]),
    repository: normalized,
    remote: repositoryRemote(normalized),
    image: 'docker.io/library/node:24-bookworm',
    command: 'npm ci --no-audit --no-fund && npm run build',
    output: 'dist',
  };
}

const validSize = value => typeof value === 'string'
  && sizePattern.test(value) && Number.parseFloat(value) > 0;

const validCpus = value => {
  const number = Number(value);
  return (typeof value === 'number' || typeof value === 'string')
    && Number.isFinite(number) && number > 0;
};

export function normalizeServer(id, server) {
  const fail = message => {
    throw new ProjectError(400, 'Invalid server configuration for ' + id + ': ' + message);
  };
  if (!server || typeof server !== 'object' || Array.isArray(server)) {
    fail('expected an object.');
  }
  if (typeof server.command !== 'string' || !server.command.trim()) fail('start command is required.');
  if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) {
    fail('port must be an integer from 1 to 65535.');
  }
  if (!Array.isArray(server.paths) || !server.paths.length) fail('proxy paths are required.');
  if (server.paths.some(path => typeof path !== 'string' || !path.startsWith('/')
    || path.includes('?') || path.includes('#'))) {
    fail('proxy paths must start with /.');
  }

  const result = {
    command: server.command.trim(),
    port: server.port,
    paths: server.paths.map(path => path.trim()).filter(Boolean),
  };
  if (!result.paths.length) fail('proxy paths are required.');

  if (server.workdir !== undefined) {
    if (typeof server.workdir !== 'string' || !workdirPattern.test(server.workdir)
      || server.workdir.split('/').includes('..')) {
      fail('working directory must be a relative path.');
    }
    result.workdir = server.workdir;
  }
  if (server.readyPath !== undefined) {
    if (typeof server.readyPath !== 'string' || !server.readyPath.startsWith('/')) {
      fail('ready path must start with /.');
    }
    result.readyPath = server.readyPath;
  }
  if (server.image !== undefined) {
    if (typeof server.image !== 'string' || !server.image.trim()) fail('image must not be empty.');
    result.image = server.image.trim();
  }
  if (server.env !== undefined) {
    if (!Array.isArray(server.env) || server.env.some(name => typeof name !== 'string'
      || !envNamePattern.test(name))) {
      fail('environment names must use uppercase letters, numbers, and underscores.');
    }
    result.env = [...new Set(server.env)];
  }
  if (server.readOnly !== undefined) {
    if (typeof server.readOnly !== 'boolean') fail('readOnly must be true or false.');
    result.readOnly = server.readOnly;
  }
  if (server.network !== undefined) {
    if (!['bridge', 'none'].includes(server.network)) fail('network must be bridge or none.');
    result.network = server.network;
  }
  if (server.memory !== undefined) {
    if (!validSize(server.memory)) fail('memory must be a size such as 1g or 512m.');
    result.memory = server.memory;
  }
  if (server.cpus !== undefined) {
    if (!validCpus(server.cpus)) fail('cpus must be a positive number.');
    result.cpus = server.cpus;
  }
  if (server.pids !== undefined) {
    if (!Number.isInteger(server.pids) || server.pids < 1) fail('pids must be a positive integer.');
    result.pids = server.pids;
  }
  if (server.startTimeout !== undefined) {
    if (!Number.isInteger(server.startTimeout) || server.startTimeout < 1000) {
      fail('startTimeout must be at least 1000 milliseconds.');
    }
    result.startTimeout = server.startTimeout;
  }
  if (server.idleTimeout !== undefined) {
    if (!Number.isInteger(server.idleTimeout) || server.idleTimeout < 0) {
      fail('idleTimeout must be zero or more milliseconds.');
    }
    result.idleTimeout = server.idleTimeout;
  }
  if (server.tmpfsSize !== undefined) {
    if (!validSize(server.tmpfsSize)) fail('tmpfsSize must be a size such as 256m.');
    result.tmpfsSize = server.tmpfsSize;
  }
  if (server.host !== undefined) {
    if (typeof server.host !== 'string' || !/^[a-zA-Z0-9.:-]+$/.test(server.host)) {
      fail('host must be a hostname or IP address.');
    }
    result.host = server.host;
  }
  return result;
}

export function validateProject(id, project) {
  if (!projectIdPattern.test(id)) throw new ProjectError(400, 'Invalid project id.');
  if (!project || typeof project !== 'object' || Array.isArray(project)) {
    throw new ProjectError(400, 'Invalid project configuration for ' + id + '.');
  }
  const repository = normalizeRepository(project.repository);
  const remote = repositoryRemote(repository);
  if (project.remote !== undefined && project.remote !== remote) {
    throw new ProjectError(400, 'Project ' + id + ' has a remote that does not match its repository.');
  }
  const name = typeof project.name === 'string' ? project.name.trim() : '';
  if (!name || name.length > 120) {
    throw new ProjectError(400, 'Project ' + id + ' needs a name of up to 120 characters.');
  }
  const image = typeof project.image === 'string' ? project.image.trim() : '';
  if (!image || image.length > 300) {
    throw new ProjectError(400, 'Project ' + id + ' needs a container image.');
  }
  const command = typeof project.command === 'string' ? project.command.trim() : '';
  if (!command || command.length > 20_000) {
    throw new ProjectError(400, 'Project ' + id + ' needs a build command of up to 20,000 characters.');
  }
  const output = typeof project.output === 'string' ? project.output.trim() : '';
  if (!outputPattern.test(output) || output.length > 120) {
    throw new ProjectError(400, 'Project ' + id + ' needs a single output directory name.');
  }

  const result = { name, repository, remote, image, command, output };
  if (project.server !== undefined) result.server = normalizeServer(id, project.server);
  return result;
}

export function createProjectStore({ db, baseProjects }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_configs (
      id TEXT PRIMARY KEY,
      config TEXT NOT NULL,
      origin TEXT NOT NULL,
      created INTEGER NOT NULL,
      updated INTEGER NOT NULL
    );
  `);
  const baseIds = new Set(Object.keys(baseProjects));
  const selectRows = db.prepare('SELECT id, config, origin FROM project_configs ORDER BY created, id');
  const selectRow = db.prepare('SELECT id, config, origin, created, updated FROM project_configs WHERE id = ?');
  const writeRow = db.prepare(`
    INSERT INTO project_configs (id, config, origin, created, updated)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET config = excluded.config, origin = excluded.origin,
      updated = excluded.updated
  `);
  const removeRow = db.prepare('DELETE FROM project_configs WHERE id = ?');

  function buildSnapshot(rows) {
    const result = {};
    for (const [id, project] of Object.entries(baseProjects)) result[id] = project;
    for (const row of rows) {
      if (row.origin === 'base') {
        if (baseIds.has(row.id)) result[row.id] = JSON.parse(row.config);
      } else if (row.origin === 'custom' && !baseIds.has(row.id)) {
        result[row.id] = JSON.parse(row.config);
      }
    }
    return result;
  }

  function snapshot() {
    return buildSnapshot(selectRows.all());
  }

  function assertUniqueRepository(repository, id) {
    const normalized = repository.toLowerCase();
    for (const [otherId, project] of Object.entries(snapshot())) {
      if (otherId !== id && project.repository.toLowerCase() === normalized) {
        throw new ProjectError(409, 'The repository ' + repository + ' is already configured.');
      }
    }
  }

  function list() {
    const rows = selectRows.all();
    const effective = buildSnapshot(rows);
    const overridden = new Set(rows.filter(row => row.origin === 'base').map(row => row.id));
    return Object.entries(effective).map(([id, config]) => ({
      id,
      ...config,
      builtin: baseIds.has(id),
      custom: !baseIds.has(id),
      overridden: overridden.has(id),
    }));
  }

  function view(id) {
    return list().find(project => project.id === id) || null;
  }

  function create(input) {
    const repository = normalizeRepository(input?.repository);
    const id = uniqueProjectId(repository, new Set(Object.keys(snapshot())));
    const project = validateProject(id, { ...input, remote: undefined });
    assertUniqueRepository(project.repository, id);
    const now = Date.now();
    writeRow.run(id, JSON.stringify(project), 'custom', now, now);
    return { id, project };
  }

  function update(id, input) {
    if (!baseIds.has(id) && !selectRow.get(id)) throw new ProjectError(404, 'Project not found.');
    const project = validateProject(id, { ...input, remote: undefined });
    assertUniqueRepository(project.repository, id);
    const existing = selectRow.get(id);
    const now = Date.now();
    writeRow.run(id, JSON.stringify(project), baseIds.has(id) ? 'base' : 'custom',
      existing?.created ?? now, now);
    return { id, project };
  }

  function reset(id) {
    if (!baseIds.has(id)) throw new ProjectError(400, 'Only built-in projects can be reset.');
    if (!selectRow.get(id)) throw new ProjectError(400, 'This project already uses its default configuration.');
    removeRow.run(id);
    return { id };
  }

  function remove(id) {
    if (baseIds.has(id)) {
      throw new ProjectError(400, 'Built-in projects cannot be deleted. Reset it instead.');
    }
    if (!selectRow.get(id)) throw new ProjectError(404, 'Project not found.');
    removeRow.run(id);
    return { id };
  }

  return { snapshot, list, view, create, update, reset, remove };
}
