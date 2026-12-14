import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Access } from './http/auth.ts';
import { routes } from './http/routes.ts';
import { Collector } from './core/collector.ts';
import { saveToken } from './http/token-file.ts';

async function main() {
  const port = Number(process.env.DASHBOARD_PORT ?? 4747);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DASHBOARD_PORT must be a valid TCP port');
  const host = `127.0.0.1:${port}`;
  const directory = join(homedir(), '.local', 'state', 'opencode-dashboard');
  const tokenFile = join(directory, 'access-token');
  const web = fileURLToPath(new URL('../dist/web/', import.meta.url));
  const collector = new Collector(directory);
  const access = new Access(host);
  const permissionReplies = process.env.DASHBOARD_PERMISSION_REPLIES === '1';
  const handle = routes(collector, access, web, tokenFile, permissionReplies ? collector : undefined);
  const server = createServer((request, response) => { void handle(request, response).catch(() => {
    if (response.headersSent) response.destroy(); else { response.writeHead(500); response.end('Dashboard request failed'); }
  }); });
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await saveToken(tokenFile, access.bootstrap);
  } catch { server.close(); throw new Error('Could not create the private dashboard access token'); }
  console.log(`Open http://${host}/login\nOne-time dashboard token file: ${tokenFile}`);
  if (permissionReplies) console.log('Manual permission replies enabled: Approve once or Reject.');
  const stop = () => { collector.stop(); server.close(); server.closeAllConnections(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  void collector.run().catch(() => { console.error('Dashboard collector stopped unexpectedly.'); stop(); process.exitCode = 1; });
}

main().catch((error: unknown) => {
  if (error instanceof Error && 'code' in error) console.error(`Could not start the local dashboard (${String(error.code)})`);
  else console.error(error instanceof Error ? error.message : 'Dashboard startup failed');
  process.exitCode = 1;
});
