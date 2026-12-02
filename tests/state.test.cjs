'use strict';

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { applyEnv, freshRequire } = require('./helpers/env.cjs');
const { createFakeClock } = require('./helpers/fake-clock.cjs');

const VALID_ENV = {
  TWILIO_ACCOUNT_SID: 'AC12345678901234567890123456789012',
  TWILIO_AUTH_TOKEN: 'test_auth_token',
  TWILIO_PHONE_NUMBER: '+15551234567',
  PORT: '8080',
  TUNNEL_HOSTNAME: 'intercom.example.com',
  STREAM_AUTH_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  STATUS_API_TOKEN: '1234567890abcdef',
  HAP_USERNAME: 'AA:BB:CC:DD:EE:11',
  HAP_PINCODE: '123-45-678',
  HAP_PORT: '47129',
};

let currentState = null;

function loadState(extraEnv) {
  const restore = applyEnv({ ...VALID_ENV, ...extraEnv });
  delete require.cache[require.resolve('../src/core/config')];
  currentState = freshRequire('../../src/core/state');
  return { state: currentState, restore };
}

describe('state session manager', () => {
  afterEach(() => {
    if (currentState) {
      currentState.stop();
      currentState = null;
    }
  });

  test('starts and reports an active call', () => {
    const { state, restore } = loadState();
    const ws = { id: 'conn1' };
    const started = state.startCall({
      callSid: 'CA111',
      streamSid: 'MZ111',
      wsConnection: ws,
    });

    assert.equal(started.ok, true);
    assert.deepEqual(state.getStatus(), { active: true, callSid: 'CA111' });
    assert.deepEqual(
      {
        callSid: state.getActiveCall().callSid,
        streamSid: state.getActiveCall().streamSid,
        wsConnection: state.getActiveCall().wsConnection,
        lastEvent: state.getActiveCall().lastEvent,
      },
      {
        callSid: 'CA111',
        streamSid: 'MZ111',
        wsConnection: ws,
        lastEvent: 'start',
      }
    );
    restore();
  });

  test('rejects concurrent distinct active calls', () => {
    const { state, restore } = loadState();
    const ws1 = {};
    const ws2 = {};
    const first = state.startCall({
      callSid: 'CA111',
      streamSid: 'MZ111',
      wsConnection: ws1,
    });
    const second = state.startCall({
      callSid: 'CA222',
      streamSid: 'MZ222',
      wsConnection: ws2,
    });

    assert.equal(first.ok, true);
    assert.deepEqual(second, {
      ok: false,
      reason: 'another call is already active',
    });
    assert.deepEqual(state.getStatus(), { active: true, callSid: 'CA111' });
    restore();
  });

  test('updates activity timestamp and event name', () => {
    const { state, restore } = loadState();
    const before = Date.now();
    state.startCall({
      callSid: 'CA111',
      streamSid: 'MZ111',
      wsConnection: {},
    });

    const updated = state.markActivity('CA111', 'twilio-media');
    const active = state.getActiveCall();

    assert.equal(updated, true);
    assert.equal(active.lastEvent, 'twilio-media');
    assert.equal(active.lastEventAtMs >= before, true);
    restore();
  });

  test('clears only when connection matches active call', () => {
    const { state, restore } = loadState();
    const ws = { id: 'conn1' };
    state.startCall({
      callSid: 'CA111',
      streamSid: 'MZ111',
      wsConnection: ws,
    });

    const mismatch = state.clearIfConnection({ id: 'conn2' }, 'ws-close');
    assert.equal(mismatch.cleared, false);
    assert.deepEqual(state.getStatus(), { active: true, callSid: 'CA111' });

    const cleared = state.clearIfConnection(ws, 'ws-close');
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.session.clearedReason, 'ws-close');
    assert.deepEqual(state.getStatus(), { active: false });
    restore();
  });

  test('stale timeout reaps session and invokes callback', () => {
    const { state, restore } = loadState({ CALL_SESSION_STALE_SEC: '1' });
    let staleSession = null;
    state.setOnSessionStale((session) => {
      staleSession = session;
    });

    state.startCall({
      callSid: 'CA111',
      streamSid: 'MZ111',
      wsConnection: {},
    });

    const now = Date.now;
    Date.now = () => now() + 2000;
    try {
      state._reapStaleSession();
    } finally {
      Date.now = now;
    }

    assert.ok(staleSession);
    assert.equal(staleSession.callSid, 'CA111');
    assert.equal(staleSession.clearedReason, 'stale-timeout');
    assert.deepEqual(state.getStatus(), { active: false });
    restore();
  });
});

