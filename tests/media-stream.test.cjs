'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { MediaStream } = require('../src/core/media-stream');

const GOOD_TOKEN = 'good-token';
const VALID_CALL_SID = `CA${'0123456789abcdef'.repeat(2)}`;
const OTHER_CALL_SID = `CA${'fedcba9876543210'.repeat(2)}`;
const MULAW_FRAME_B64 = Buffer.alloc(160, 0xff).toString('base64');

const noopLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this;
  },
};

class FakeConnection extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.closeCalls = 0;
  }

  send(message) {
    this.sent.push(JSON.parse(message));
  }

  close() {
    this.closeCalls++;
    this.emit('close');
  }
}

function createFakeState() {
  return {
    activeCall: null,
    rejectStart: false,
    lastActivity: null,
    answered: [],
    startCall({ callSid, streamSid, wsConnection }) {
      if (this.rejectStart) return { ok: false, reason: 'another call is already active' };
      this.activeCall = { callSid, streamSid, wsConnection };
      return { ok: true, session: this.activeCall };
    },
    getActiveCall() {
      return this.activeCall;
    },
    markActivity(callSid, eventName) {
      this.lastActivity = { callSid, eventName };
      return true;
    },
    markAnswered(callSid, answeredBy) {
      this.answered.push({ callSid, answeredBy });
      return true;
    },
    clearIfConnection(wsConnection) {
      if (this.activeCall && this.activeCall.wsConnection === wsConnection) {
        const session = this.activeCall;
        this.activeCall = null;
        return { cleared: true, session };
      }
      return { cleared: false, session: null };
    },
  };
}

function createFakeHomekit({ reboundSessions = 0 } = {}) {
  return {
    doorbellCount: 0,
    endHapSessionCount: 0,
    clearedStreams: [],
    boundStream: null,
    setMulawPassthrough(stream) {
      this.boundStream = stream;
      return reboundSessions;
    },
    triggerDoorbell() {
      this.doorbellCount++;
    },
    clearMulawPassthrough(stream) {
      this.clearedStreams.push(stream);
    },
    endHapSession() {
      this.endHapSessionCount++;
    },
  };
}

function createHarness({ reboundSessions = 0 } = {}) {
  const connection = new FakeConnection();
  const state = createFakeState();
  const homekit = createFakeHomekit({ reboundSessions });
  const registry = new Map();
  const stream = new MediaStream(connection, {
    logger: noopLogger,
    state,
    homekit,
    registry,
    verifyStreamToken: (token) =>
      token === GOOD_TOKEN
        ? { ok: true, callSid: VALID_CALL_SID }
        : { ok: false, reason: 'invalid token signature' },
    tokenParameterName: 'token',
    startTimeoutMs: 60000,
    maxUtf8Bytes: 4096,
    mediaPayloadMaxBytes: 512,
  });
  return { connection, state, homekit, registry, stream };
}

function send(connection, payload) {
  connection.emit('message', Buffer.from(JSON.stringify(payload)), false);
}

function sendStart(connection, { callSid = VALID_CALL_SID, token = GOOD_TOKEN } = {}) {
  send(connection, {
    event: 'start',
    start: { callSid, streamSid: 'MZ123', customParameters: { token } },
  });
}

