# Azure Speech integration progress

## Baseline

- V2 branch baseline: `988fad2537da9b5ea407803a1b65876c4d611f2d`.
- The owner verified two-device original audio and room controls. The current browser client expects a separately configured WebSocket worker.
- The checkout is current with the remote. The public configuration probe returned a proxy CONNECT 403. Azure and Vercel credentials are absent from the task shell. Production variable values were not read.
- Added the three recovery documents in this checkpoint. Next, implement a bounded, room-authorized Azure adapter without replacing the existing room or original-voice paths.

## Azure adapter and quota guard

- Baseline recovery checkpoint: `99b7424`.
- Added `azure-speech.mjs`, `speech-budget.mjs`, `api/azure.js`, `public/azure-client.js`, the Azure quota migration, and two test cases. Updated `server.mjs`, `public/app.js`, and npm manifests.
- The browser sends short voiced PCM segments to a room-authorized serverless endpoint. Azure credentials stay on the server. LiveKit relays captions and synthesis PCM in bounded packets. The previous worker is still supported when Azure is unconfigured.
- Eleven Node tests and the production build passed. Both migrations applied in local PostgreSQL. Anonymous quota RPC execution was denied; the service role successfully reserved and released a lease.
- Outstanding: real Azure inference, preview and production checks, account SKU/quota confirmation, and physical browser validation. No credentials or hosted permissions are present in the task shell.
- Next: run the two-browser transport regression, then apply only the new migration to the dedicated V2 Supabase project and verify a protected rollout on a public preview using the existing Azure settings.

## Single-use guest admission and rollout handoff

- Azure transport checkpoint: `3525406`.
- Updated `rooms.mjs`, `server.mjs`, the dashboard, and the browser and HTTP regression tests. Added `202611290003_single_use_invite.sql`. The new client opts in to single-use links. Old deployments can still use the prior room behavior during rollback.
- Local PostgreSQL verified a consumed invitation returns `gone` for new check and join calls, old-client compatibility remains, and the baseline RPC cannot be called directly by service_role.
- The application, Vercel API, and Azure quota migration are ready for preview verification. The hosted Azure resource, Vercel deployment and Supabase project could not be reached from this task shell. No remote migrations, preview promotion, or production changes were performed.
- Next: follow RESUME_TASK.md. Apply both V2 migrations, use the existing Azure and Vercel credentials securely, and run a real two-device preview before promotion.

## V2.1 baseline
- Starting at `4453deb`. Owner verified host English → guest Spanish in around 2–3 seconds; guest audio, captions and translated speech failed, with repeated guest reconnection.
- Read prior progress, recovery and test documents. Owner confirms both migrations and preview environment setup are already complete. Preview probe returned proxy CONNECT 403, so browser telemetry and hosted logs are unavailable here.
- Next: isolate call transport symptoms from speech processing, preserve the Azure quota guard, add diagnostics, then exercise both speaker roles independently.

## V2.1 media and latency checkpoint

- Investigation checkpoint: `e00fb78`. Confirmed code-level blockers: translated-only was the default, AudioContext interruption did not directly expose the recovery control, and Azure capture explicitly discards frames while translated audio is scheduled. The remote guest reconnection cause remains unverified without hosted diagnostics.
- Updated `public/app.js`, `public/index.html`, `public/styles.css`, and `public/azure-client.js` for original-audio continuity, subscription reattachment, gesture recovery, adaptive segmentation, visible busy/turn-taking status, and non-sensitive diagnostics.
- Updated `azure-speech.mjs` and `server.mjs` to relay incremental synthesis PCM and stop provider processing on disconnect. Kept the room, Origin and shared budget checks. No migration or infrastructure changes.
- Expanded Chromium and API regressions. All four role/language pairs passed with real LiveKit and injected speech. The guest led the test and the listener microphone was muted. Twelve API tests and build passed. See LATENCY_BENCHMARKS.md for local-only p50/p95.
- Next: deploy an isolated V2 preview of the latest commit using existing settings. Capture guest and host diagnostic snapshots at the point of failure, run real Azure under the existing F0 resource, and compare same-region/cold/warm numbers before promotion. Public preview and Azure control-plane access remain blocked from this task.

