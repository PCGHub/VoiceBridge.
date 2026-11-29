# VoiceBridge 2.0 deployment

The Azure rollout uses the existing Vercel, LiveKit and Supabase services without a dedicated speech worker. For the Azure-specific configuration, migrations and acceptance checks, see [the rollout handoff](RESUME_TASK.md). The separate CPU speech deployment below remains available as an alternative.

V2 is isolated on `feature/voicebridge-v2`. Use a separate Vercel project or branch deployment and keep its public origin, rooms database, and secrets separate from V1. The existing Render Apertium service can be reused as an authenticated fallback. V2 requires an always-on speech service and a Bergamot companion for neural translation. Both run on CPU without a per-request API fee.

## Local launch

Use Linux, Node.js 22.13 or newer, Python 3.12, eSpeak NG, and Docker. Install the application and neural dependencies, then start a local LiveKit with automatic room creation disabled. The development key and secret below only apply to loopback testing.

```sh
npm ci
npm --prefix neural ci --ignore-scripts
docker run --rm -d --name voicebridge-v2-livekit --network host \
  -e LIVEKIT_CONFIG="$(cat infra/livekit.local.yaml)" \
  livekit/livekit-server:v1.13.11 --dev
npm --prefix neural start
```

In another shell, prepare the pinned speech models and start the application and worker with the same shared key.

```sh
python3 -m venv speech/.venv
speech/.venv/bin/pip install -r speech/requirements.txt
speech/.venv/bin/python speech/setup_models.py speech/models --whisper base

export SPEECH_TOKEN_SECRET="$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")"
export LIVEKIT_URL=ws://127.0.0.1:7890
export LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret LIVEKIT_STRICT_ADMISSION=1
export SPEECH_WS_URL=ws://127.0.0.1:8777/speech
export PUBLIC_ORIGIN=http://127.0.0.1:3101
HOST=127.0.0.1 PORT=3101 npm start &

SPEECH_AUTHORIZE_URL=http://127.0.0.1:3101/api/speech \
  SPEECH_ALLOWED_ORIGIN=http://127.0.0.1:3101 \
  NEURAL_TRANSLATION_URL=http://127.0.0.1:8771 SPEECH_WHISPER_MODEL=base \
  speech/.venv/bin/python speech/server.py
```

Open the app at `http://127.0.0.1:3101` for local testing. The local Node server stores its room state in `.voicebridge/rooms.sqlite`. Set `ROOM_DATABASE_PATH` if you need a separate file. TLS is required for microphone access on ordinary deployment hostnames.

## Hosted services and environment

1. Apply [the room lifecycle migration](../supabase/migrations/202611290001_room_lifecycle.sql) to the V2 Supabase project. The RPC operates on a private schema. Only the server’s service-role key can call it.
2. Provision LiveKit with explicit room creation. A self-host instance must set `room.auto_create: false`. Use a dedicated key and keep room creation within VoiceBridge. A hosted LiveKit project must independently pass the raw JWT replay test before strict admission can be claimed.
3. Deploy the speech worker and Bergamot companion behind HTTPS. Build the worker from the repository root with `docker build -f speech/Dockerfile .`. The worker serves WSS at `/speech`; expose `/health` for readiness. The companion is deployed with [neural/Dockerfile](../neural/Dockerfile) using `neural/` as the build context. Use a private service address where possible. Do not place model assets or audio processing in Vercel functions.
4. Import the V2 branch into Vercel. Set the server variables below and publish on a dedicated unauthenticated guest domain. Check Deployment Protection from a private browser without a Vercel session. Configure the worker with that exact origin.
5. Schedule an authenticated `GET /api/maintenance` about once a minute to clean up expired room leases without browser traffic. Use an existing scheduler with a secret Authorization header. Confirm plan limits before enabling a paid feature. The local Node server sweeps on its own every 30 seconds.

