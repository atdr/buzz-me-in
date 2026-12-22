'use strict';

// A manual clock for code that takes injected setTimer/clearTimer functions
// (src/core/call-timeouts.js). Timers fire only when advance() passes their
// deadline, in deadline order, so long timeouts take no real time.

/**
 * A manual clock: timers fire only when advance() passes their deadline.
 */
function createFakeClock() {
  let now = 0;
  let nextId = 1;
  /** @type {Map<number, { at: number, fn: () => void, unrefed: boolean }>} */
  const timers = new Map();
  return {
    timers,
    setTimer(fn, ms) {
      const id = nextId++;
      const entry = { at: now + ms, fn, unrefed: false };
      timers.set(id, entry);
      return {
        id,
        unref() {
          entry.unrefed = true;
          return this;
        },
      };
    },
    clearTimer(handle) {
      if (handle) timers.delete(handle.id);
    },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        let due = null;
        for (const [id, entry] of timers) {
          if (entry.at <= until && (!due || entry.at < due[1].at)) due = [id, entry];
        }
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = until;
    },
  };
}

module.exports = { createFakeClock };