describe('state call timeouts', () => {
  afterEach(() => {
    if (currentState) {
      currentState.stop();
      currentState = null;
    }
  });

  /**
   * Loads state with the default 120 s / 600 s timeouts on a fake clock, and
   * records every timeout handed to the handler.
   */
  function loadTimedState(extraEnv) {
    const { state, restore } = loadState({ LOG_LEVEL: 'error', ...extraEnv });
    restore();
    const clock = createFakeClock();
    state.configureCallTimeouts({
      unansweredMs: 120_000,
      maxDurationMs: 600_000,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    const timedOut = [];
    state.setOnCallTimeout((session, reason, timeoutMs) => {
      timedOut.push({ callSid: session.callSid, reason, timeoutMs });
    });
    return { state, clock, timedOut };
  }

  function start(state, callSid = 'CA111', wsConnection = {}) {
    return state.startCall({ callSid, streamSid: 'MZ111', wsConnection });
  }

  test('config defaults are 120 s unanswered and 600 s total', () => {
    const { state, restore } = loadState();
    restore();
    start(state);
    assert.deepEqual(state._callTimeouts.snapshot(), {
      callSid: 'CA111',
      unansweredPending: true,
      maxDurationPending: true,
    });
  });

  test('0 in both variables starts no timers', () => {
    const { state, restore } = loadState({
      UNANSWERED_TIMEOUT_SEC: '0',
      MAX_CALL_DURATION_SEC: '0',
    });
    restore();
    start(state);
    assert.deepEqual(state._callTimeouts.snapshot(), {
      callSid: 'CA111',
      unansweredPending: false,
      maxDurationPending: false,
    });
  });

  test('an unanswered call is handed to the timeout handler, still active', () => {
    const { state, clock, timedOut } = loadTimedState();
    start(state);
    clock.advance(120_000);
    assert.deepEqual(timedOut, [
      { callSid: 'CA111', reason: 'unanswered-timeout', timeoutMs: 120_000 },
    ]);
    // The handler ends the call; the ordinary teardown clears the slot.
    assert.deepEqual(state.getStatus(), { active: true, callSid: 'CA111' });
  });

  test('answering records who answered and leaves only the maximum duration', () => {
    const { state, clock, timedOut } = loadTimedState();
    start(state);
    assert.equal(state.markAnswered('CA111', 'homekit-live-view'), true);
    assert.equal(state.markAnswered('CA111', 'unlock-requested'), false);
    assert.equal(state.getActiveCall().answeredBy, 'homekit-live-view');
    assert.equal(typeof state.getActiveCall().answeredAtMs, 'number');

    clock.advance(599_999);
    assert.deepEqual(timedOut, []);
    clock.advance(1);
    assert.deepEqual(timedOut, [
      { callSid: 'CA111', reason: 'max-call-duration', timeoutMs: 600_000 },
    ]);
  });

  test('markAnswered for an unknown call does nothing', () => {
    const { state } = loadTimedState();
    assert.equal(state.markAnswered('CA999', 'homekit-live-view'), false);
    assert.equal(state.markAnswered(null, 'homekit-live-view'), false);
  });

  for (const [name, clear] of [
    ['clearActiveCall', (state) => state.clearActiveCall('server-shutdown')],
    ['clearIfConnection', (state, ws) => state.clearIfConnection(ws, 'ws-close')],
    ['stop', (state) => state.stop()],
  ]) {
    test(`${name} disarms both timers`, () => {
      const { state, clock, timedOut } = loadTimedState();
      const ws = {};
      start(state, 'CA111', ws);
      clear(state, ws);
      assert.equal(clock.timers.size, 0);
      clock.advance(1_000_000);
      assert.deepEqual(timedOut, []);
    });
  }

  test('the stale reaper disarms both timers', () => {
    const { state, clock, timedOut } = loadTimedState({ CALL_SESSION_STALE_SEC: '1' });
    state.setOnSessionStale(() => {});
    start(state);
    const now = Date.now;
    Date.now = () => now() + 2000;
    try {
      state._reapStaleSession();
    } finally {
      Date.now = now;
    }
    assert.equal(clock.timers.size, 0);
    clock.advance(1_000_000);
    assert.deepEqual(timedOut, []);
  });

  test('a cleared call never times out the next one early', () => {
    const { state, clock, timedOut } = loadTimedState();
    start(state, 'CA111');
    clock.advance(100_000);
    state.clearActiveCall('ws-close');
    start(state, 'CA222');
    clock.advance(119_999);
    assert.deepEqual(timedOut, []);
    clock.advance(1);
    assert.deepEqual(timedOut, [
      { callSid: 'CA222', reason: 'unanswered-timeout', timeoutMs: 120_000 },
    ]);
  });

  test('a second start for the same call keeps its deadlines and answer', () => {
    const { state, clock, timedOut } = loadTimedState();
    start(state, 'CA111', {});
    const firstCreatedAt = state.getActiveCall().createdAtMs;
    state.markAnswered('CA111', 'homekit-live-view');
    clock.advance(500_000);
    start(state, 'CA111', {});
    assert.equal(state.getActiveCall().createdAtMs, firstCreatedAt);
    assert.equal(state.getActiveCall().answeredBy, 'homekit-live-view');
    clock.advance(100_000);
    assert.deepEqual(timedOut, [
      { callSid: 'CA111', reason: 'max-call-duration', timeoutMs: 600_000 },
    ]);
  });

  test('a handler that throws or rejects does not escape', async () => {
    const { state, clock } = loadTimedState();
    state.setOnCallTimeout(() => {
      throw new Error('sync failure');
    });
    start(state);
    assert.doesNotThrow(() => clock.advance(120_000));

    state.clearActiveCall('ws-close');
    let rejected = false;
    state.setOnCallTimeout(() => {
      rejected = true;
      return Promise.reject(new Error('async failure'));
    });
    start(state, 'CA222');
    clock.advance(120_000);
    assert.equal(rejected, true);
    // Let the rejection reach its catch; an unhandled one would fail the run.
    await new Promise((resolve) => setImmediate(resolve));
  });
});