| Service | Required configuration |
| --- | --- |
| Vercel app | `PUBLIC_ORIGIN`, `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SPEECH_WS_URL`, `SPEECH_TOKEN_SECRET`, `CRON_SECRET` for the scheduler |
| LiveKit strict admission | `room.auto_create: false` on the verified provider, then `LIVEKIT_STRICT_ADMISSION=1` on the app |
| Speech worker | `SPEECH_TOKEN_SECRET` matching the app, `SPEECH_ALLOWED_ORIGIN` set to the public site origin, `SPEECH_AUTHORIZE_URL` set to the app’s `/api/speech`, `NEURAL_TRANSLATION_URL`, and `NEURAL_TRANSLATION_API_KEY` for an externally bound companion |
| Bergamot service | `NEURAL_TRANSLATION_API_KEY` matching the worker, at least 32 characters for external binding. Optional standalone `NEURAL_HOST`, `NEURAL_PORT` |
| Optional Apertium fallback | `TRANSLATION_URL` and `TRANSLATION_API_KEY` on the speech worker, using the existing Apertium service |
| Optional standalone app | `ROOM_DATABASE_PATH`, `HOST`, `PORT` |

Keep credentials in server secret settings. Use random secrets of at least 32 bytes for `SPEECH_TOKEN_SECRET` and `CRON_SECRET`. Public browsers only receive room-scoped, expiring join and worker tokens. `ENABLE_LEGACY_TEXT_TRANSLATION=1` is an opt-in compatibility setting for the V1 text endpoint.

## Security and capacity

A new room creates a random invitation with a 30-minute join window. An application session heartbeat renews a 75-second lease. A host can end immediately, and expired leases are swept. Ended rooms are persisted as ended and the API rejects old invitations and sessions. Provider room deletion is retried if cleanup fails. Strict LiveKit settings prevent a previously issued JWT from recreating a deleted room. A raw LiveKit JWT can remain usable against an existing room until expiry when the provider lacks participant token revocation. Do not treat default LiveKit Cloud behavior as strict without testing the specific project.

Original voice uses LiveKit and translation audio uses the worker’s authenticated WebSocket. The worker supports a two-person room on one instance. Keep it to one replica unless you add cross-instance routing. Captions and audio are processed in memory. Keep service access and diagnostic logs free of media, transcript bodies, and credentials.

## Cost and compatibility

No paid service is enabled by this repository. Vercel, Supabase, and LiveKit free plans may be sufficient for eligible usage. Model inference requires memory and continuous CPU availability. The tested Bergamot process used about 793 MiB RSS after warmup. Provision at least 1 GiB for it and measure worker memory, cold start, platform idle timeouts, and concurrency on the chosen host. Free Render instances can sleep and their memory ceiling may be too low for the speech or neural models. Use existing capacity or seek approval before choosing a paid tier.

The web client uses WebRTC, AudioWorklet or the browser’s compatible capture fallback, and Web Audio playback. System speaker selection is available where the browser exposes output routing; mobile Safari and browsers with restricted device APIs use system routing. Use headphones if the speaker audio is audible to the microphone. Whisper language detection is most reliable on clear utterances; select a language manually for short or ambiguous speech. Translation and synthesized audio arrive in phrases, with latency affected by speech pauses, inference, and network conditions.

## Verification

```sh
npm test
npm run build
```

The [browser smoke test](../tests/browser-smoke.mjs) runs two callers through LiveKit and real speech inference using spoken WAV fixtures. It checks original captions, translated captions, audible-sized PCM output, reconnection, and room lifecycle. See the test file for required fixture and browser variables. For production acceptance, repeat with two devices on separate networks, real microphones and speakers, a mobile browser, and no Vercel session. Reuse a still-unexpired raw provider JWT after room closure to verify strict admission.

### Measured results

The final loopback Chromium run used real LiveKit RTP, Whisper Base, Bergamot, and Kokoro. Two prerecorded spoken WAV fixtures drove the microphone pipeline, with two runs per direction. The timer started at the end of the input waveform.

| Direction | Peer translated captions | First non-silent PCM scheduled on the peer |
| --- | --- | --- |
| English to Spanish, manual recognition | 649–1,084 ms | 3,488–3,798 ms |
| Spanish to English, automatic detection | 837–865 ms | 3,945–4,103 ms |

Nine Node tests passed. Local PostgreSQL verified restricted RPC access and concurrent capacity. Strict local LiveKit rejected a still-unexpired provider token after room deletion. Firefox ESR passed an independent dashboard, microphone API, and expired-link smoke check. WebKitGTK rendered the dashboard and exposed AudioWorklet, but the available runner lacked working WebRTC. Physical devices, hosted guest access, and the full browser matrix remain to be verified.
