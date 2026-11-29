# Upstream assessment

| Project | What applies to VoiceBridge | Licensing and integration decision |
| --- | --- | --- |
| [open-realtime-translate](https://github.com/JacobLinCool/open-realtime-translate) | Separates speech recognition, translation, and synthesis behind a realtime WebSocket/WebRTC protocol. Its CPU path uses Whisper, TranslateGemma, and Supertonic. Qwen3-TTS provides an accelerated voice-cloning option. | The archive at `3bbf77c93d19279fbdbf1e61be0a15bd4f72a99a` had no project license file. The README identifies separate model terms, including Gemma and OpenRAIL-M. Keep the adapter design as a reference and avoid copying its source or redistributing its models. |
| [zen-translator](https://github.com/zenlm/zen-translator) | The public repository page, README, and license requests returned 404. Git access could not be established. | Source, license, and functionality remain unverified. Excluded from integration. |
| [StreamSpeech](https://github.com/ictnlp/StreamSpeech) | Demonstrates simultaneous transcription, translation, and speech output with intermediate captions. Published checkpoint directions are French, Spanish, and German into English. Its documented setup uses Python 3.10, PyTorch 2.0.1, fairseq, and SimulEval. | The project's code license is MIT. The published checkpoint list does not cover English to Spanish. Separate checkpoint terms were unverified and the model host was blocked by this environment. Excluded from the preview. |
| [LiveKit Agents](https://github.com/livekit/agents) | Provides realtime programmable room participants, provider adapters, WebRTC clients, and a data channel. Useful if VoiceBridge later needs server-side participants or larger rooms. | Apache-2.0. A LiveKit deployment would add a media server and agent workers. The two-person preview uses browser WebRTC with a small signaling server. |
| [Hermes Live Translator](https://github.com/WestWaters/hermes-live-translator) | Demonstrates a local speech pipeline, captions, synthetic fallback, and optional cloned voices. Its desktop setup downloads about 9 GB of models and integrates with virtual audio devices. | MIT project code. The optional *Best* voice preset carries noncommercial model terms. Preview uses synthetic voices. Any future clone requires explicit speaker enrollment and revocation, clear disclosure to callers, and separate model review. |

## Selected translation path

Use [Apertium](https://github.com/apertium/apertium) as an independent, server-side command with the [English–Spanish language pair](https://github.com/apertium/apertium-eng-spa), covering both directions. Both projects ship the GPL version 2 license text. Keeping the translator behind a text interface allows the application to support additional engines or explicitly installed language pairs later. Keep the package notices and applicable source obligations in mind if redistributing the runtime or its language data.

[Argos Translate](https://github.com/argosopentech/argos-translate) is an alternative with MIT/CC0 library code. Its [package index](https://github.com/argosopentech/argospm-index) lists both directions, but both `argos-net.com` downloads returned a proxy 403. Requests to Hugging Face also returned a proxy 403. Apertium avoids those model downloads. No source from the five reference repositories is included in VoiceBridge.

The security review covered architecture, dependency boundaries, and the public files needed to make the integration decision. Upstream installers, model weights, and server code were left unexecuted. Room invitation links should be treated as bearer secrets. Browser microphone consent covers call audio; voice enrollment would require a separate decision and lifecycle. Third-party recognition services, if used by the browser, have their own audio handling policies.

## REA artifact inspection

REA 6.3.0 passively inspected the two GitHub ZIPs below and emitted JSON evidence. Archive listing was used to check the actual contents for license files. The other three projects were assessed from their public documentation and licenses when accessible.

```bash
cd /workspace/REA-Codex-Workspace
/workspace/.rea-toolchain/node-v24.18.0-linux-x64/bin/node scripts/rea.mjs inspect-artifact /tmp/vb-research/open-realtime-translate.zip --format json > /tmp/vb-research/open-realtime-translate.zip.rea.json
/workspace/.rea-toolchain/node-v24.18.0-linux-x64/bin/node scripts/rea.mjs inspect-artifact /tmp/vb-research/hermes-live-translator.zip --format json > /tmp/vb-research/hermes-live-translator.zip.rea.json
```

| GitHub ZIP | SHA-256 observed by REA |
| --- | --- |
| [open-realtime-translate](https://codeload.github.com/JacobLinCool/open-realtime-translate/zip/refs/heads/main) | `de1b677b7376dc5555cef25372cf9b41478be111b8ef555ff7db458b3ffecc63` |
| [hermes-live-translator](https://codeload.github.com/WestWaters/hermes-live-translator/zip/refs/heads/main) | `8ec580af6a3c06e8e8f5d78ab65ea965992a98b84ac7de26ed0f7701bf334c68` |