## V2.1 benchmark and fallback verification

- Media checkpoint: `16caddb`. Updated the benchmark and test reports and added an optional browser check for original-audio fallback on a controlled Azure HTTP 503.
- Matched eight-utterance baseline and V2.1 transport runs passed all four pairs. The local live Whisper/Bergamot/Kokoro worker and a separate 503 fallback run also passed. No paid infrastructure was activated.
- Preview, Vercel API, and Azure regional requests still returned proxy 403. Task-shell Azure and Vercel credentials were absent. The hosted reconnection cause, live Azure latency, F0 limits, mobile playback on actual devices and new preview remain unverified. Next action is the preview workflow in RESUME_TASK.md.

## Hosted diagnostics handoff

- Rechecked checkpoint `9e76daf`. Vercel preview/API, regional Azure and Microsoft Learn still returned proxy 403. No connected deployment tool or task-shell credentials were available.
- Added sent/received audio RTP counters to the collapsible diagnostics panel in `public/app.js`. The panel reads counters only while open, without exposing connection identifiers, endpoints or audio. Updated `tests/browser-smoke.mjs` to assert that both counters advance beyond zero on the guest.
- Twelve Node tests, the production build and all four Chromium role/language cases passed using real local LiveKit and injected inference. Hosted root cause and real Azure benchmarks remain pending.
- Next: create a public V2 preview of this commit and take two snapshots of both panels during guest-first speech, several seconds apart. See RESUME_TASK.md.

## V2.2 baseline
- Branched `feature/voicebridge-v2.2` from `61b6d0b`. The owner reports guest captions reach the host while original guest audio is silent. Captions and original RTP have separate paths.
- V2.1 couples partner spoken language to translation target and explicitly revokes the session on pagehide. The next checkpoint separates preferences, checks microphone audio before joining, and enables same-session recovery without weakening invitations.

## V2.2 media and recovery checkpoint
- Baseline checkpoint `987ad36`. GitHub returned 403 for the new branch. Continued locally and preserved the baseline branch.
- Implemented the microphone/speaker preflight and reuse of the verified track, direct attachment of subscribed original audio, independent spoken and listening preferences, recipient-language filtering, automatic translated-only playback, original-only and combined modes, and same-tab session recovery after reload. V2.1 ended or revoked membership on pagehide. That finding explains reload loss, while the physical one-way audio root cause remains open.
- Updated `public/`, `rooms.mjs`, `server.mjs`, and tests. New migration `202612010001_room_recovery.sql` opts V2.2 rooms into 60-minute invitations and a five-minute heartbeat lease. V2.1 keeps its previous policy.
- Thirteen Node tests, production build, and four Chromium speaker/recipient cases passed using actual local LiveKit and injected speech. The browser run covered silent preflight gating, distinct playback modes, simulated signal loss, same-session reload, invitation replay, and original fallback. Local PostgreSQL verified both lease policies and ACLs.
- Next: validate shaped-network transport and publish a recovery bundle. Hosted deployment still needs GitHub write access and a connected Vercel project.

## V2.2 network checkpoint

- Media checkpoint `f95a45f`. Added bounded gzip PCM for the speech HTTP path, receiver-language filtering for the local worker, refreshed the membership lease before resuming, and fixed invitation checks on same-document hash navigation. Added shaped network runs and original-track capture for fixture-only tests.
- Fourteen Node tests and build passed. Shaped Chromium guest connected in 1.99 s, both original paths decoded controlled speech, and compressed mock translation reduced guest-origin first playback by about 0.7 s in the two-sample comparison. No physical WAN, real Azure or TURN result is claimed.
- GitHub write access and hosted Vercel/Azure remain blocked. Deliver a verified incremental Git bundle and keep V2.1 and production intact. Next actions are in RESUME_TASK.md.
