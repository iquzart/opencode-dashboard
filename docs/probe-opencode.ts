import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { captureActivity } from './probe-activity.ts';

async function readObject(path: string, label: string): Promise<Record<string, unknown>> {
  try {
    const value: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    throw new Error(`Could not read ${label}.`);
  }
  throw new Error(`${label} is not a JSON object.`);
}

async function main() {
  const [mode, duration, ...extra] = process.argv.slice(2);
  const seconds = duration === undefined ? 120 : Number(duration);
  if ((mode !== undefined && mode !== '--capture') || extra.length || !Number.isInteger(seconds) || seconds < 1 || seconds > 900) {
    throw new Error('Usage: node --experimental-strip-types docs/probe-opencode.ts [--capture [seconds, 1–900]]');
  }
  const stateRoot = process.env.XDG_STATE_HOME;
  const stateDirectory = stateRoot && isAbsolute(stateRoot) ? stateRoot : join(homedir(), '.local', 'state');
  const state = await readObject(join(stateDirectory, 'opencode', 'service.json'), 'OpenCode service state');
  const config = await readObject(join(homedir(), '.config', 'opencode', 'service.json'), 'OpenCode service config');
  if (typeof state.url !== 'string' || !/^http:\/\/127\.0\.0\.1:[0-9]+\/?$/.test(state.url)) {
    throw new Error('OpenCode service state does not contain an IPv4 loopback HTTP URL.');
  }
  if (typeof config.password !== 'string' || !config.password) {
    throw new Error('OpenCode service config does not contain a password.');
  }

  const authorization = `Basic ${Buffer.from(`opencode:${config.password}`).toString('base64')}`;
  const origin = new URL(state.url).origin;
  const get = async (path: string, accept = 'application/json', signal = AbortSignal.timeout(5000)) => {
    const url = new URL(path, origin);
    if (url.origin !== origin) throw new Error('Refusing a non-local OpenCode request.');
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Accept: accept, Authorization: authorization },
        redirect: 'manual',
        signal,
      });
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
      const detail = typeof code === 'string' && /^[A-Z_]+$/.test(code) ? ` (${code})` : '';
      throw new Error(`Could not connect to the local OpenCode service${detail}.`);
    }
    if (!response.ok) throw new Error(`OpenCode request returned HTTP ${response.status}.`);
    return response;
  };

  if (mode === '--capture') {
    const capture = await captureActivity(get, seconds);
    const directory = await mkdtemp(join(tmpdir(), 'opencode-dashboard-capture-'));
    const output = join(directory, 'activity.json');
    await writeFile(output, `${JSON.stringify(capture, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    console.log(output);
    return;
  }

  const response = await get('/openapi.json');
  const spec = await response.json().catch(() => null);
  if (!spec || typeof spec.openapi !== 'string' || !spec.paths || typeof spec.paths !== 'object') {
    throw new Error('OpenCode did not serve an OpenAPI document.');
  }
  const directory = await mkdtemp(join(tmpdir(), 'opencode-dashboard-spec-'));
  const output = join(directory, 'openapi.json');
  await writeFile(output, `${JSON.stringify(spec, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  console.log(output);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'OpenCode probe failed.');
  process.exitCode = 1;
});
