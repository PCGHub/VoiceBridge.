# VoiceBridge powered by NetBridge

One customer application, one account, one PUN, one authoritative VoiceBridge call lifecycle. NetBridge is internal connectivity intelligence, not a second customer application.

## First increment
Reuse the pinned NetBridge connectivity policy in the existing V3 browser media controller. Existing VoiceBridge authentication, call admission, translation and signaling remain authoritative. SDK quality categories map to policy categories; no fabricated measurement is displayed. Preserve the 16 kbps ceiling and existing debounce, reduce poor-quality audio to 10 kbps, cancel pending changes on reconnect. No new dependencies, credentials, database writes or carrier requests. No sponsorship activation.

## Gates
Unit tests, existing V3 regression suite and build; then protected preview and physical two-device normal/multilingual calls, poor network, recovery and intelligibility. Future integration: verified reachability, consent-bound sponsorship simulation, single lifecycle cleanup and private operations. Standalone NetBridge rollout remains on hold. Never treat connectivity advice as proof of carrier service or data delivery.
