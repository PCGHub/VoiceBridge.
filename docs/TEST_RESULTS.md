# Azure Speech verification

The owner confirmed original audio, invitation joining and device controls on two devices. Live Azure and deployment validation are pending. The task shell's request to the Vercel domain returned a CONNECT 403, and Azure and Vercel credentials were absent from that shell.

## Local Azure adapter checks

- `npm test` passed 11 tests. The new endpoint cases use an injected provider and cover missing or invalid membership, cross-origin traffic, oversized audio, wrong voice language, capacity/quota refusal, event order, and rejection after room termination.
- `npm run build` passed. The local PostgreSQL migration test confirmed the quota RPC is unavailable to anon, available to service_role, and serializes leases.
- Azure service inference, physical-device measurements, Azure quota exhaustion, and deployed preview tests have not run. No Azure latency or verified provider-quota numbers are reported.

## Transport and invitation regression

- Two Chromium contexts used actual local LiveKit RTP and streamed PCM microphone fixtures through the Azure HTTP client. The service adapter was injected with deterministic text and a generated tone. The run passed caption and PCM relay in both directions, mobile viewport, microphone consent, mute/unmute, controlled signal loss/reconnect, third-participant rejection, departed-session rejection, single-use invitation rejection, and room termination. This is a transport test. Its timing does not measure Azure recognition, translation or synthesis.
- Local PostgreSQL verified the single-use wrapper denied previous-invite check and join for the new app and preserved old-app behavior for rollback. The service role could not directly call the previous RPC.
- Eleven final Node tests, the production build, and `npm audit --omit=dev` passed. The audit reported 0 vulnerabilities.
- Production URL and Vercel API requests received proxy CONNECT 403. Azure regional STT and Microsoft Learn requests also returned 403. The shell had no Azure or Vercel credentials. Hosted tests, real provider quotas and latency, and Edge/Firefox/Safari/Android/iPhone Azure compatibility remain unverified.

## V2.1 regression

- Twelve Node tests and the production build passed. The new HTTP test received first PCM before synthesis finished, rejected an overlapping request, and released the lease after abort.
- Two Chromium contexts passed all four role/language combinations, guest first and then alternating, with the listening microphone muted. The run covered actual LiveKit RTP and transport, diagnostics publication/subscription, mobile viewport, simulated signaling reconnect, invite replay, capacity and termination.
- Speech results and tone were injected. Real Azure, deployed guest audio recovery, Edge, Firefox, native Safari/Android/iPhone, official F0 limits and regional performance are pending. No production deployment or paid services were activated.

- A separately initialized current local app and real Whisper/Bergamot/Kokoro worker passed all four role/language combinations and LiveKit lifecycle checks. These results verify the local-engine fallback and are independent of Azure. An attempt to reuse the earlier local V2 server failed at module loading because it predated the Azure asset route; a fresh app instance resolved that setup issue.
- At the baseline Git checkout, the same injected-provider harness passed all four pairs. The hosted guest failure could not be reproduced on localhost. See LATENCY_BENCHMARKS.md for the controlled before/after measurements.
- The current Azure transport harness also passed with a controlled HTTP 503 on the guest. The guest switched to original audio and bidirectional LiveKit RTP continued.

- Follow-up Chromium regression passed all four role/language pairs with actual LiveKit and injected inference. The guest diagnostics displayed positive outbound and inbound audio RTP packet counters. The suite and production build passed again.
