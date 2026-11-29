import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

export const projects = {
  'tower-of-steaks': {
    name: 'Tower of Steaks (demo)',
    repository: 'Brentenbrood/towerofsteaks-web',
    remote: 'https://github.com/Brentenbrood/towerofsteaks-web.git',
    image: 'unused',
    command: 'unused',
    output: 'dist',
  },
  'stack-lab': {
    name: 'Stack Lab (demo)',
    repository: 'demo/stack-lab',
    remote: 'https://github.com/demo/stack-lab.git',
    image: 'unused',
    command: 'unused',
    output: 'dist',
  },
};

const samples = {
  main: { speed: 0.075, title: 'Classic stack', failed: false },
  'agent/slower-slices': { speed: 0.045, title: 'Slower slices', failed: false },
  'agent/arcade-speed': { speed: 0.115, title: 'Arcade speed', failed: false },
  'agent/build-failure': { speed: 0, title: 'Broken build', failed: true },
};
const shaFor = (project, name) => createHash('sha1').update(project.repository + ':' + name).digest('hex');

export function branches(project) {
  return Object.keys(samples).map(name => ({ name, sha: shaFor(project, name) }));
}

export function pullRequest(_project, branch) {
  if (branch === 'main') return {};
  const descriptions = {
    'agent/slower-slices': '### Slower slices\n- Play three rounds and check whether the slower movement makes timing easier.',
    'agent/arcade-speed': '### Arcade speed\n- See how high you can stack with faster movement.\n- Check that restarting resets the score.',
    'agent/build-failure': '### Build failure state\n- Verify that a failed session shows a readable build log.',
  };
  return { description: descriptions[branch] };
}

export async function build({ session, project, data }) {
  await setTimeout(950);
  const sample = samples[session.branch];
  if (!sample || shaFor(project, session.branch) !== session.sha) throw new Error('Demo commit unavailable.');
  if (sample.failed) throw new Error('Simulated build failure: the sample build did not produce dist/index.html.');
  const directory = join(data, 'preview-' + session.id);
  await mkdir(directory, { recursive: true });
  const assets = new URL('./demo-preview/', import.meta.url);
  const html = await readFile(new URL('index.html', assets), 'utf8');
  await writeFile(join(directory, 'index.html'), html.replace('DEMO_TITLE', sample.title).replace('DEMO_SPEED', String(sample.speed)));
  for (const filename of ['game.js', 'game.css']) {
    await cp(new URL(filename, assets), join(directory, filename));
  }
}
