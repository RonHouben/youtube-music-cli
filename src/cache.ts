/** Small JSON files under the same directory as the other ytm caches. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cacheDir } from './platform.js';

export { cacheDir };

export function cachePath(name: string): string {
  return join(cacheDir(), name);
}

/** Parse a cache file, returning `fallback` for anything unreadable. */
export function readJson<T>(name: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(cachePath(name), 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Write through a temp file and rename, so a crash cannot truncate the cache. */
export function writeJson(name: string, value: unknown): void {
  try {
    const path = cachePath(name);
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, path);
  } catch {
    /* a cache we cannot write is not fatal */
  }
}
