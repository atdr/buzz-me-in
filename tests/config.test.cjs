const test = require('node:test');
const assert = require('node:assert/strict');
const { withEnv, freshRequire } = require('./helpers/env.cjs');

const BASE_ENV = {
  TWILIO_ACCOUNT_SID: 'AC12345678901234567890123456789012',
  TWILIO_AUTH_TOKEN: 'authtoken-example',
  TWILIO_PHONE_NUMBER: '+15551234567',
  PORT: '8080',
  TUNNEL_HOSTNAME: 'intercom.example.com',
  STREAM_AUTH_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  STATUS_API_TOKEN: '0123456789abcdef',
  HAP_USERNAME: 'AA:BB:CC:DD:EE:11',
  HAP_PINCODE: '123-45-678',
  HAP_PORT: '47129',
};

test('config loads valid configuration and defaults', () => {
  withEnv(BASE_ENV, () => {
    const config = freshRequire('../../src/core/config.js');
    assert.equal(config.port, 8080);
    assert.equal(config.tunnelHostname, 'intercom.example.com');
    assert.equal(config.twilioWebhookBaseUrl, 'https://intercom.example.com');
    assert.equal(config.callSessionStaleSec, 900);
    assert.equal(config.wsMaxMessageBytes, 4096);
    assert.equal(config.wsMaxConnections, 64);
    assert.equal(config.streamStartTimeoutMs, 3000);
    assert.equal(config.twilioMediaPayloadMaxBytes, 512);
    assert.equal(config.shutdownGraceMs, 10000);
    assert.equal(config.twilioUnlockDigits, 'w9w');
    assert.equal(config.unansweredTimeoutSec, 120);
    assert.equal(config.maxCallDurationSec, 600);
    // Defaults to log, not enforce: Twilio's handshake signing has documented
    // quirks, so a deployment must confirm real calls verify before a
    // mismatch is allowed to reject them.
    assert.equal(config.twilioMediaSignatureMode, 'log');
  });
});

test('config accepts every media signature mode', () => {
  for (const mode of ['off', 'log', 'enforce']) {
    withEnv({ ...BASE_ENV, TWILIO_MEDIA_SIGNATURE_MODE: mode }, () => {
      const config = freshRequire('../../src/core/config.js');
      assert.equal(config.twilioMediaSignatureMode, mode);
    });
  }
});

test('config rejects an unknown media signature mode', () => {
  withEnv({ ...BASE_ENV, TWILIO_MEDIA_SIGNATURE_MODE: 'on' }, () => {
    assert.throws(() => freshRequire('../../src/core/config.js'), /TWILIO_MEDIA_SIGNATURE_MODE/);
  });
});

test('config honors overridden WS tuning values', () => {
  withEnv({ ...BASE_ENV, WS_MAX_CONNECTIONS: '8', STREAM_START_TIMEOUT_MS: '1500' }, () => {
    const config = freshRequire('../../src/core/config.js');
    assert.equal(config.wsMaxConnections, 8);
    assert.equal(config.streamStartTimeoutMs, 1500);
  });
});

test('config rejects non-positive WS connection cap', () => {
  withEnv({ ...BASE_ENV, WS_MAX_CONNECTIONS: '0' }, () => {
    assert.throws(() => freshRequire('../../src/core/config.js'), /WS_MAX_CONNECTIONS/);
  });
});

test('config rejects missing required variables', () => {
  withEnv({ ...BASE_ENV, STATUS_API_TOKEN: undefined }, () => {
    assert.throws(() => freshRequire('../../src/core/config.js'), /STATUS_API_TOKEN/);
  });
});

test('config rejects malformed Twilio account SID', () => {
  withEnv({ ...BASE_ENV, TWILIO_ACCOUNT_SID: 'bad-sid' }, () => {
    assert.throws(() => freshRequire('../../src/core/config.js'), /TWILIO_ACCOUNT_SID/);
  });
});

