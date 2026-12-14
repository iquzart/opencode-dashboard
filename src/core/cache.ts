import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Entry } from './history.ts';
import type { ObservedPermission } from './live.ts';

export type Cache = { savedAt: number; entries: Entry[]; sequences: [string, number][]; permissions?: ObservedPermission[]; permissionsSince?: number };

export async function loadCache(directory: string): Promise<Cache | undefined> {
  try {
    const cache = JSON.parse(await readFile(join(directory, 'history.json'), 'utf8'));
    if (cache?.version === 2 && typeof cache.savedAt === 'number' && Array.isArray(cache.entries) && Array.isArray(cache.sequences)) return cache;
  } catch { return; }
}

export async function saveCache(directory: string, cache: Cache) {
  const file = join(directory, `.history-${randomUUID()}`);
  try {
    await writeFile(file, JSON.stringify({ version: 2, ...cache }), { mode: 0o600, flag: 'wx' });
    await rename(file, join(directory, 'history.json'));
  } finally { await unlink(file).catch(() => undefined); }
}
