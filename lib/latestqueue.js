'use strict';

/**
 * Queue that handles one item at a time and keeps only the newest waiting item per key. A flood on
 * one key can never pile up work: it just replaces the waiting item. Pure, testable.
 */
class LatestQueue {
  /**
   * @param {(key: string, item: any) => Promise<void>} handler  called one at a time
   * @param {(key: string, item: any, err: Error) => void} onError  a failing item never stops the queue
   * @param {object} [slow]  optional: { ms, onSlow(key, item, ms), setTimeout, clearTimeout }: report an
   *   item whose handler takes longer than `ms` (once per item; the queue keeps waiting for it)
   */
  constructor(handler, onError, slow = null) {
    this.handler = handler;
    this.onError = onError;
    this.slow = slow;
    this.pending = new Map();
    this.working = null;
  }

  get size() {
    return this.pending.size;
  }

  /** Adds or replaces the waiting item for `key` (`merge(old, new)` may combine them). */
  put(key, item, merge) {
    const waiting = this.pending.get(key);
    this.pending.delete(key); // re-insert at the end: the order follows the newest item
    this.pending.set(key, waiting !== undefined && merge ? merge(waiting, item) : item);
  }

  /** Starts handling (if not running) and resolves when the queue is empty. */
  run() {
    if (this.working) return this.working;
    if (this.pending.size === 0) return Promise.resolve();
    // Never set `working` from inside the worker: an async function runs synchronously up to its
    // first await, so the reset would happen before the assignment and the queue would stall.
    this.working = this.drain().finally(() => {
      this.working = null;
      if (this.pending.size > 0) this.run();
    });
    return this.working;
  }

  async drain() {
    while (this.pending.size > 0) {
      const [key, item] = this.pending.entries().next().value;
      this.pending.delete(key);
      const { slow } = this;
      const timer = slow ? (slow.setTimeout || setTimeout)(() => slow.onSlow(key, item, slow.ms), slow.ms) : null;
      try {
        await this.handler(key, item);
      } catch (err) {
        this.onError(key, item, err);
      } finally {
        if (timer) (slow.clearTimeout || clearTimeout)(timer);
      }
    }
  }
}

module.exports = { LatestQueue };
