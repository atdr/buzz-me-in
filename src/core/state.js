'use strict';

const config = require('./config');
const { createLogger } = require('./log');
const { createCallTimeouts } = require('./call-timeouts');
const logger = createLogger({ component: 'state' });

/** @import { WebSocket as WebSocketConnection } from 'ws' */
/** @import { CallSession, CallStatus, StartCallResult, ClearCallResult, ClearedCallSession, CallTimeoutReason } from './types.js' */
/** @import { CallTimeoutsOptions } from './call-timeouts.js' */

/**
 * @typedef {(session: CallSession, reason: CallTimeoutReason, timeoutMs: number) => void | Promise<void>} CallTimeoutHandler
 */

class CallSessionManager {
  /**
   * @param {number} staleSec
   * @param {{ unansweredTimeoutSec: number, maxCallDurationSec: number }} timeouts
   *   Seconds; 0 disables that timer.
   */
  constructor(staleSec, { unansweredTimeoutSec, maxCallDurationSec }) {
    /** @type {Map<string, CallSession>} */
    this._sessions = new Map();
    /** @type {string | null} */
    this._activeCallSid = null;
    this._staleMs = staleSec * 1000;
    /** @type {((session: ClearedCallSession) => void) | null} */
    this._onSessionStale = null;
    /** @type {CallTimeoutHandler | null} */
    this._onCallTimeout = null;
    // The unanswered and max duration timers live with the call session, and
    // every path that clears the active call disarms them, so neither can
    // outlive its call or fire into the next one.
    this.configureCallTimeouts({
      unansweredMs: unansweredTimeoutSec * 1000,
      maxDurationMs: maxCallDurationSec * 1000,
    });

    const tickMs = Math.max(5000, Math.min(30000, Math.floor(this._staleMs / 3)));
    this._reaper = setInterval(() => this._reapStaleSession(), tickMs);
    if (typeof this._reaper.unref === 'function') this._reaper.unref();
  }

  /**
   * @param {((session: ClearedCallSession) => void) | null | undefined} handler
   */
  setOnSessionStale(handler) {
    this._onSessionStale = typeof handler === 'function' ? handler : null;
  }

  /**
   * Called when a call reaches the unanswered timeout or its maximum duration.
   * The session stays active: the handler ends the call, and the ordinary
   * teardown (Twilio `stop`, WebSocket close) clears it.
   *
   * @param {CallTimeoutHandler | null | undefined} handler
   */
  setOnCallTimeout(handler) {
    this._onCallTimeout = typeof handler === 'function' ? handler : null;
  }

  /**
   * Replace the call timers. The constructor uses it with the configured
   * durations; tests use it to inject short durations or fake timer functions.
   * Disarms whatever the previous timers held.
   *
   * @param {Omit<CallTimeoutsOptions, 'onTimeout'>} options
   */
  configureCallTimeouts(options) {
    if (this._callTimeouts) this._callTimeouts.disarm();
    this._callTimeouts = createCallTimeouts({
      ...options,
      onTimeout: (callSid, reason, timeoutMs) =>
        this._handleCallTimeout(callSid, reason, timeoutMs),
    });
  }

  /**
   * @param {{ callSid: string, streamSid: string, wsConnection: WebSocketConnection }} input
   * @returns {StartCallResult}
   */
  startCall({ callSid, streamSid, wsConnection }) {
    if (!callSid || !streamSid || !wsConnection) {
      return { ok: false, reason: 'invalid session payload' };
    }
    const active = this.getActiveCall();
    if (active && active.callSid !== callSid) {
      return { ok: false, reason: 'another call is already active' };
    }

    const now = Date.now();
    // A second start for the same call replaces the session but is still the
    // same call: it keeps its start time and answered state, and arm() below
    // keeps the original deadlines, so it cannot extend the call.
    const previous = active && active.callSid === callSid ? active : null;
    /** @type {CallSession} */
    const session = {
      callSid,
      streamSid,
      wsConnection,
      createdAtMs: previous ? previous.createdAtMs : now,
      lastEventAtMs: now,
      lastEvent: 'start',
      answeredAtMs: previous ? previous.answeredAtMs : null,
      answeredBy: previous ? previous.answeredBy : null,
    };

    this._sessions.set(callSid, session);
    this._activeCallSid = callSid;
    this._callTimeouts.arm(callSid);
    return { ok: true, session };
  }

