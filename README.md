# PCGH VoiceBridge

Two people join a browser call with an invitation link and speak English or Spanish. LiveKit carries microphone audio between the browsers. Each browser recognizes its user's speech, VoiceBridge translates finalized phrases with Apertium, and the other browser shows a subtitle and can read the translation aloud with a synthetic system voice.

## Use the app

1. Open VoiceBridge in a current desktop Chrome with a microphone. Create a call, set the language you speak, and give the invitation link to one person.
2. Both callers choose their own spoken language, review microphone and speech recognition consent, then grant microphone permission.
3. Mute your microphone or hang up any time. Use the call controls to choose whether to hear original audio, translated speech, or both.

Anyone holding the invitation can try to join. Share it privately. The link contains a randomly generated room name, and LiveKit limits each room to two connected participants. The app does not store call recordings or transcripts. Browser speech recognition may send audio to the browser vendor. Finalized text travels to the translation service and to the other caller. LiveKit transports encrypted WebRTC media to its server, which forwards it to the other browser. Voice cloning is unavailable in this preview.

## Run locally

You need Node.js 22+, Python 3, Docker for LiveKit, and a working microphone. On Debian, install `apertium` and `apertium-eng-spa` for the translator. The included Dockerfile is an alternative to installing those packages on the host.

```sh
npm ci

docker run -d --name voicebridge-livekit --network host \
  -e 'LIVEKIT_CONFIG={rtc: {enable_loopback_candidate: true}}' \
  livekit/livekit-server:v1.13.11 --dev --bind 127.0.0.1 --node-ip 127.0.0.1

LIVEKIT_URL=ws://127.0.0.1:7880 LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret \
  bash start.sh
```

The app runs on localhost port 3000. Linux Docker host networking and the LiveKit development credentials in this example are for loopback testing. To test across networks, use the hosted setup below.

If you prefer running Apertium in Docker, keep the same LiveKit container and replace the `bash start.sh` command with this setup:

```sh
docker build -t voicebridge-translator .
export TRANSLATION_API_KEY="$(node -p "require('node:crypto').randomBytes(32).toString('base64url')")"
docker run -d --name voicebridge-translator -p 127.0.0.1:8766:8766 \
  -e TRANSLATION_API_KEY voicebridge-translator
PORT=3000 LIVEKIT_URL=ws://127.0.0.1:7880 LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret npm start
```

Use `npm test` for the HTTP tests and `npm run build` for the Vercel bundle. Run the browser test with the app, LiveKit, and Apertium already running and Chromium installed:

```sh
npm install --no-save --package-lock=false playwright-core@1.58.2
CHROMIUM_PATH="$(command -v chromium)" node tests/browser-smoke.mjs
```

The browser test uses real WebRTC and real translations, with deterministic speech-recognition input and speech-synthesis observation.

## Deploy a public preview

Use a Vercel project for the website and API routes, a LiveKit Cloud project for the calls, and a reachable HTTPS host for Apertium. The [Vercel configuration](vercel.json) builds the static site and same-origin functions. The [Render blueprint](render.yaml) describes a free Docker web service that runs only the translation adapter. An existing host running the same Dockerfile also works.

1. Create a LiveKit project and obtain its secure WebSocket URL and server API credentials.
2. Deploy the translator with the Render blueprint or another Docker host. Configure a strong `TRANSLATION_API_KEY` in that service's secret settings. Render's blueprint generates one. Open the service's `/health` endpoint and confirm it returns `{"ok": true}`.
3. Import this repository and branch into Vercel. Add the following variables for the deployment, keeping all secrets server-side.

   | Variable | Value |
   | --- | --- |
   | `LIVEKIT_URL` | LiveKit `wss://` server URL |
   | `LIVEKIT_API_KEY` | LiveKit server key |
   | `LIVEKIT_API_SECRET` | LiveKit server secret |
   | `TRANSLATION_URL` | Translator HTTPS base URL |
   | `TRANSLATION_API_KEY` | Translator's matching Bearer secret |
   | `PUBLIC_ORIGIN` | Optional canonical public site origin if the proxy rewrites the request host |

4. Deploy to an unauthenticated public domain. If the project applies Deployment Protection to preview URLs, use a dedicated public project domain or adjust protection for that deployment. Open the site on two devices without a Vercel session and verify microphone permissions, invitation joining, subtitles, and translated playback in both directions.

The app has no per-translation API fee. Hosting can cost $0 within applicable free-tier terms and quotas. Verify that your deployment qualifies for Vercel Hobby. LiveKit calls use plan minutes and bandwidth, and a free Render instance may sleep between calls. Open its health endpoint to wake it before a demonstration. No GPU is needed for this baseline.

## Scope

Translations arrive at phrase boundaries. Accuracy varies with the browser recognizer, the microphone, and Apertium's language pair. A browser without speech recognition can still carry call audio and receive translated captions. Language options are server-configured. Adding a language also requires recognition settings and installed translation modes for the supported directions. Cross-device operation depends on the deployed LiveKit endpoint and each network's WebRTC access.

See the [upstream and license review](docs/UPSTREAM.md) for the REA inspection and integration choices.
