import { describe, expect, test } from 'bun:test';
import { SieveCache } from '@/lib/sieveCache';

describe('SieveCache (NSDI 2024)', () => {
  test('handles basic get/set/has/delete/clear and edge capacities', () => {
    const zero = new SieveCache<string, number>(0);
    zero.set('a', 1);
    expect(zero.size).toBe(0);
    expect(zero.get('a')).toBeUndefined();

    const one = new SieveCache<string, number>(1);
    one.set('a', 1);
    expect(one.get('a')).toBe(1);
    one.set('b', 2);
    expect(one.size).toBe(1);
    expect(one.has('a')).toBe(false);
    expect(one.get('b')).toBe(2);

    const cache = new SieveCache<string, number>(3);
    cache.set('k1', 10);
    cache.set('k2', 20);
    expect(cache.size).toBe(2);
    expect(cache.get('k1')).toBe(10);
    expect(cache.delete('k1')).toBe(true);
    expect(cache.delete('k1')).toBe(false);
    expect(cache.size).toBe(1);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.has('k2')).toBe(false);
  });

  test('protects hot entries during sequential one-hit-wonder scans', () => {
    const cache = new SieveCache<string, string>(6);
    // Seed hot pages (e.g. TOC / formula sheet) and mark them visited
    cache.set('doc:1', 'toc');
    cache.set('doc:2', 'formulas');
    cache.set('doc:3', 'cold-init');
    cache.set('doc:4', 'cold-init');
    cache.set('doc:5', 'cold-init');
    cache.set('doc:6', 'cold-init');
    expect(cache.get('doc:1')).toBe('toc');
    expect(cache.get('doc:2')).toBe('formulas');

    // Stream 12 sequential cold pages (one-hit wonders, never revisited)
    for (let p = 100; p < 112; p++) {
      cache.set(`doc:${p}`, `scan-${p}`);
    }

    // Hot entries must survive the sequential scan in SIEVE
    expect(cache.has('doc:1')).toBe(true);
    expect(cache.has('doc:2')).toBe(true);
    expect(cache.size).toBe(6);
  });

  test('safely updates existing keys and invokes onEvict only on eviction', () => {
    const evicted: [string, number][] = [];
    const cache = new SieveCache<string, number>(3, {
      onEvict: (k, v) => evicted.push([k, v]),
    });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    // Updating 'a' must preserve size and set visited=true
    cache.set('a', 100);
    expect(cache.size).toBe(3);
    expect(cache.get('a')).toBe(100);

    // Evicts unvisited 'b' first (oldest unvisited)
    cache.set('d', 4);
    expect(evicted).toEqual([['b', 2]]);
    expect(cache.has('a')).toBe(true);
    expect(cache.has('c')).toBe(true);
    expect(cache.has('d')).toBe(true);

    // Explicit delete and clear must NOT invoke onEvict
    cache.delete('c');
    cache.clear();
    expect(evicted).toEqual([['b', 2]]);
  });

  test('keeps hand cursor valid when deleting arbitrary or matching entries', () => {
    const cache = new SieveCache<string, number>(4);
    cache.set('docA:1', 1);
    cache.set('docA:2', 2);
    cache.set('docB:1', 3);
    cache.set('docA:3', 4);
    cache.get('docA:1');
    cache.get('docB:1');

    // Trigger eviction so hand points inside the list
    cache.set('docA:4', 5);
    expect(cache.size).toBe(4);

    // Delete all docA entries (including potentially the node under hand)
    const removed = cache.deleteWhere((k) => k.startsWith('docA:'));
    expect(removed).toBe(3);
    expect(cache.size).toBe(1);
    expect(cache.get('docB:1')).toBe(3);

    // Continuing to insert and evict must stay completely consistent
    for (let i = 0; i < 10; i++) {
      cache.set(`docC:${i}`, i);
    }
    expect(cache.size).toBe(4);
    expect(cache.has('docB:1')).toBe(true);
  });

  test('outperforms plain FIFO on mixed hot-revisit + sequential scan trace', () => {
    const cap = 16;
    const trace: number[] = [];
    // Hot working set (1..4) revisited periodically alongside a sequential scan (100..260)
    let hotIdx = 0;
    for (let i = 100; i < 260; i++) {
      trace.push(i);
      if (i % 3 === 0) {
        trace.push((hotIdx % 4) + 1);
        hotIdx++;
      }
    }

    // SIEVE simulation
    const sieve = new SieveCache<number, number>(cap);
    let sieveHits = 0;
    for (const key of trace) {
      if (sieve.get(key) !== undefined) {
        sieveHits++;
      } else {
        sieve.set(key, key);
      }
    }

    // Plain FIFO simulation (what pdfEngine/pdfNativeEngine previously did)
    const fifo = new Map<number, number>();
    let fifoHits = 0;
    for (const key of trace) {
      if (fifo.has(key)) {
        fifoHits++;
      } else {
        if (fifo.size >= cap) {
          const oldest = fifo.keys().next();
          if (!oldest.done) fifo.delete(oldest.value);
        }
        fifo.set(key, key);
      }
    }

    expect(sieveHits).toBeGreaterThan(fifoHits);
  });
});
