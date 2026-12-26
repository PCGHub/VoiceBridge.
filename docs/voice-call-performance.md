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
