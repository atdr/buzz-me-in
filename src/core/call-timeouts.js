'use strict';

/**
 * Upper bounds on how long a call may last.
 *
 * The stale reaper in state.js cannot end a call that nobody answers: every
 * inbound Twilio media frame counts as activity, and Twilio sends one every
 * 20 ms for as long as the call is up. So an unanswered call, or a dialler that
 * found the number and stays on the line, held the single call slot and was
 * billed until the far end gave up.
 *
 * Two timers per call, both armed when the call starts:
 *
 * - unanswered: cleared once the resident responds (a HomeKit live view opens
 *   or the lock tile is tapped). If it fires first, nobody came.
 * - max duration: a hard cap on the whole call, answered or not.
 *
 * A duration of 0 disables that timer. Each call fires at most one timeout;
 * firing clears the other timer, so a hangup that takes a moment cannot be
 * followed by a second one.
 *
 * Timer functions are injected so tests can drive time without waiting.
 * state.js owns the instance and disarms it on every path that clears the
 * active call, which is what keeps a timer from outliving its call.
 */

/** @import { CallTimeoutReason, ClearedCallSession, CallSession } from './types' */

/**
 * @typedef {object} CallTimeoutsOptions
 * @property {number} unansweredMs 0 disables the unanswered timer.
 * @property {number} maxDurationMs 0 disables the max duration timer.
 * @property {(callSid: string, reason: CallTimeoutReason, timeoutMs: number) => void} onTimeout
 * @property {(fn: () => void, ms: number) => any} [setTimer]
 * @property {(handle: any) => void} [clearTimer]
 */

/**
 * @typedef {object} CallTimeouts
 * @property {(callSid: string) => boolean} arm Start both timers for a call.
 *   Re-arming the call already armed keeps its original deadlines, so a second
 *   `start` for the same call cannot extend it.
 * @property {(callSid: string) => boolean} markAnswered Clear the unanswered
 *   timer. Returns true only the first time for a call.
 * @property {() => void} disarm Clear both timers and forget the call.
 * @property {() => { callSid: string | null, unansweredPending: boolean, maxDurationPending: boolean }} snapshot
 */

/**
 * @param {CallTimeoutsOptions} options
 * @returns {CallTimeouts}
 */
function createCallTimeouts({
  unansweredMs,
  maxDurationMs,
  onTimeout,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  /** @type {string | null} */
  let callSid = null;
  let answered = false;
  /** @type {any} */
  let unansweredTimer = null;
  /** @type {any} */
  let maxDurationTimer = null;

  function clearTimers() {
    if (unansweredTimer !== null) clearTimer(unansweredTimer);
    if (maxDurationTimer !== null) clearTimer(maxDurationTimer);
    unansweredTimer = null;
    maxDurationTimer = null;
  }

  function disarm() {
    clearTimers();
    callSid = null;
    answered = false;
  }

  /**
   * @param {number} ms
   * @param {CallTimeoutReason} reason
   * @param {string} armedCallSid
   */
  function schedule(ms, reason, armedCallSid) {
    if (!(ms > 0)) return null;
    const handle = setTimer(() => {
      // A timer the call outlived must never end a different call.
      if (callSid !== armedCallSid) return;
      clearTimers();
      onTimeout(armedCallSid, reason, ms);
    }, ms);
    // Never keep the process (or a test run) alive just to end a call.
    if (handle && typeof handle.unref === 'function') handle.unref();
    return handle;
  }

  return {
    arm(nextCallSid) {
      if (!nextCallSid) return false;
      if (callSid === nextCallSid) return false;
      disarm();
      callSid = nextCallSid;
      unansweredTimer = schedule(unansweredMs, 'unanswered-timeout', nextCallSid);
      maxDurationTimer = schedule(maxDurationMs, 'max-call-duration', nextCallSid);
      return true;
    },

    markAnswered(answeredCallSid) {
      if (!callSid || answeredCallSid !== callSid || answered) return false;
      answered = true;
      if (unansweredTimer !== null) clearTimer(unansweredTimer);
      unansweredTimer = null;
      return true;
    },

    disarm,

    snapshot() {
      return {
        callSid,
        unansweredPending: unansweredTimer !== null,
        maxDurationPending: maxDurationTimer !== null,
      };
    },
  };
}

/**
 * @typedef {object} TimedOutCallHandlerDeps
 * @property {ReturnType<typeof import('./log').createLogger>} logger
 * @property {(callSid: string) => Promise<{ alreadyEnded?: boolean } | unknown>} hangUpCall
 */

/**
 * Build the handler state.js calls when a call times out.
 *
 * The call is ended through Twilio's REST API (hangUpCall, the same path a
 * closed live view uses), because that ends the call at Twilio whatever state
 * the media WebSocket is in. Twilio then sends `stop` and closes the socket,
 * and the ordinary teardown in media-stream.js clears the slot and closes any
 * live view.
 *
 * If the REST call fails, or Twilio says the call is already over, the media
 * WebSocket is closed as well. With `<Connect><Stream>` and no verb after it,
 * a closed stream also ends the call at Twilio, and closing it runs the same
 * local teardown, so the slot is freed even when the API cannot be reached.
 *
 * @param {TimedOutCallHandlerDeps} deps
 * @returns {(session: CallSession | ClearedCallSession, reason: CallTimeoutReason, timeoutMs: number) => Promise<void>}
 */
function createTimedOutCallHandler({ logger, hangUpCall }) {
  /**
   * @param {CallSession | ClearedCallSession} session
   * @param {CallTimeoutReason} reason
   */
  function closeStream(session, reason) {
    const ws = session.wsConnection;
    if (!ws || typeof ws.close !== 'function') return;
    try {
      ws.close();
    } catch (error) {
      logger.error('Failed to close media websocket for timed out call', {
        event: 'call-timeout-close-failed',
        reason,
        callSid: session.callSid,
        error,
      });
    }
  }

  return async function handleTimedOutCall(session, reason, timeoutMs) {
    logger.warn(
      reason === 'unanswered-timeout'
        ? 'Call not answered in time; hanging up'
        : 'Call reached its maximum duration; hanging up',
      {
        event: 'call-timeout',
        reason,
        callSid: session.callSid,
        timeoutMs,
        answered: session.answeredAtMs !== null,
      }
    );
    try {
      const result = /** @type {{ alreadyEnded?: boolean } | undefined} */ (
        await hangUpCall(session.callSid)
      );
      if (result && result.alreadyEnded) {
        logger.info('Timed out call had already ended at Twilio', {
          event: 'call-timeout-already-ended',
          reason,
          callSid: session.callSid,
        });
        closeStream(session, reason);
      }
    } catch (error) {
      logger.error('Failed to hang up timed out call; closing media stream', {
        event: 'call-timeout-hangup-failed',
        reason,
        callSid: session.callSid,
        error,
      });
      closeStream(session, reason);
    }
  };
}

module.exports = { createCallTimeouts, createTimedOutCallHandler };
