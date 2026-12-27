# Post-quantum readiness

Last reviewed: 2026-12-27.

Traffic recorded today could be decrypted once a large enough quantum computer
exists ("harvest now, decrypt later"). The defence is a new TLS 1.3 key
exchange, `X25519MLKEM768`, which combines today's X25519 with ML-KEM-768. An
attacker would have to break both.

**In short:** the server needs no code or configuration change. Keep Node.js and
`cloudflared` current and the Pi's connections to Twilio and Cloudflare can use
the new key exchange. Nothing stops working without it: connections fall back to
classical key exchange.

## Current state

| Connection                                    | Who controls it            | Status                                                                                                                                                                         |
| --------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Server → Twilio REST API (hangup)             | Your Node.js version       | Live on `api.twilio.com`. Used by default with Node.js 22.20 or later, or 24.5 or later                                                                                        |
| Twilio → Cloudflare edge (`/twiml`, `/media`) | Twilio and Cloudflare      | Cloudflare accepts it. Twilio [says it will use it](https://www.twilio.com/en-us/blog/insights/what-the-nsa-s-post-quantum-advisory-means--and-how-twilio-is-st) where offered |
| Cloudflare edge → Pi (tunnel)                 | Your `cloudflared` version | [Preferred by default](https://developers.cloudflare.com/tunnel/reference/run-parameters/#post-quantum) over QUIC, and over HTTP/2 from 2026.5.0                               |
| `cloudflared` → server (`localhost:8080`)     | This project               | Plain HTTP that never leaves the Pi, so there is no key exchange to upgrade                                                                                                    |
| Intercom → Twilio (phone call)                | Twilio and carriers        | Not covered. Twilio handles voice (SIP/PSTN) separately                                                                                                                        |
| Pi ↔ Apple Home (HomeKit pairing, SRTP media) | HAP-NodeJS and Apple       | Not covered. HomeKit uses its own protocol, not TLS                                                                                                                            |

The server sets no TLS version, cipher, curve or certificate pin of its own, so
it follows the defaults of the Node.js it runs on.

## Get ready

### 1. Node.js 22.20 or later, or 24.5 or later

Those are the first releases on each line to bundle OpenSSL 3.5, which offers
`X25519MLKEM768` by default. The package's `>=22` floor still admits 22.0 to
22.19. They work, but only with classical key exchange. A distribution's Node.js
may link the system OpenSSL instead, so check rather than assume.

Test the Node.js the service actually runs, which may not be the one on your
`PATH`. On the Pi:

```bash
NODE=$(readlink /proc/$(systemctl show -p MainPID --value intercom)/exe)
"$NODE" -p '`${process.version}, OpenSSL ${process.versions.openssl}`'
"$NODE" -e '
const host = "api.twilio.com";
const options = { host, port: 443, servername: host, minVersion: "TLSv1.3", ecdhCurve: "X25519MLKEM768" };
const socket = require("tls").connect(options, () => { console.log("post-quantum OK"); socket.end(); });
socket.on("error", (error) => { console.log("failed:", error.message || error.code); process.exitCode = 1; });'
```

This offers only the hybrid group, so `post-quantum OK` proves both ends support
it. `Failed to set ECDH curve` means that Node.js is too old.

Don't rely on `getEphemeralKeyInfo()` to check: on Node.js 22 it returns `{}`
for a hybrid connection.

### 2. A current `cloudflared`

Upgrade it through apt, then look at how the tunnel registered:

```bash
cloudflared --version
journalctl -u cloudflared -o cat | grep "Registered tunnel connection" | tail -4
```

On 2026.12.2 each line includes `key_exchange=X25519MLKEM768`.

### 3. The public hostname

From any machine with OpenSSL 3.5 or later:

```bash
openssl s_client -connect intercom.yourdomain.com:443 \
  -servername intercom.yourdomain.com -tls1_3 -groups X25519MLKEM768 \
  </dev/null 2>/dev/null | grep "Negotiated TLS1.3 group"
```

Expect `Negotiated TLS1.3 group: X25519MLKEM768`. This shows that Cloudflare
accepts the hybrid group, not that Twilio is already using it.

### Optional: require post-quantum on the tunnel

`cloudflared` 2026.12.2 or later can also authenticate Cloudflare with a
post-quantum certificate (`ML-DSA-44`). This is a
[Cloudflare beta](https://developers.cloudflare.com/tunnel/configuration/#post-quantum-authentication-beta),
turned on by adding `--pq` after `tunnel run` in the `cloudflared` systemd unit.

It also removes the classical fallback: if a post-quantum connection cannot be
made, the tunnel stays down and the intercom cannot take calls. It needs
outbound HTTPS to `api.cftunnel.com`. The default already protects against
"harvest now, decrypt later", so leave this off unless you want the stricter
behaviour.

## What comes later

| When                  | What                                                                                                           | What to do                                                                                   |
| --------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| By the end of Q1 2027 | Twilio aims to cover all its public API endpoints and to have its SDKs prefer post-quantum key exchange        | Install the `buzz-me-in` release that picks up the new `twilio` package                      |
| Before 2027-03-15     | Twilio rotates certificates on a small set of endpoints. This is routine, not a post-quantum change            | Nothing, unless you set `TWILIO_CA_BUNDLE`; then check that your bundle trusts the new chain |
| No date given         | Post-quantum certificates between visitors and Cloudflare's edge, [planned by Cloudflare][cloudflare-products] | Nothing yet. This protects against impersonation by a future quantum computer, not recording |
| No date given         | Post-quantum protection for phone calls and for HomeKit                                                        | Nothing here can add it. It depends on Twilio, the carriers, Apple and HAP-NodeJS            |

The Twilio dates come from its December 2026 customer notice and are targets, so
check them against Twilio's current guidance. Update this page, and its review
date, when one of these rows lands.

[cloudflare-products]: https://developers.cloudflare.com/ssl/post-quantum-cryptography/pqc-cloudflare-products/
