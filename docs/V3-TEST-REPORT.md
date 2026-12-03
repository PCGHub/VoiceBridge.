# VoiceBridge V3 test report

- Baseline GitHub Actions passed on `17a1ed9`. [Run 47134673051](https://github.com/PCGHub/VoiceBridge./actions/runs/47134673051)
- Run `npm test`, `npm run build`, and `bash tests/run-v3-local.sh node tests/v3-api-smoke.mjs`. The integration runner isolates PostgreSQL, GoTrue, PostgREST and LiveKit. It does not use the hosted database. It auto-confirms fixture users instead of testing real mail delivery.
- The message and verification PostgreSQL suite independently passed concurrent send, issuance and consumption checks. Run it with `VOICEBRIDGE_TEST_MESSAGING_POSTGRES=1 node --test tests/v3-messaging.test.mjs`.
- Azure tests use injected provider behavior. Physical-device, hosted Azure, V3 jitter and loss, intelligibility, and data consumption numbers remain unmeasured. Earlier V2.2 measurements are not V3 results.

Checkpoint results: 37 Node tests, 36 passed, 0 failed, and 1 opt-in database test skipped in the default run. That database test passed separately. The production asset build passed. The isolated service suite passed all four cases against PostgreSQL, GoTrue, PostgREST and LiveKit, covering PUN isolation, messages, two-party call state and SFU room removal, and atomic verification. Browser, hosted and physical validation remain separate gates.
