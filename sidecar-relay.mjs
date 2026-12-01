import { chmodSync, unlinkSync } from 'node:fs';
import { createServer, connect } from 'node:net';

const [socketPath, portValue, host = '127.0.0.1'] = process.argv.slice(2);
const port = Number(portValue);

if (!socketPath || !Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Usage: sidecar-relay.mjs <unix-socket> <port> [host]');
  process.exit(2);
}

try {
  unlinkSync(socketPath);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

const server = createServer({ allowHalfOpen: false }, client => {
  const upstream = connect({ port, host, allowHalfOpen: false });

  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
  upstream.on('close', () => client.destroy());

  client.pipe(upstream).pipe(client);
});

server.on('error', error => {
  console.error('sidecar relay failed: ' + error.message);
  process.exit(1);
});

server.listen(socketPath, () => {
  chmodSync(socketPath, 0o666);
  console.log('sidecar relay listening on ' + socketPath + ' -> ' + host + ':' + port);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  });
}
