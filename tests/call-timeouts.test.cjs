'use strict';

// The unanswered timeout and maximum call duration in src/core/call-timeouts.js,
// and the handler that ends a timed out call.
//
// Time is driven by a fake scheduler passed in through setTimer/clearTimer, so
// a 120 s timeout takes no real time. node:test's mock timers are avoided for
// the reason given in tests/homekit-hangup-grace.test.cjs.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createCallTimeouts, createTimedOutCallHandler } = require('../src/core/call-timeouts');
const { createFakeClock } = require('./helpers/fake-clock.cjs');

function setup({ unansweredMs = 120_000, maxDurationMs = 600_000 } = {}) {
  const clock = createFakeClock();
  /** @type {Array<{ callSid: string, reason: string, timeoutMs: number }>} */
  const fired = [];
  const timeouts = createCallTimeouts({
    unansweredMs,
    maxDurationMs,
    onTimeout: (callSid, reason, timeoutMs) => fired.push({ callSid, reason, timeoutMs }),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  return { clock, fired, timeouts };
}

describe('call timeouts', () => {
  test('an unanswered call times out after the unanswered timeout', () => {
    const { clock, fired, timeouts } = setup();
    timeouts.arm('CA1');

    clock.advance(119_999);
    assert.deepEqual(fired, []);
    clock.advance(1);
    assert.deepEqual(fired, [{ callSid: 'CA1', reason: 'unanswered-timeout', timeoutMs: 120_000 }]);
  });

  test('firing one timeout clears the other, so a call times out once', () => {
    const { clock, fired, timeouts } = setup();
    timeouts.arm('CA1');
    clock.advance(120_000);
    assert.equal(clock.timers.size, 0, 'max duration timer must not survive the timeout');
    clock.advance(1_000_000);
    assert.equal(fired.length, 1);
  });

  test('answering clears the unanswered timeout but not the maximum duration', () => {
    const { clock, fired, timeouts } = setup();
    timeouts.arm('CA1');
    clock.advance(60_000);
    assert.equal(timeouts.markAnswered('CA1'), true);
    assert.equal(timeouts.markAnswered('CA1'), false, 'only the first answer counts');

    clock.advance(120_000);
    assert.deepEqual(fired, [], 'an answered call is not unanswered');
    assert.deepEqual(timeouts.snapshot(), {
      callSid: 'CA1',
      unansweredPending: false,
      maxDurationPending: true,
    });

    clock.advance(600_000 - 180_000);
    assert.deepEqual(fired, [{ callSid: 'CA1', reason: 'max-call-duration', timeoutMs: 600_000 }]);
  });

  test('an answer for a different call changes nothing', () => {
    const { clock, fired, timeouts } = setup();
    timeouts.arm('CA1');
    assert.equal(timeouts.markAnswered('CA2'), false);
    clock.advance(120_000);
    assert.equal(fired[0].reason, 'unanswered-timeout');
  });

  test('disarming clears every timer, so nothing fires into the next call', () => {
    const { clock, fired, timeouts } = setup();
    timeouts.arm('CA1');
    timeouts.disarm();
    assert.equal(clock.timers.size, 0);
    assert.deepEqual(timeouts.snapshot(), {
      callSid: null,
      unansweredPending: false,
      maxDurationPending: false,
    });

    // The next call gets fresh timers of its own.
    clock.advance(100_000);
    timeouts.arm('CA2');
    clock.advance(119_999);
    assert.deepEqual(fired, []);
    clock.advance(1);
    assert.deepEqual(fired, [{ callSid: 'CA2', reason: 'unanswered-timeout', timeoutMs: 120_000 }]);
  });

  test('re-arming the same call keeps its original deadlines', () => {
    const { clock, fired, timeouts } = setup();
    assert.equal(timeouts.arm('CA1'), true);
    clock.advance(100_000);
    assert.equal(timeouts.arm('CA1'), false, 'a second start must not extend the call');
    clock.advance(20_000);
    assert.equal(fired.length, 1);
  });

  test('arming a different call replaces the previous timers', () => {
    const { clock, fired, timeouts } = setup();
    timeouts.arm('CA1');
    clock.advance(100_000);
    timeouts.arm('CA2');
    clock.advance(20_000);
    assert.deepEqual(fired, [], 'CA1 timers must be gone');
    clock.advance(100_000);
    assert.deepEqual(fired, [{ callSid: 'CA2', reason: 'unanswered-timeout', timeoutMs: 120_000 }]);
  });

  test('a duration of 0 disables that timer', () => {
    const { clock, fired, timeouts } = setup({ unansweredMs: 0, maxDurationMs: 600_000 });
    timeouts.arm('CA1');
    assert.equal(clock.timers.size, 1);
    clock.advance(600_000);
    assert.deepEqual(fired, [{ callSid: 'CA1', reason: 'max-call-duration', timeoutMs: 600_000 }]);

    const both = setup({ unansweredMs: 0, maxDurationMs: 0 });
    both.timeouts.arm('CA1');
    assert.equal(both.clock.timers.size, 0);
  });

  test('timers are unref’d so they never hold the process open', () => {
    const { clock, timeouts } = setup();
    timeouts.arm('CA1');
    for (const entry of clock.timers.values()) assert.equal(entry.unrefed, true);
  });

  test('real timers fire and are cleared without a fake clock', async () => {
    const fired = [];
    const timeouts = createCallTimeouts({
      unansweredMs: 20,
      maxDurationMs: 5_000,
      onTimeout: (callSid, reason) => fired.push({ callSid, reason }),
    });
    timeouts.arm('CA1');
    // Poll rather than sleep a fixed time, so a loaded runner is slow, not red.
    const deadline = Date.now() + 2_000;
    while (fired.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(fired, [{ callSid: 'CA1', reason: 'unanswered-timeout' }]);
    assert.equal(timeouts.snapshot().maxDurationPending, false);
  });
});

function createRecordingLogger() {
  /** @type {Array<{ level: string, message: string, fields: Record<string, any> }>} */
  const lines = [];
  const logger = {
    lines,
    debug: (message, fields) => lines.push({ level: 'debug', message, fields }),
    info: (message, fields) => lines.push({ level: 'info', message, fields }),
    warn: (message, fields) => lines.push({ level: 'warn', message, fields }),
    error: (message, fields) => lines.push({ level: 'error', message, fields }),
    child: () => logger,
  };
  return logger;
}

function fakeSession(overrides = {}) {
  const ws = {
    closeCalls: 0,
    close() {
      this.closeCalls++;
    },
  };
  return {
    callSid: 'CA1',
    streamSid: 'MZ1',
    wsConnection: ws,
    createdAtMs: 0,
    lastEventAtMs: 0,
    lastEvent: 'start',
    answeredAtMs: null,
    answeredBy: null,
    ...overrides,
  };
}

describe('timed out call handler', () => {
  test('hangs up through Twilio and logs the timeout', async () => {
    const logger = createRecordingLogger();
    const hangUps = [];
    const handle = createTimedOutCallHandler({
      logger: /** @type {any} */ (logger),
      hangUpCall: async (callSid) => {
        hangUps.push(callSid);
        return {};
      },
    });
    const session = fakeSession();
    await handle(/** @type {any} */ (session), 'unanswered-timeout', 120_000);

    assert.deepEqual(hangUps, ['CA1']);
    assert.equal(session.wsConnection.closeCalls, 0, 'Twilio closes the stream itself');
    assert.deepEqual(logger.lines, [
      {
        level: 'warn',
        message: 'Call not answered in time; hanging up',
        fields: {
          event: 'call-timeout',
          reason: 'unanswered-timeout',
          callSid: 'CA1',
          timeoutMs: 120_000,
          answered: false,
        },
      },
    ]);
  });

  test('says when the maximum duration ended an answered call', async () => {
    const logger = createRecordingLogger();
    const handle = createTimedOutCallHandler({
      logger: /** @type {any} */ (logger),
      hangUpCall: async () => ({}),
    });
    await handle(
      /** @type {any} */ (fakeSession({ answeredAtMs: 5, answeredBy: 'homekit-live-view' })),
      'max-call-duration',
      600_000
    );
    assert.equal(logger.lines[0].message, 'Call reached its maximum duration; hanging up');
    assert.equal(logger.lines[0].fields.reason, 'max-call-duration');
    assert.equal(logger.lines[0].fields.answered, true);
  });

  test('closes the media stream when the hangup fails', async () => {
    const logger = createRecordingLogger();
    const failure = new Error('Twilio unreachable');
    const handle = createTimedOutCallHandler({
      logger: /** @type {any} */ (logger),
      hangUpCall: async () => {
        throw failure;
      },
    });
    const session = fakeSession();
    await handle(/** @type {any} */ (session), 'max-call-duration', 600_000);

    assert.equal(session.wsConnection.closeCalls, 1);
    const error = logger.lines.find((line) => line.level === 'error');
    assert.equal(error.fields.event, 'call-timeout-hangup-failed');
    assert.equal(error.fields.reason, 'max-call-duration');
    assert.equal(error.fields.callSid, 'CA1');
    assert.equal(error.fields.error, failure);
  });

  test('closes the media stream when Twilio says the call already ended', async () => {
    const logger = createRecordingLogger();
    const handle = createTimedOutCallHandler({
      logger: /** @type {any} */ (logger),
      hangUpCall: async (callSid) => ({ alreadyEnded: true, callSid }),
    });
    const session = fakeSession();
    await handle(/** @type {any} */ (session), 'unanswered-timeout', 120_000);

    assert.equal(session.wsConnection.closeCalls, 1);
    assert.equal(logger.lines[1].fields.event, 'call-timeout-already-ended');
  });

  test('a close that throws is logged, not thrown', async () => {
    const logger = createRecordingLogger();
    const handle = createTimedOutCallHandler({
      logger: /** @type {any} */ (logger),
      hangUpCall: async () => {
        throw new Error('down');
      },
    });
    const session = fakeSession({
      wsConnection: {
        close() {
          throw new Error('socket gone');
        },
      },
    });
    await handle(/** @type {any} */ (session), 'unanswered-timeout', 120_000);
    assert.equal(logger.lines.at(-1).fields.event, 'call-timeout-close-failed');
  });
});
