'use strict';

/**
 * Safety net per station: at most `limit` messages per window (default 50 per minute) are passed
 * on. Once a station goes over, the rest of that window is held back; when the window ends, only the
 * newest message per topic is passed on. So a flapping sensor (meetstation-1 once sent ~1000 laden
 * ON/OFF messages per second) costs at most `limit` + one per topic per minute. Pure, testable.
 */

const LIMIT = 50;
const WINDOW_MS = 60 * 1000;

function createLimiter({ limit = LIMIT, windowMs = WINDOW_MS } = {}) {
  let start = null;
  let count = 0;
  return {
    /**
     * Counts one message. Returns { allowed, firstBlocked, windowEndsAt }: `firstBlocked` is true
     * for the first message over the limit in this window (log one warning, schedule the flush).
     */
    hit(now) {
      if (start === null || now - start >= windowMs) {
        start = now;
        count = 0;
      }
      count += 1;
      return { allowed: count <= limit, firstBlocked: count === limit + 1, windowEndsAt: start + windowMs };
    },
  };
}

module.exports = { LIMIT, WINDOW_MS, createLimiter };
