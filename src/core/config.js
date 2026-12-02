'use strict';

// DOTENV_CONFIG_PATH lets tests point at an empty file so the local .env
// cannot leak values into hermetic env-var assertions.
require('dotenv').config(
  process.env.DOTENV_CONFIG_PATH ? { path: process.env.DOTENV_CONFIG_PATH } : undefined
);

function fail(message) {
  throw new Error(`[config] ${message}`);
}

function required(name) {
  const value = process.env[name];
  if (!value || !value.trim()) fail(`Missing required env var: ${name}`);
  return value.trim();
}

function optional(name) {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : null;
}

// Node cannot schedule a timer delay above 2^31 - 1 ms: setTimeout and
// setInterval replace a larger one with 1 ms and print a TimeoutOverflowWarning.
const MAX_TIMER_MS = 2147483647;

/**
 * @param {string} name
 * @param {string} fallback
 * @param {number} [max] Inclusive upper bound.
 * @returns {number}
 */
function parsePositiveInt(name, fallback, max) {
  const raw = process.env[name];
  const value = raw && raw.trim() ? raw.trim() : fallback;
  if (!/^\d+$/.test(value)) {
    fail(`${name} must be a positive integer`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    fail(`${name} must be a positive integer`);
  }
  if (max !== undefined && parsed > max) {
    fail(`${name} must be at most ${max}`);
  }
  return parsed;
}

// The largest whole number of seconds that still fits a Node timer delay.
const MAX_TIMER_SEC = Math.floor(MAX_TIMER_MS / 1000);

/**
 * A timeout in whole seconds where 0 means disabled. Any other value goes
 * through parsePositiveInt, capped so the millisecond delay stays a valid timer.
 *
 * @param {string} name
 * @param {string} fallback
 * @returns {number}
 */
function parseTimeoutSec(name, fallback) {
  const raw = process.env[name];
  const value = raw && raw.trim() ? raw.trim() : fallback;
  if (/^0+$/.test(value)) return 0;
  return parsePositiveInt(name, fallback, MAX_TIMER_SEC);
}

function parsePort(name, fallback) {
  const raw = process.env[name];
  const value = raw && raw.trim() ? raw.trim() : fallback;
  if (!/^\d+$/.test(value)) {
    fail(`${name} must be a valid TCP/UDP port`);
  }
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`${name} must be a valid TCP/UDP port`);
  }
  return port;
}

function validateRegex(name, value, regex, description) {
  if (!regex.test(value)) {
    fail(`${name} must match ${description}`);
  }
  return value;
}

function sanitizeBaseUrl(input) {
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    fail('TWILIO_WEBHOOK_BASE_URL must be a valid absolute URL');
  }
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    fail('TWILIO_WEBHOOK_BASE_URL must use http:// or https://');
  }
  parsed.pathname = '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/$/, '');
}

const tunnelHostname = validateRegex(
  'TUNNEL_HOSTNAME',
  required('TUNNEL_HOSTNAME'),
  /^(?=.{1,253}$)(?!-)[a-zA-Z0-9-]{1,63}(?<!-)(\.(?!-)[a-zA-Z0-9-]{1,63}(?<!-))*$/,
  'a valid hostname'
);

const streamAuthSecret = required('STREAM_AUTH_SECRET');
if (streamAuthSecret.length < 32) {
  fail('STREAM_AUTH_SECRET must be at least 32 characters');
}

const statusApiToken = required('STATUS_API_TOKEN');
if (statusApiToken.length < 16) {
  fail('STATUS_API_TOKEN must be at least 16 characters');
}