describe('media stream protocol', () => {
  test('valid start registers the call and rings the doorbell', () => {
    const h = createHarness();
    sendStart(h.connection);

    assert.equal(h.stream.started, true);
    assert.equal(h.state.activeCall.callSid, VALID_CALL_SID);
    assert.equal(h.registry.get(VALID_CALL_SID), h.stream);
    assert.equal(h.homekit.doorbellCount, 1);
    assert.equal(h.homekit.boundStream, h.stream.mulawStream);
    assert.ok(h.stream.ringbackTimer, 'ringback should be running');
    h.connection.close();
  });

  test('start with live HomeKit sessions rings the doorbell but skips ringback', () => {
    const h = createHarness({ reboundSessions: 1 });
    sendStart(h.connection);

    assert.equal(h.stream.hasHomekitSession, true);
    assert.equal(h.homekit.doorbellCount, 1);
    assert.equal(h.stream.ringbackTimer, null);
    // Someone is already watching, so the call counts as answered from the
    // start and the unanswered timeout must not end it.
    assert.deepEqual(h.state.answered, [
      { callSid: VALID_CALL_SID, answeredBy: 'homekit-live-view' },
    ]);
    h.connection.close();
  });

  test('a ringing call is not answered until the live view opens', () => {
    const h = createHarness();
    sendStart(h.connection);
    assert.deepEqual(h.state.answered, [], 'ringing alone is not an answer');

    h.stream.markHomekitSessionStarted();
    assert.deepEqual(h.state.answered, [
      { callSid: VALID_CALL_SID, answeredBy: 'homekit-live-view' },
    ]);
    h.connection.close();
  });

  test('start with a bad token closes without registering the call', () => {
    const h = createHarness();
    sendStart(h.connection, { token: 'forged' });

    assert.equal(h.stream.started, false);
    assert.equal(h.state.activeCall, null);
    assert.ok(h.connection.closeCalls >= 1);
  });

  test('start with a token bound to another call is rejected', () => {
    const h = createHarness();
    sendStart(h.connection, { callSid: OTHER_CALL_SID });

    assert.equal(h.stream.started, false);
    assert.equal(h.state.activeCall, null);
    assert.ok(h.connection.closeCalls >= 1);
  });

  test('start is rejected when another call is active', () => {
    const h = createHarness();
    h.state.rejectStart = true;
    sendStart(h.connection);

    assert.equal(h.stream.started, false);
    assert.ok(h.connection.closeCalls >= 1);
  });

  test('duplicate start closes the connection', () => {
    const h = createHarness();
    sendStart(h.connection);
    sendStart(h.connection);

    assert.ok(h.connection.closeCalls >= 1);
  });

  test('media before start closes the connection', () => {
    const h = createHarness();
    send(h.connection, { event: 'media', media: { payload: MULAW_FRAME_B64 } });

    assert.ok(h.connection.closeCalls >= 1);
  });

  test('media is forwarded only once a HomeKit session is live', () => {
    const h = createHarness();
    sendStart(h.connection);

    send(h.connection, { event: 'media', media: { payload: MULAW_FRAME_B64 } });
    assert.equal(h.stream.mulawStream.readableLength, 0, 'no forwarding before live view');
    assert.deepEqual(h.state.lastActivity, { callSid: VALID_CALL_SID, eventName: 'twilio-media' });

    h.stream.markHomekitSessionStarted();
    send(h.connection, { event: 'media', media: { payload: MULAW_FRAME_B64 } });
    assert.equal(h.stream.mulawStream.readableLength, 160);
    assert.equal(h.stream.ringbackTimer, null, 'ringback stops when the live view starts');
    h.connection.close();
  });

  // The counterpart. Forwarding used to stay on for the life of the call, so
  // once _stopSession killed and unpiped ffIn, Twilio audio piled up in a
  // PassThrough with no consumer: dropped frames past the 4 s buffer, and a
  // backlog for the next ffIn to burst through on reopen.
  test('media stops being forwarded once the last HomeKit session ends', () => {
    const h = createHarness();
    sendStart(h.connection);
    h.stream.markHomekitSessionStarted();

    send(h.connection, { event: 'media', media: { payload: MULAW_FRAME_B64 } });
    assert.equal(h.stream.mulawStream.readableLength, 160);

    h.stream.markHomekitSessionEnded();
    send(h.connection, { event: 'media', media: { payload: MULAW_FRAME_B64 } });
    assert.equal(
      h.stream.mulawStream.readableLength,
      160,
      'nothing may accumulate once the consumer is gone'
    );

    // Activity must still be tracked, or the stale reaper could take the call
    // while it is deliberately being held open for the lock tile.
    assert.deepEqual(h.state.lastActivity, {
      callSid: VALID_CALL_SID,
      eventName: 'twilio-media',
    });
    h.connection.close();
  });

  test('reopening the live view resumes forwarding from live', () => {
    const h = createHarness();
    sendStart(h.connection);
    h.stream.markHomekitSessionStarted();
    h.stream.markHomekitSessionEnded();

    // The gap: audio arriving with no live view must not be kept for later.
    for (let i = 0; i < 10; i++) {
      send(h.connection, { event: 'media', media: { payload: MULAW_FRAME_B64 } });
    }
    assert.equal(h.stream.mulawStream.readableLength, 0, 'the gap must leave no backlog');

    h.stream.markHomekitSessionStarted();
    send(h.connection, { event: 'media', media: { payload: MULAW_FRAME_B64 } });
    assert.equal(
      h.stream.mulawStream.readableLength,
      160,
      'the reopened view starts at live audio, not behind it'
    );
    h.connection.close();
  });

  test('ending a session that never started is a no-op', () => {
    const h = createHarness();
    sendStart(h.connection);
    h.stream.markHomekitSessionEnded();
    assert.equal(h.stream.hasHomekitSession, false);
    h.connection.close();
  });

  test('oversized media payload closes the connection', () => {
    const h = createHarness();
    sendStart(h.connection);
    send(h.connection, {
      event: 'media',
      media: { payload: Buffer.alloc(1024).toString('base64') },
    });

    assert.ok(h.connection.closeCalls >= 1);
  });

  test('invalid JSON and oversized messages close the connection', () => {
    const h1 = createHarness();
    h1.connection.emit('message', Buffer.from('not json'), false);
    assert.ok(h1.connection.closeCalls >= 1);

    const h2 = createHarness();
    h2.connection.emit('message', Buffer.from('x'.repeat(5000)), false);
    assert.ok(h2.connection.closeCalls >= 1);
  });

  test('the message limit counts UTF-8 bytes, not characters', () => {
    // Valid JSON of about 2000 characters and 6000 bytes: under maxUtf8Bytes
    // (4096) by character count, over it by byte count. It has to parse, or
    // the JSON check closes the connection and hides a character-count limit.
    const message = JSON.stringify({ event: 'connected', pad: '€'.repeat(2000) });
    const control = createHarness();
    control.connection.emit('message', Buffer.from(JSON.stringify({ event: 'connected' })), false);
    assert.equal(control.connection.closeCalls, 0);

    const h = createHarness();
    h.connection.emit('message', Buffer.from(message), false);
    assert.ok(h.connection.closeCalls >= 1);
  });

  test('binary frames are ignored, even when they hold a valid event', () => {
    const h = createHarness();
    const start = {
      event: 'start',
      start: {
        callSid: VALID_CALL_SID,
        streamSid: 'MZ123',
        customParameters: { token: GOOD_TOKEN },
      },
    };
    h.connection.emit('message', Buffer.from(JSON.stringify(start)), true);

    assert.equal(h.stream.started, false);
    assert.equal(h.stream.messageCount, 0);
    assert.equal(h.connection.closeCalls, 0);
  });

  test('stop tears the session down exactly once', () => {
    const h = createHarness();
    sendStart(h.connection);
    send(h.connection, { event: 'stop' });

    assert.equal(h.stream.closed, true);
    assert.equal(h.registry.size, 0);
    assert.equal(h.state.activeCall, null);
    assert.equal(h.homekit.endHapSessionCount, 1);
    assert.deepEqual(h.homekit.clearedStreams, [h.stream.mulawStream]);
    assert.equal(h.stream.mulawStream.destroyed, true);

    // A later WS close must not re-run teardown.
    h.connection.close();
    assert.equal(h.homekit.endHapSessionCount, 1);
  });

  test('connection close without stop also cleans up', () => {
    const h = createHarness();
    sendStart(h.connection);
    h.connection.close();

    assert.equal(h.stream.closed, true);
    assert.equal(h.state.activeCall, null);
    assert.equal(h.homekit.endHapSessionCount, 1);
  });
});