test('config rejects non-positive integer tuning value', () => {
  withEnv({ ...BASE_ENV, WS_MAX_MESSAGE_BYTES: '0' }, () => {
    assert.throws(() => freshRequire('../../src/core/config.js'), /WS_MAX_MESSAGE_BYTES/);
  });
});

for (const [name, value] of [
  ['HOMEKIT_HANGUP_GRACE_MS', '1e4'],
  ['SHUTDOWN_GRACE_MS', '10s'],
  ['CALL_SESSION_STALE_SEC', '1.5e3'],
]) {
  test(`config rejects malformed positive integer ${name}`, () => {
    withEnv({ ...BASE_ENV, [name]: value }, () => {
      assert.throws(
        () => freshRequire('../../src/core/config.js'),
        new RegExp(`${name} must be a positive integer`)
      );
    });
  });
}

test('config rejects a port with trailing non-numeric characters', () => {
  withEnv({ ...BASE_ENV, PORT: '8080abc' }, () => {
    assert.throws(
      () => freshRequire('../../src/core/config.js'),
      /PORT must be a valid TCP\/UDP port/
    );
  });
});

for (const name of ['HOMEKIT_HANGUP_GRACE_MS', 'SHUTDOWN_GRACE_MS', 'STREAM_START_TIMEOUT_MS']) {
  test(`config rejects ${name} above the largest Node timer delay`, () => {
    withEnv({ ...BASE_ENV, [name]: '2147483648' }, () => {
      assert.throws(
        () => freshRequire('../../src/core/config.js'),
        new RegExp(`${name} must be at most 2147483647`)
      );
    });
  });
}

test('config accepts exactly the largest Node timer delay', () => {
  withEnv(
    {
      ...BASE_ENV,
      HOMEKIT_HANGUP_GRACE_MS: '2147483647',
      SHUTDOWN_GRACE_MS: '2147483647',
      STREAM_START_TIMEOUT_MS: '2147483647',
    },
    () => {
      const config = freshRequire('../../src/core/config.js');
      assert.equal(config.homekitHangupGraceMs, 2147483647);
      assert.equal(config.shutdownGraceMs, 2147483647);
      assert.equal(config.streamStartTimeoutMs, 2147483647);
    }
  );
});

test('config accepts 0 to disable the call timeouts', () => {
  withEnv({ ...BASE_ENV, UNANSWERED_TIMEOUT_SEC: '0', MAX_CALL_DURATION_SEC: '00' }, () => {
    const config = freshRequire('../../src/core/config.js');
    assert.equal(config.unansweredTimeoutSec, 0);
    assert.equal(config.maxCallDurationSec, 0);
  });
});

test('config honors overridden call timeouts', () => {
  withEnv({ ...BASE_ENV, UNANSWERED_TIMEOUT_SEC: '45', MAX_CALL_DURATION_SEC: '300' }, () => {
    const config = freshRequire('../../src/core/config.js');
    assert.equal(config.unansweredTimeoutSec, 45);
    assert.equal(config.maxCallDurationSec, 300);
  });
});

for (const name of ['UNANSWERED_TIMEOUT_SEC', 'MAX_CALL_DURATION_SEC']) {
  for (const value of ['-1', '1.5', '2m', '1e3']) {
    test(`config rejects ${name}=${value}`, () => {
      withEnv({ ...BASE_ENV, [name]: value }, () => {
        assert.throws(
          () => freshRequire('../../src/core/config.js'),
          new RegExp(`${name} must be a positive integer`)
        );
      });
    });
  }

  // 2147483 s is the largest whole second count whose millisecond delay still
  // fits a Node timer; one more would become a 1 ms timer and hang up at once.
  test(`config caps ${name} at the largest Node timer delay`, () => {
    withEnv({ ...BASE_ENV, [name]: '2147483' }, () => {
      assert.doesNotThrow(() => freshRequire('../../src/core/config.js'));
    });
    withEnv({ ...BASE_ENV, [name]: '2147484' }, () => {
      assert.throws(
        () => freshRequire('../../src/core/config.js'),
        new RegExp(`${name} must be at most 2147483`)
      );
    });
  });
}
