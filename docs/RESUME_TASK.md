# Resume Azure Speech integration

Use `feature/voicebridge-v2` in PCGHub/VoiceBridge. Baseline is `988fad2`. Read IMPLEMENTATION_PROGRESS.md and TEST_RESULTS.md before changing code. Keep V1 and other projects untouched. The dedicated V2 production domain is https://pcgh-voicebridge-v2.vercel.app. Verify preview before production and keep the previous deployment for rollback. Never put credentials in source, logs or these notes.

## Current approach

`/api/azure` is a Vercel request/response endpoint, not a WebSocket server. It checks the existing room session and Origin, reserves a shared lease in Supabase, calls Azure Speech SDK recognition/translation and synthesis, and emits NDJSON. The browser captures voiced PCM segments and relays captions and audio to the admitted LiveKit peer. SDK credentials never enter a browser response. Read the files in IMPLEMENTATION_PROGRESS.md.

1. Run `npm ci --ignore-scripts && npm test && npm run build`.
2. Use the dedicated existing V2 environments. Verify presence of Azure Speech and existing room variables in Vercel without displaying values. Confirm the existing Azure resource is F0 and check its current quota. A regional endpoint is derived from `AZURE_SPEECH_REGION`; `AZURE_SPEECH_ENDPOINT` is not used by this adapter.
3. Apply `202611290002_azure_speech_budget.sql` and `202611290003_single_use_invite.sql` in `supabase/migrations/` to V2 Supabase in order. Confirm the new RPC is service-role only.
4. Create a separate V2 preview for the branch. Configure its origin without changing production settings. Through two independent sessions, feed actual English and Spanish into the microphone, verify partial and final captions and audible translated speech, and measure from end of utterance to captions and audio. Test mute, connection interruption, joined/ended-room authorization and original-audio fallback. Use an incognito session without Vercel login.
5. Promote only after those checks pass. Record the current deployment identifier before promotion and verify the permanent V2 domain afterwards. If blocked, preserve the working call deployment and record the failure here.

## Known edge cases

The app-level ceiling reserves 400 synthesis characters per admitted phrase as a conservative upper bound. The shared lease permits one Azure request pipeline at a time. The deployment must use a dedicated F0 resource to make app accounting meaningful. Verify provider limits through Azure because the official documentation endpoint returned 403 in the task network. The new app opts into single-use guest admission. A transient LiveKit reconnect continues with the already admitted session. The migration preserves old-client behavior for rollback. The Azure dashboard voice test plays the existing local language sample, and the glossary remains limited to the local worker.

## V2.1 continuation

The owner confirmed both Azure-era migrations and the existing preview variables are already in place. No new migrations are required for V2.1. Deploy the branch commit to an isolated VoiceBridge V2 preview with the existing Azure F0, LiveKit and Supabase bindings and its exact PUBLIC_ORIGIN. Keep the preview public. Reproduce with the guest speaking first and host mic muted. Open Technical diagnostics on both devices and record publication, subscription, microphone activity, AudioContext, LiveKit state, request stage, error code and reconnects. Compare Vercel and LiveKit diagnostics using timestamps and role. Never collect transcripts, audio or credentials for this investigation without authorization. Complete all four role/language pairs and record onset/end p50 and p95 before production promotion.

For the latest build, record the guest's **Audio RTP packets sent** and the host's **Audio RTP packets received** several seconds apart during guest speech. Frozen counters help isolate the media path. If both advance, compare original playback, source activity, speech request status and context state. Counters can advance for silence, so compare them with microphone activity and audible playback. Include UTC timestamps for matching hosted logs.

## V2.2 continuation

Recover work on `feature/voicebridge-v2.2` from the supplied Git bundle if GitHub still denies the push. Fetch its branch with `git fetch /path/to/voicebridge-v2.2.bundle refs/heads/feature/voicebridge-v2.2:refs/heads/feature/voicebridge-v2.2` from a checkout containing baseline `61b6d0b`. Inspect and check out the branch, then push it once access is restored. Apply migration `202612010001_room_recovery.sql` in the approved V2 preview database before deploying. Older app revisions continue using the original timing policy. Reuse existing free-tier bindings. Do not promote to production. In the public preview, verify original audio in isolation first, then all language combinations with real Azure. Use two physical devices and collect RTP counters alongside actual playback.
