# VoiceBridge V3 physical acceptance

Use the restricted V3 preview and two independent browser profiles on a phone and computer. Grant preview access to the designated participants without exposing service credentials.

1. Register two accounts and complete the verification email. Sign in, copy both distinct PUNs, reload, then sign out and back in. Confirm the same PUN is retained. Test password recovery with an authorized email and confirm the redirect stays on the preview.
2. Dial one account from the other, including a country-code alias. Observe the incoming screen and ringtone with an open foreground tab. Decline once, cancel once, and allow one call to ring out. Verify corresponding history.
3. Place another call. Allow microphone access, check two-way original voice, mute each side, and hang up from each side. Attempt a simultaneous call from an independent account. Verify it cannot take either busy participant.
4. While talking, turn Wi-Fi off and back on, then repeat with mobile data. Record reconnect timing and audio gaps. Reload inside the active call, recover with the same account, and verify no duplicate call is created. Compare usage before and after a measured ten-minute call.
5. Exchange messages in both directions and try an invalid PUN. Check each account sees only what it is entitled to see. Use an authorized internal issuer test process to send a verification code, then test valid, wrong-purpose, expired and replayed consumption.
6. In a preview where direct multilingual has been enabled, test English→Spanish and Spanish→English in both roles. Verify captions, translated-only playback, original mode, combined mode, and original fallback. Test `/` and the V2.2 invitation flow separately.
7. Confirm anonymous and third-party OAuth tokens cannot access private APIs or rows. Public Sign in with PCGH stays unavailable until its own hosted gate passes.
8. Repeat the foreground checks on available phone and desktop browsers. Record browser versions, networks, whether the tab was visible, and whether faults involved signaling, packets, or device playback. Use deliberate test phrases with permission and avoid recording personal speech or credentials.
