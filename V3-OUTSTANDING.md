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