const twilioUnlockDigits = optional('TWILIO_UNLOCK_DIGITS') || 'w9w';
if (!/^[0-9A-Da-d*#wW]+$/.test(twilioUnlockDigits)) {
  fail('TWILIO_UNLOCK_DIGITS may only contain DTMF digits 0-9, A-D, *, #, w, and W');
}

// Modes for the /media handshake signature check. Defaults to 'log' rather
// than 'enforce': Twilio's handshake signing has documented quirks (wss://
// scheme, optional trailing slash), so a deployment must confirm real calls
// verify before a mismatch is allowed to reject them.
const MEDIA_SIGNATURE_MODES = ['off', 'log', 'enforce'];
const twilioMediaSignatureMode = optional('TWILIO_MEDIA_SIGNATURE_MODE') || 'log';
if (!MEDIA_SIGNATURE_MODES.includes(twilioMediaSignatureMode)) {
  fail(`TWILIO_MEDIA_SIGNATURE_MODE must be one of: ${MEDIA_SIGNATURE_MODES.join(', ')}`);
}

// Optional labels for numbers we expect to see calling in, so the journal says
// who rang rather than only a number. The intercom panel is the only caller
// that should normally appear; anything else is a wrong number or a dialler
// finding an open PSTN number, and being able to tell them apart at a glance is
// the point. Purely descriptive: nothing is rejected on the strength of it, and
// an unknown caller still rings the doorbell, because the building's dialler
// could change without warning and a silently blocked visitor is far worse
// than a labelled unknown one.
//
// Format: comma-separated E.164=Label pairs, e.g.
//   KNOWN_CALLERS=+15551234567=Intercom,+15557654321=Building management
const E164 = /^\+[1-9]\d{1,14}$/;

function parseKnownCallers(name) {
  const raw = optional(name);
  const callers = new Map();
  if (!raw) return callers;

  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf('=');
    if (separator === -1) {
      fail(`${name} entries must be <E.164>=<label>, got "${trimmed}"`);
    }
    const number = trimmed.slice(0, separator).trim();
    const label = trimmed.slice(separator + 1).trim();
    if (!E164.test(number)) {
      fail(`${name} entry "${trimmed}" does not start with an E.164 number`);
    }
    if (!label) {
      fail(`${name} entry "${trimmed}" has an empty label`);
    }
    if (label.length > 64) {
      fail(`${name} label for ${number} is longer than 64 characters`);
    }
    if (callers.has(number)) {
      fail(`${name} lists ${number} more than once`);
    }
    callers.set(number, label);
  }
  return callers;
}

const twilioWebhookBaseUrl = sanitizeBaseUrl(
  optional('TWILIO_WEBHOOK_BASE_URL') || `https://${tunnelHostname}`
);

module.exports = {
  port: parsePort('PORT', '8080'),
  tunnelHostname,
  twilioWebhookBaseUrl,
  twilioAccountSid: validateRegex(
    'TWILIO_ACCOUNT_SID',
    required('TWILIO_ACCOUNT_SID'),
    /^AC[a-zA-Z0-9]{32}$/,
    'AC followed by 32 alphanumeric chars'
  ),
  twilioAuthToken: required('TWILIO_AUTH_TOKEN'),
  twilioMediaSignatureMode,
  twilioUnlockDigits,
  twilioPhoneNumber: validateRegex(
    'TWILIO_PHONE_NUMBER',
    required('TWILIO_PHONE_NUMBER'),
    /^\+[1-9]\d{1,14}$/,
    'E.164 format (e.g. +15551234567)'
  ),
  hapUsername: validateRegex(
    'HAP_USERNAME',
    required('HAP_USERNAME'),
    /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/,
    'MAC-style uppercase hex (AA:BB:CC:DD:EE:FF)'
  ),
  hapPincode: validateRegex(
    'HAP_PINCODE',
    required('HAP_PINCODE'),
    /^\d{3}-\d{2}-\d{3}$/,
    'XXX-XX-XXX'
  ),
  hapPort: parsePort('HAP_PORT', '47129'),
  callSessionStaleSec: parsePositiveInt('CALL_SESSION_STALE_SEC', '900'),
  unansweredTimeoutSec: parseTimeoutSec('UNANSWERED_TIMEOUT_SEC', '120'),
  maxCallDurationSec: parseTimeoutSec('MAX_CALL_DURATION_SEC', '600'),
  wsMaxMessageBytes: parsePositiveInt('WS_MAX_MESSAGE_BYTES', '4096'),
  wsMaxConnections: parsePositiveInt('WS_MAX_CONNECTIONS', '64'),
  streamStartTimeoutMs: parsePositiveInt('STREAM_START_TIMEOUT_MS', '3000', MAX_TIMER_MS),
  twilioMediaPayloadMaxBytes: parsePositiveInt('TWILIO_MEDIA_PAYLOAD_MAX_BYTES', '512'),
  shutdownGraceMs: parsePositiveInt('SHUTDOWN_GRACE_MS', '10000', MAX_TIMER_MS),
  homekitHangupGraceMs: parsePositiveInt('HOMEKIT_HANGUP_GRACE_MS', '8000', MAX_TIMER_MS),
  knownCallers: parseKnownCallers('KNOWN_CALLERS'),
  streamAuthSecret,
  streamAuthTtlSec: 90,
  statusApiToken,
};
