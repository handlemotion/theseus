import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StateStore } from '../store.ts';

/** Keeps controller state as small JSON files in one directory. Writes are atomic (write, then rename). */
export class FileStore implements StateStore {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }
  private file(key: string): string {
    return join(this.dir, encodeURIComponent(key) + '.json');
  }
  async get(key: string): Promise<string | null> {
    try {
      return readFileSync(this.file(key), 'utf8');
    } catch {
      return null;
    }
  }
  async put(key: string, value: string): Promise<void> {
    const target = this.file(key);
    const tmp = target + '.' + process.pid + '.tmp';
    writeFileSync(tmp, value, { mode: 0o600 });
    renameSync(tmp, target);
  }
  async delete(key: string): Promise<void> {
    rmSync(this.file(key), { force: true });
  }
}

export function writeJsonAtomic(path: string, value: unknown, mode = 0o644): void {
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(value, null, 1) + '\n', { mode });
  renameSync(tmp, path);
}

export function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}
