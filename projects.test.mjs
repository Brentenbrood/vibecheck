import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  createProjectStore, normalizeRepository, repositoryRemote, templateForRepository, validateProject,
} from './projects.mjs';

const baseConfig = {
  name: 'Base Project',
  repository: 'acme/base',
  remote: 'https://github.com/acme/base.git',
  image: 'docker.io/library/node:24-bookworm',
  command: 'npm ci && npm run build',
  output: 'dist',
};

test('normalizes repository inputs', () => {
  assert.equal(normalizeRepository('acme/widget'), 'acme/widget');
  assert.equal(normalizeRepository('https://github.com/acme/widget'), 'acme/widget');
  assert.equal(normalizeRepository('https://github.com/acme/widget.git'), 'acme/widget');
  assert.equal(normalizeRepository('github.com/acme/widget/'), 'acme/widget');
  assert.equal(normalizeRepository('www.github.com/acme/widget'), 'acme/widget');
  assert.equal(normalizeRepository('git@github.com:acme/widget.git'), 'acme/widget');
  assert.throws(() => normalizeRepository('https://gitlab.com/acme/widget'), /Only github\.com/);
  assert.throws(() => normalizeRepository('acme/widget/tree/main'), /owner\/repo/);
  assert.equal(repositoryRemote('acme/widget'), 'https://github.com/acme/widget.git');
});

test('validates projects and server configuration', () => {
  const project = validateProject('base', baseConfig);
  assert.equal(project.remote, 'https://github.com/acme/base.git');
  assert.equal(project.server, undefined);

  const withServer = validateProject('base', {
    ...baseConfig,
    server: {
      command: 'node server.mjs',
      port: 4000,
      paths: ['/api'],
      env: ['API_KEY'],
      readOnly: true,
      network: 'bridge',
      memory: '1g',
      cpus: '1',
    },
  });
  assert.deepEqual(withServer.server.paths, ['/api']);
  assert.deepEqual(withServer.server.env, ['API_KEY']);

  assert.throws(() => validateProject('base', { ...baseConfig, remote: 'https://github.com/acme/other.git' }),
    /remote/);
  assert.throws(() => validateProject('base', {
    ...baseConfig,
    server: { command: 'node server.mjs', port: 0, paths: ['/api'] },
  }), /port/);
});

test('builds the default project template', () => {
  const template = templateForRepository('https://github.com/acme/widget.git');
  assert.equal(template.name, 'Widget');
  assert.equal(template.repository, 'acme/widget');
  assert.equal(template.remote, 'https://github.com/acme/widget.git');
  assert.equal(template.image, 'docker.io/library/node:24-bookworm');
  assert.equal(template.command, 'npm ci --no-audit --no-fund && npm run build');
  assert.equal(template.output, 'dist');
});

test('project store creates, overrides, resets, and deletes projects', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = createProjectStore({
      db,
      baseProjects: { base: validateProject('base', baseConfig) },
    });

    let list = store.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].builtin, true);
    assert.equal(list[0].overridden, false);

    const created = store.create({
      repository: 'acme/widget',
      name: 'Widget',
      image: 'docker.io/library/node:24-bookworm',
      command: 'npm run build',
      output: 'dist',
    });
    assert.equal(created.id, 'widget');
    list = store.list();
    assert.equal(list.length, 2);
    assert.equal(list.find(project => project.id === 'widget').custom, true);

    const reopened = createProjectStore({
      db,
      baseProjects: { base: validateProject('base', baseConfig) },
    });
    assert.equal(reopened.list().find(project => project.id === 'widget')?.name, 'Widget');

    assert.throws(() => store.create({
      repository: 'ACME/WIDGET',
      name: 'Duplicate',
      image: 'image',
      command: 'build',
      output: 'dist',
    }), /already configured/);

    store.update('base', { ...baseConfig, name: 'Changed Base' });
    list = store.list();
    assert.equal(list.find(project => project.id === 'base').name, 'Changed Base');
    assert.equal(list.find(project => project.id === 'base').overridden, true);

    store.reset('base');
    list = store.list();
    assert.equal(list.find(project => project.id === 'base').name, 'Base Project');
    assert.equal(list.find(project => project.id === 'base').overridden, false);

    assert.throws(() => store.remove('base'), /cannot be deleted/);
    store.remove('widget');
    assert.equal(store.list().length, 1);
  } finally {
    db.close();
  }
});
