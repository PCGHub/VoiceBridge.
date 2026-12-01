# V2.1 latency

The owner observed approximately 2–3 seconds on the working direction at commit 4453deb. The timing definition, raw samples, median and p95 were not recorded. This is a physical-device estimate.

Compare onset and end-of-speech to first peer original caption, final translated caption and first scheduled non-silent translated PCM. Use repeated samples per role and language, separate cold from warm runs, and report p50 and p95. Scheduled playback is distinct from audible playback. Mock service timings describe local transport only.

## Loopback Chromium transport run

Two Chromium contexts, real local LiveKit, voiced WAV fixtures, two samples per direction/role (eight total). The injected provider returned predetermined text and a tone. Threshold crossings in the source WAV estimate onset and speech end.

| Peer event | Onset p50 / p95 | Speech end p50 / p95 |
| --- | ---: | ---: |
| Original caption | 2793 / 2847 ms | 296 / 318 ms |
| Translated caption | 2794 / 2850 ms | 302 / 321 ms |
| First translated PCM scheduled | 2856 / 2911 ms | 363 / 382 ms |

These values exclude real Azure processing, WAN latency and Vercel cold starts. They are not comparable to the owner’s approximate 2–3 second figure and do not establish an Azure speedup. A separate HTTP regression held synthesis open and verified that the first PCM packet had already arrived. Recognition remains short-phrase based. TTS now forwards the SDK's incremental synthesis callbacks.

## Hosted comparison

Repeat the browser suite with a real provider and collect cold and warm runs separately. Record original RTP one-way latency on synchronized endpoints if available. Compare the current function region with a Frankfurt preview only if the existing plan exposes that region; leave production defaults unchanged until two-device results from Nigeria are available. A closer region may cut round trips to Azure Europe and Supabase but may increase browser RTT; the local run cannot determine that tradeoff. Keep one Azure pipeline pending confirmation of the actual resource's F0 concurrency and allowances.

## Matched loopback baseline

Commit `4453deb` ran through the same eight-utterance Chromium harness with the injected provider and real LiveKit. Both revisions passed all four directions in this setup.

| Peer event | Baseline onset p50 / p95 | V2.1 onset p50 / p95 | Baseline end p50 / p95 | V2.1 end p50 / p95 |
| --- | ---: | ---: | ---: | ---: |
| Original caption | 2864 / 2939 ms | 2793 / 2847 ms | 378 / 410 ms | 296 / 318 ms |
| Translated caption | 2865 / 2941 ms | 2794 / 2850 ms | 379 / 412 ms | 302 / 321 ms |
| First PCM scheduled | 2930 / 3003 ms | 2856 / 2911 ms | 442 / 474 ms | 363 / 382 ms |

The local results estimate endpointing and transport only. An onset-to-audio goal shorter than the input phrase requires recognition or speech translation before the phrase ends; forwarding earlier TTS chunks alone cannot reach it.

The application limit remains one active Azure pipeline, 14,400 reserved audio seconds and 400,000 reserved synthesis characters per UTC month. It does not account for other applications sharing the resource or establish the Azure F0 quota.

## Real local-provider fallback

The latest UI and browser harness also passed all four pairs using local Whisper Base, Bergamot and Kokoro with real LiveKit and spoken WAV input (four samples). This is an independent fallback-engine result.

| Peer event | Onset p50 / p95 | Speech end p50 / p95 |
| --- | ---: | ---: |
| Original caption | 3505 / 3895 ms | 1013 / 1366 ms |
| Translated caption | 3505 / 3895 ms | 1013 / 1366 ms |
| First translated PCM scheduled | 6230 / 7039 ms | 3738 / 4510 ms |

## V2.2 reliability and network runs

Headless Chromium, actual local LiveKit, and controlled spoken fixtures. The Azure HTTP path used an injected recognizer and a generated tone. Connection timing starts after microphone verification at the Join click. Original audio ends at decoded sample arrival, before hardware output. Each profile has two original-audio samples and four translation samples.

| Condition | Host / guest join | Original onset to decoded audio (ES / EN) | First translated PCM after speech end p50 / p95 |
| --- | ---: | ---: | ---: |
| V2.2 loopback, raw PCM | 338 / 403 ms | 58 / 56 ms | 365 / 388 ms |
| V2.2 shaped guest, raw PCM | 427 / 2030 ms | 57 / 54 ms | 1775 / 3281 ms |
| V2.2 shaped guest, gzip PCM | 356 / 1994 ms | 57 / 52 ms | 1406 / 2608 ms |

The shaped Chromium guest used 120 ms HTTP latency, 600 kb/s down, 384 kb/s up, 8% configured WebRTC packet loss, a 32-packet queue, and packet reordering. There was no independent WAN jitter source or forced TURN relay. Shaped guest-origin translation median moved from 3230 ms to 2523 ms after speech end in these small runs. Clean-loopback V2.1 first PCM was 363 / 382 ms, broadly similar to V2.2. These comparisons exclude real Azure inference and cannot establish a hosted speed target.

The non-compressed shaped run captured both decoded original tracks. With local Whisper Base, the two received fixtures had zero word edits against the same recognizer's source-fixture transcripts (16 total words). This is an automated proxy on two short samples. A human intelligibility score and a reliable 85% threshold on production networks remain unverified. Adaptive bitrate, jitter buffering, and relay behaviour depend on browser and LiveKit configuration.

The separate real local worker run joined in 360 ms host / 394 ms guest. Across four samples, first translated PCM was 6636 / 6820 ms p50/p95 from onset and 4144 / 4291 ms from speech end. This run used Whisper Base, Bergamot and Kokoro and is not directly comparable with the injected-provider rows.
