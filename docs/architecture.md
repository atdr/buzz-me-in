# Architecture

This document focuses on stable architecture concepts. It intentionally avoids
transient implementation details so it stays useful as internals evolve.

## Runtime components

- `server.js`
  - HTTP entrypoint for TwiML + health/status routes
  - WebSocket entrypoint for Twilio media streams
  - call/session orchestration across modules
- `homekit.js`
  - HomeKit accessory lifecycle and two-way media bridge
  - ffmpeg process orchestration for inbound/outbound audio paths
- `twilio-api.js`
  - Twilio REST helper for hanging up a call
- `src/core/media-stream.js`
  - per-connection Twilio media stream protocol handling (start/media/stop,
    token check, ringback, teardown) with injected state/HomeKit/logging
    dependencies
- `src/core/state.js`
  - in-memory call session management and stale-session reaping
  - owns the call timers: arms them on `start`, records when the call is
    answered (`markAnswered`), disarms them whenever the active call is cleared,
    and hands a timed out call to the handler set with `setOnCallTimeout`
- `src/core/call-timeouts.js`
  - the unanswered and maximum duration timers for one call, with injectable
    timer functions, and the handler `server.js` installs to hang up a timed out
    call (Twilio REST hangup, falling back to closing the media stream)
- `src/core/stream-auth.js`
  - HMAC-signed one-time stream token issue and verify
- `src/core/mulaw-audio.js`
  - mu-law audio generation: DTMF tones, ringback cycle, chunked send helpers
- `src/core/inbound-ffmpeg-args.js`
  - argument list for the inbound ffmpeg process (mu-law stdin → Opus/SRTP audio
    plus synthetic H.264/SRTP video), kept pure so it is testable without
    spawning ffmpeg
- `src/core/ws-events-schema.js`
  - Twilio WebSocket envelope validation and media payload parsing
- `src/core/safe-equal.js`
  - constant-time string comparison shared by auth checks
- `src/core/config.js`
  - validated environment/config loading
- `src/core/log.js`
  - lightweight structured logging (JSON lines)
- `src/core/cli.js`
  - read-only CLI queries against persisted pairing state (`--qr`, `--check`,
    `--help`, `--version`)
  - not part of the running server: `server.js` dispatches to it before any
    other require, because `config.js` throws on a missing env var and
    `homekit.js` pulls in that same config. The entry points themselves are
    inert on require — `server.js` starts from `main()`, `homekit.js` publishes
    from `start()`, both gated on `require.main === module`

## Request and media flow

1. Twilio sends webhook request to `POST /twiml`.
2. `server.js` validates Twilio signature. If `state.getActiveCall()` holds a
   call with a different `CallSid`, it logs `twiml-busy` and returns
   `<Reject reason="busy"/>` with no token, so the second caller hears a busy
   tone and is not billed. Otherwise (no active call, or a retry for the active
   call's own `CallSid`) it returns TwiML with a signed bidirectional WS stream
   token. A call is only active once its `start` has been accepted, so two
   webhooks that land before either stream starts both get the stream TwiML;
   `startCall` refuses the second at `start` and remains the authority.
3. Twilio opens WebSocket stream on `/media`. The handshake's
   `X-Twilio-Signature` is verified in the HTTP `upgrade` handler, before the
   socket is handed to `ws`. The signed token is passed as a TwiML `<Parameter>`
   and arrives in the `start` event's `customParameters`.
4. Server validates/consumes one-time token and processes WS events
   (`connected/start/media/stop`).
5. On `start`, server initializes call state and connects Twilio mulaw stream to
   HomeKit pipeline.
6. HomeKit sessions use ffmpeg to:
   - ingest Twilio inbound mulaw and forward media to HomeKit SRTP
   - ingest HomeKit return audio and forward mulaw payloads back to Twilio WS
   - send generated ringback and unlock DTMF back to Twilio over the same WS
7. Call/session cleanup occurs on Twilio `stop`, WS close, stale timeout, or
   shutdown. Ending the call also force stops every HomeKit stream through
   HAP-NodeJS (`forceStopStreamingSession`), so the Home app closes the live
   view and frees the stream slot instead of freezing on the last frame. Two
   timers also end a call from this side: a call nobody answers within
   `UNANSWERED_TIMEOUT_SEC`, or any call still up after `MAX_CALL_DURATION_SEC`,
   is hung up through the Twilio REST API (`call-timeout`). A HomeKit live view
   opening or the lock tile being tapped counts as answering. If the REST call
   fails, the media WebSocket is closed instead; with nothing after
   `<Connect><Stream>` in the TwiML, that ends the call too. Either way the
   `stop`/close cleanup above follows.
8. Closing the HomeKit live view tears down the ffmpeg pipelines immediately and
   stops forwarding Twilio audio (`homekit-session-ended`), but hangs up the
   Twilio call only after `HOMEKIT_HANGUP_GRACE_MS`, so the lock tile in the
   room view still has a call to send DTMF to. Reopening the view, or the caller
   hanging up, cancels the pending hangup; sending unlock restarts the window.
9. An ffmpeg process that fails to spawn fails that START with an error
   (`stream-start-failed`) and leaves the call up. One that exits on its own
   during a session ends that session (`stream-ended-unexpectedly`): the other
   process is stopped, the HAP stream force stopped, and the last session ending
   stops forwarding as above, but no hangup is scheduled, because only a HomeKit
   STOP means the resident has finished.

## Session model

Session state is managed by `src/core/state.js`:

- one active call at a time
- session stores `callSid`, `streamSid`, websocket connection, timestamps, last
  activity
- stale reaper clears inactive sessions and triggers cleanup callback
- two call timers per session, unanswered and maximum duration (0 disables
  either). They are armed when the call starts, the unanswered one is cleared
  when the call is answered, and both are disarmed by every clear path below and
  by `stop()`, so no timer outlives its call. A second `start` for the same
  `callSid` keeps the original deadlines and answered state. A timeout does not
  clear the session itself: the handler ends the call, and the clear happens on
  the resulting `stop` or close
- the active session (`getActiveCall()`) is the one place to ask whether the
  line is busy (`POST /twiml` answers a second caller with a busy rejection from
  it) and whether the call has been answered (`answeredAtMs`, `answeredBy`)
- explicit clear paths:
  - by active call
  - by websocket connection
  - by stale timeout

## Token and auth boundaries

- TwiML webhook auth:
  - Twilio signature validation on `POST /twiml`
- Media stream auth:
  - Twilio signature validation on the `/media` WebSocket handshake, before the
    socket is accepted (`TWILIO_MEDIA_SIGNATURE_MODE`, default `log`). Defence
    in depth: the handshake has no body or query string, so the signature is an
    HMAC over a constant URL and is identical on every call
  - short-lived HMAC-signed stream tokens
  - one-time nonce consumption to prevent replay
- Status endpoint auth:
  - bearer token validation for `GET /status`
- Intentionally unauthenticated:
  - `GET /healthz` and `GET /readyz` (liveness/readiness probes, return only
    `{"ok":true}`)
  - `GET /ringtone` (debug WAV)

## Logging model

Structured logs are emitted as JSON lines with canonical operational fields:

- `component`
- `callSid`
- `event`
- `reason`
- `durationMs` (for lifecycle timing)

Log routing:

- `debug`/`info` → stdout
- `warn`/`error` → stderr
