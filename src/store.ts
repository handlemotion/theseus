/**
 * Where the controller keeps its state: one small JSON document per sandbox. A resize in progress
 * is written here before each step, so a controller that dies with a sandbox stopped picks the
 * resize up again when it restarts.
 */
export interface StateStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemoryStore implements StateStore {
  private readonly map = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

/** The part of a Cloudflare KV namespace that the store needs. */
export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Use a Cloudflare KV namespace (or anything with the same three methods) as the store. */
export function kvStore(kv: KvLike, prefix = 'theseus:'): StateStore {
  return {
    get: (key) => kv.get(prefix + key),
    put: (key, value) => kv.put(prefix + key, value),
    delete: (key) => kv.delete(prefix + key),
  };
}
