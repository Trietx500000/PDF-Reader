export interface SieveCacheOptions<K, V> {
  onEvict?: (key: K, value: V) => void;
}

interface SieveNode<K, V> {
  key: K;
  value: V;
  visited: boolean;
  prev: SieveNode<K, V> | null;
  next: SieveNode<K, V> | null;
}

/**
 * Exact NSDI 2024 SIEVE cache eviction policy (Zhang et al.).
 *
 * Uses a single FIFO doubly-linked list (`head` = newest, `tail` = oldest),
 * a sweeping `hand` cursor, and a 1-bit `visited` flag per node:
 * - Hits only set `visited = true` (zero linked-list restructuring).
 * - Misses insert at `head` with `visited = false` so one-hit-wonder
 *   sequential scans are quickly demoted while hot pages remain resident.
 */
export class SieveCache<K, V> {
  private map = new Map<K, SieveNode<K, V>>();
  private head: SieveNode<K, V> | null = null;
  private tail: SieveNode<K, V> | null = null;
  private hand: SieveNode<K, V> | null = null;
  private readonly capacity: number;
  private readonly onEvict?: (key: K, value: V) => void;

  constructor(capacity: number, opts?: SieveCacheOptions<K, V> | ((key: K, value: V) => void)) {
    this.capacity = Math.max(0, Math.floor(capacity));
    this.onEvict = typeof opts === 'function' ? opts : opts?.onEvict;
  }

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  /** O(1) lookup: sets visited bit only; never mutates queue order. */
  get(key: K): V | undefined {
    const node = this.map.get(key);
    if (!node) return undefined;
    node.visited = true;
    return node.value;
  }

  /** Inserts at head with visited=false; evicts unvisited node via hand sweep when full. */
  set(key: K, value: V): void {
    if (this.capacity === 0) return;

    const existing = this.map.get(key);
    if (existing) {
      existing.value = value;
      existing.visited = true;
      return;
    }

    if (this.map.size >= this.capacity) {
      this.evictOne();
    }

    const node: SieveNode<K, V> = {
      key,
      value,
      visited: false,
      prev: null,
      next: this.head,
    };
    if (this.head) {
      this.head.prev = node;
    } else {
      this.tail = node;
    }
    this.head = node;
    this.map.set(key, node);
  }

  delete(key: K): boolean {
    const node = this.map.get(key);
    if (!node) return false;
    this.unlink(node);
    this.map.delete(key);
    return true;
  }

  /** Safely deletes all entries matching predicate (e.g. per-document prefix eviction). */
  deleteWhere(predicate: (key: K, value: V) => boolean): number {
    let removed = 0;
    for (const node of Array.from(this.map.values())) {
      if (!predicate(node.key, node.value)) continue;
      this.unlink(node);
      this.map.delete(node.key);
      removed++;
    }
    return removed;
  }

  clear(): void {
    this.map.clear();
    this.head = null;
    this.tail = null;
    this.hand = null;
  }

  private evictOne(): void {
    let cursor = this.hand ?? this.tail;
    while (cursor && cursor.visited) {
      cursor.visited = false;
      cursor = cursor.prev ?? this.tail;
    }
    if (!cursor) return;

    // Advance hand before unlink so the next sweep continues from the predecessor.
    this.hand = cursor.prev;
    this.unlink(cursor);
    this.map.delete(cursor.key);
    this.onEvict?.(cursor.key, cursor.value);
  }

  private unlink(node: SieveNode<K, V>): void {
    if (this.hand === node) {
      this.hand = node.prev;
    }
    if (node.prev) {
      node.prev.next = node.next;
    } else {
      this.head = node.next;
    }
    if (node.next) {
      node.next.prev = node.prev;
    } else {
      this.tail = node.prev;
    }
    node.prev = null;
    node.next = null;
  }
}