  /**
   * Record that the resident responded to the call, which clears its
   * unanswered timeout. The max duration timer keeps running. Only the first
   * call for a session has any effect.
   *
   * @param {string | null | undefined} callSid
   * @param {string} answeredBy What counted as the answer, e.g. 'homekit-live-view'.
   * @returns {boolean} Whether this call marked the session answered.
   */
  markAnswered(callSid, answeredBy) {
    const session = callSid ? this._sessions.get(callSid) : null;
    if (!session || session.answeredAtMs !== null) return false;
    session.answeredAtMs = Date.now();
    session.answeredBy = answeredBy;
    this._callTimeouts.markAnswered(session.callSid);
    logger.info('Call answered; unanswered timeout cleared', {
      event: 'call-answered',
      reason: answeredBy,
      callSid: session.callSid,
      durationMs: session.answeredAtMs - session.createdAtMs,
    });
    return true;
  }

  /**
   * @returns {CallSession | null}
   */
  getActiveCall() {
    if (!this._activeCallSid) return null;
    return this._sessions.get(this._activeCallSid) || null;
  }

  /**
   * @returns {CallStatus}
   */
  getStatus() {
    const active = this.getActiveCall();
    if (!active) return { active: false };
    return { active: true, callSid: active.callSid };
  }

  /**
   * @param {string | null | undefined} callSid
   * @param {string | null | undefined} eventName
   * @returns {boolean}
   */
  markActivity(callSid, eventName) {
    const session = callSid ? this._sessions.get(callSid) : this.getActiveCall();
    if (!session) return false;
    session.lastEventAtMs = Date.now();
    if (eventName) session.lastEvent = eventName;
    return true;
  }

  /**
   * @param {string | null | undefined} reason
   * @returns {ClearCallResult}
   */
  clearActiveCall(reason) {
    const active = this.getActiveCall();
    if (!active) return { cleared: false, session: null };
    this._sessions.delete(active.callSid);
    this._activeCallSid = null;
    this._callTimeouts.disarm();
    return { cleared: true, session: { ...active, clearedReason: reason || 'cleared' } };
  }

  /**
   * @param {WebSocketConnection} wsConnection
   * @param {string | null | undefined} reason
   * @returns {ClearCallResult}
   */
  clearIfConnection(wsConnection, reason) {
    const active = this.getActiveCall();
    if (!active || active.wsConnection !== wsConnection) {
      return { cleared: false, session: null };
    }
    return this.clearActiveCall(reason || 'connection-closed');
  }

  stop() {
    if (this._reaper) {
      clearInterval(this._reaper);
      this._reaper = null;
    }
    this._callTimeouts.disarm();
    this._sessions.clear();
    this._activeCallSid = null;
  }

  _reapStaleSession() {
    const active = this.getActiveCall();
    if (!active) return;
    if (Date.now() - active.lastEventAtMs <= this._staleMs) return;

    const { cleared, session } = this.clearActiveCall('stale-timeout');
    if (!cleared || !this._onSessionStale) return;

    try {
      this._onSessionStale(session);
    } catch (err) {
      logger.error('stale session handler failed', {
        event: 'stale-handler-failed',
        reason: 'handler-throw',
        callSid: session.callSid,
        error: err,
      });
    }
  }

  /**
   * @param {string} callSid
   * @param {CallTimeoutReason} reason
   * @param {number} timeoutMs
   */
  _handleCallTimeout(callSid, reason, timeoutMs) {
    const active = this.getActiveCall();
    if (!active || active.callSid !== callSid || !this._onCallTimeout) return;
    const report = (/** @type {unknown} */ err) =>
      logger.error('call timeout handler failed', {
        event: 'call-timeout-handler-failed',
        reason: 'handler-throw',
        callSid,
        error: err,
      });
    try {
      const pending = this._onCallTimeout(active, reason, timeoutMs);
      if (pending && typeof pending.catch === 'function') pending.catch(report);
    } catch (err) {
      report(err);
    }
  }
}

module.exports = new CallSessionManager(config.callSessionStaleSec, {
  unansweredTimeoutSec: config.unansweredTimeoutSec,
  maxCallDurationSec: config.maxCallDurationSec,
});
