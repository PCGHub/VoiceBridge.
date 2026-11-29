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
