# VoiceBridge V3 — pre-production backlog

Baseline: cf08e1f. Keep this list open for additions. Do not promote to production until outstanding items are resolved or explicitly deferred by the owner. Preview only.

- [ ] Closed-app message notifications and incoming call ringing; verify supported browser/PWA behavior.
- [ ] End-to-end message encryption design, implementation and independent verification.
- [ ] Weak-network speech intelligibility, reconnection and measured total data consumption.
- [ ] Azure multilingual activation only after tier, budget and bidirectional device tests are verified.
- [ ] PCGH Identity OAuth activation, consent, revocation and external-client isolation tests.
- [ ] Final cross-device, browser, API abuse and comprehensive security testing.
- [ ] Cross-device contacts/profile synchronization and durable message delivery/read state verification.
- [ ] Outgoing call progress and ringback: distinguish Calling from Ringing using authenticated recipient-device acknowledgment scoped to the current call. Do not treat server dial acceptance or push dispatch as proof of ringing. Play repeating audible ringback approximately every second after acknowledgment; stop on acceptance, rejection, cancellation, timeout, disconnect or termination. Provide distinct busy/unavailable feedback. Test two devices, repeated calls, mute/audio permissions, stale acknowledgments and race conditions.

## Verified baseline
GitHub workflow 47344107722 passed automated tests, build and production dependency audit at high severity threshold. Preview deployment dpl_QRBEVtSKXbyqx46zQA6vxomTQDY4 was READY. These do not establish production readiness.

## Ringback acceptance

The baseline API accepted the recipient's `ring_ack` action, but a database created from the checked-in migration chain returned HTTP 400 because its RPC did not recognize the action. The revised RPC lived under `docs/` and was absent from migration history. The preview database must have `202612040001_v3_recipient_ring_ack.sql` applied before hosted acceptance. Review migration history and use the existing Supabase deployment process. Vercel's app build does not apply PostgreSQL migrations.

Keep the ringback item open until two physical devices confirm the caller's Calling → Ringing transition, audible 250 ms beeps separated by one second of silence, and tone cutoff for answer, decline, cancel, disconnect and expiry. Include Android Chrome and iOS Safari where available. Keep multilingual calling and OAuth outside this test.

## Web Push preview gate

The branch contains an authenticated, private Web Push device registry and transactional outbox for call, missed-call and message alerts. Notification preferences and actions run through the existing service worker and dashboard. Keep the closed-app notifications item open until preview-scoped configuration, the scheduled retry and missed-call drain, hosted delivery and physical devices pass. Run the activation and acceptance steps in [V3 Web Push](docs/V3-WEB-PUSH.md).
