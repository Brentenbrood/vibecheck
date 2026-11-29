import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const data = fileURLToPath(new URL('./.demo-data/', import.meta.url));
await mkdir(data, { recursive: true });
Object.assign(process.env, {
  VIBECHECK_HOSTS: 'vibecheck.localhost,playtests.localhost',
  VIBECHECK_PREVIEW_DOMAIN: 'builds.localhost',
  VIBECHECK_PUBLIC_PORT: '4170',
  VIBECHECK_DATA_DIR: data,
  VIBECHECK_GITHUB_TOKEN_FILE: '',
});
process.argv.push('--local-demo');
await import('./server.mjs');
