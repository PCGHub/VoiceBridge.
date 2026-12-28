# Ordinary voice performance review

Translation is deliberately out of scope. On December 26, a physical mobile call reported 10,822 ms from local media setup to playback; the signaling connection was 7,503 ms of the 8,167 ms room join. Credential acquisition was 1,489 ms, microphone capture was 749 ms in parallel, and subscription-to-playback was 113 ms. Packet loss was 0.8%, RTT 157 ms, receive buffer 736 ms, and audio RTP payload 0.134 MB/minute. These values are one device's sample, not a measured end-to-end delay or total mobile data use.

## This change

- Warm the configured public RTC origin with one bounded credential-free HEAD early in ordinary calling. This can warm DNS and TLS; it does not connect a participant or provision a room, and it never delays calling if the probe fails. Rate-limit to one attempt per 45 seconds and reset on sign-out, offline and page exit.
- Report the prewarm status, time from signaling to room join, and credential authorization/admission/provisioning/recheck durations separately. The media endpoint still verifies membership and accepted state both before provisioning and again before returning a short-lived microphone-only token.
- Retain codec and bitrate settings, room capacity enforcement, lease renewal, cancellation and account boundaries. No financial or translation feature is enabled.

## Acceptance (not yet passed on a physical device)

Use two distinct approved test accounts, one PC and one Android phone, on a dedicated media-enabled **test** Preview. Do not use a simulation-only Preview for audio, do not modify customer databases, and do not trigger live spending.

Run five ordinary calls in each direction on good Wi-Fi, then mobile data. Compare cold and warm setup, separately recording accept-to-first-audible speech, local setup-to-playback, credentials, signaling and post-signal time. Record drops, RTP payload, device-measured total traffic, RTT, packet loss and jitter-buffer delay. Verify speech both ways and recovery after a Wi-Fi/mobile switch. Target median accept-to-first-audible speech of <= 3 seconds on good connections, without sacrificing call reliability or low-data behavior. Report p95 when enough samples exist; do not treat the browser playing event as human-audible confirmation.

If initial signaling remains slow after warmup, compare RTC region selection, DNS/TLS and WebSocket route behavior on Nigerian networks before choosing another provider. A controlled Agora RTC A/B test is the preferred managed alternative; no account provisioning, payment or provider switch is authorized by this change.

## Isolated hosted voice trial (December 28)

The dedicated LiveKit Build project is `p_3fyg5k6hpvl` (separate from the two existing PCGH projects). It shares the owner's free quota, with explicit authorization for at most 100 participant-minutes. Do not run an open-ended trial. The project has no agents and automatic room creation is disabled. The provider's explicit two-participant room, two still-valid microphone JWTs, both revocations and room deletion were verified over its HTTPS API: both validation responses 200 before revocation, 401 after revocation and 401 after deletion; zero rooms remained. No actual connections were made during this security probe.

Use only the review branch and dedicated Supabase project. Store credentials as branch-scoped server secrets. The special project fails closed without `VOICE_ACCEPTANCE_ONLY=1`, `VOICE_ACCEPTANCE_USERS` (two synthetic account UUIDs), `VOICE_ACCEPTANCE_START` and `VOICE_ACCEPTANCE_END` (ISO 8601 timestamps; at most 20 minutes). The preview must use the isolated Supabase origin and must not enable multilingual calling or sponsorship simulation. Legacy room/media APIs are disabled for the special provider. The two approved accounts are the only permitted media participants; the test client also stops at the deadline. This is a supervised trial, not an independent billing cap offered by LiveKit. Run `scripts/voice-acceptance-watchdog.mjs` against the dedicated project, before opening the trial; monitor remaining quota, terminate rooms and revoke tokens at cutoff, and verify zero rooms and $0 invoice before reporting completion. Start with brief calls and stop well short of the shared limit. If supervision cannot be guaranteed, keep media disabled.
