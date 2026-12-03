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
