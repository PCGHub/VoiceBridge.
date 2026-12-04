# VoiceBridge V3 test report

- Baseline GitHub Actions passed on `17a1ed9`. [Run 47134673051](https://github.com/PCGHub/VoiceBridge./actions/runs/47134673051)
- Run `npm test`, `npm run build`, and `bash tests/run-v3-local.sh node tests/v3-api-smoke.mjs`. The integration runner isolates PostgreSQL, GoTrue, PostgREST and LiveKit. It does not use the hosted database. It auto-confirms fixture users instead of testing real mail delivery.
- The message and verification PostgreSQL suite independently passed concurrent send, issuance and consumption checks. Run it with `VOICEBRIDGE_TEST_MESSAGING_POSTGRES=1 node --test tests/v3-messaging.test.mjs`.
- Azure tests use injected provider behavior. Physical-device, hosted Azure, V3 jitter and loss, intelligibility, and data consumption numbers remain unmeasured. Earlier V2.2 measurements are not V3 results.

Checkpoint results: 37 Node tests, 36 passed, 0 failed, and 1 opt-in database test skipped in the default run. That database test passed separately. The production asset build passed. The isolated service suite passed all four cases against PostgreSQL, GoTrue, PostgREST and LiveKit, covering PUN isolation, messages, two-party call state and SFU room removal, and atomic verification. Browser, hosted and physical validation remain separate gates.

## Local Chromium and LiveKit follow-up

Run `PLAYWRIGHT_CORE_PATH=/absolute/path/to/playwright-core/index.mjs CHROMIUM_PATH=/usr/bin/chromium bash tests/run-v3-local.sh node tests/v3-browser-smoke.mjs`. Use a Playwright version that supports WebSocket routing. The test passed with two isolated Chromium sessions (one mobile viewport), a virtual microphone, and a real local LiveKit server. It covered sign-in, reload, PUN dialing, ringing, acceptance, bidirectional RTP, mute toggle, remote hang-up, and message delivery. A separate disposable GoTrue test verified the recovery token, password update, session revocation and sign-in with the same PUN. Email delivery remains untested.

| Local measurement | Result |
| --- | --- |
| Accept action to detection of both inbound and outbound RTP in each browser | 3,399 ms |
| Controlled guest signaling socket closure to replacement socket and positive RTP predicate | 408 ms |
| Eight-second audio RTP payload sample, participant one | 6,712 bytes sent, 6,995 received |
| Eight-second audio RTP payload sample, participant two | 9,954 bytes sent, 6,662 received |

These are single-run samples with a virtual microphone. The reconnection check accepts cumulative RTP counters and cannot establish the duration of an audio interruption. Payload counters exclude transport overhead. Mouth-to-ear delay, intelligibility, long-run bandwidth, and real Azure latency remain unmeasured.

## Ringback regression

On the reported baseline, the disposable PostgreSQL/PostgREST database built from `supabase/migrations` returned HTTP 400 for `ring_ack` where an unrelated authenticated caller should receive 404. The earlier `voicebridge_v3_call` RPC omitted the opcode and caller timeline acknowledgment timestamp. Vercel's existing rewrite already forwards the action to the authenticated V3 handler. Apply `202612040001_v3_recipient_ring_ack.sql` to the existing preview database using the normal Supabase migration process.

After applying the migration locally, the authenticated recipient received a timestamp, a direct PostgreSQL query found the same timestamp, and the caller's next GET returned it. Repeated acknowledgment preserved the timestamp. An unrelated account received HTTP 404, and the caller and ended-call recipient received HTTP 409. Two independent Chromium contexts verified Calling before acknowledgment and Ringing after acknowledgment. A Web Audio analyser detected the 440 Hz signal and verified the 250 ms duration and one-second gap. Repeats, answer, decline, cancel, and forced database expiry passed. The same session exchanged real local LiveKit audio RTP in both directions. The mobile check used a Chromium viewport and a virtual microphone. Physical speaker output and hosted database behavior remain pending.

## Background notification preview

- `npm test` passed 44 checks, with one opt-in test skipped. Build and production dependency audit passed. The worker test used simulated push events and verified deduplication, account binding, privacy defaults and notification actions. The publisher test generated a real VAPID authorization header and an encrypted Web Push payload without sending it to a provider.
- `bash tests/run-v3-local.sh node tests/v3-push-smoke.mjs` passed both checks using real PostgreSQL, GoTrue and PostgREST and an injected provider transport. It covered multiple devices, ownership isolation, unregister, preview opt-in, message replay deduplication, missed-call timing, cancellation, stale acceptance and independence from caller ringback. The same disposable migration chain passed all four existing API smoke tests.
- The authenticated Chromium account test passed with disposable GoTrue. It covered the checkpoint's persistent browser session, account switching, logout, password recovery using an issued token hash, and a mobile viewport. Hosted notification permission, actual push delivery, iOS and Android acceptance remain open. See [the activation and physical-device runbook](V3-WEB-PUSH.md).
