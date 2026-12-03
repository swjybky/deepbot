/** Bounded LRU cache enforcing both maximum item count and total byte budget. */
export class BoundedByteLru<V> {
  private readonly map = new Map<string, { value: V; bytes: number }>();
  private totalBytes = 0;
  private readonly maxItems: number;
  private readonly maxBytes: number;

  constructor(maxItems: number, maxBytes: number) {
    this.maxItems = maxItems;
    this.maxBytes = maxBytes;
  }

  get(key: string): V | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  peek(key: string): V | undefined {
    return this.map.get(key)?.value;
  }

  set(key: string, value: V, bytes: number): void {
    this.delete(key);
    this.map.set(key, { value, bytes });
    this.totalBytes += bytes;
    while (this.map.size > this.maxItems || this.totalBytes > this.maxBytes) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
  }

  delete(key: string): boolean {
    const existing = this.map.get(key);
    if (!existing) return false;
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    return this.map.delete(key);
  }

  deleteWhere(predicate: (key: string, value: V) => boolean): void {
    for (const [key, entry] of [...this.map.entries()]) {
      if (predicate(key, entry.value)) this.delete(key);
    }
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.map.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }
}

/** Removes and returns the item with the highest `priority` from an unsorted priority queue array. */
export function popHighestPriority<T extends { priority: number }>(queue: T[]): T | undefined {
  if (queue.length === 0) return undefined;
  let bestIdx = 0;
  let bestPriority = queue[0]!.priority;
  for (let i = 1; i < queue.length; i++) {
    const candidate = queue[i]!;
    if (candidate.priority > bestPriority) {
      bestPriority = candidate.priority;
      bestIdx = i;
    }
  }
  return queue.splice(bestIdx, 1)[0];
}
