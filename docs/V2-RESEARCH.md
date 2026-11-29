# VoiceBridge V2 research

## V1 observations

REA 6.3.0 inspected the V1 Git archive at commit `a3b5e3b` and the existing static preview output without running either archive. Source inspection showed that V1 uses random LiveKit identities, two-participant rooms, and 120-second room-scoped microphone and data grants. The build ships the LiveKit browser bundle with a combined license notice. The V1 token endpoint accepts a correctly formatted room secret to create or join a call and embeds room settings in the JWT. Since LiveKit can auto-create rooms from a join, expiring a V1 room alone is insufficient to close its invitation or prevent recreation.

```bash
cd /workspace/VoiceBridge
git archive --format=zip --prefix=VoiceBridge-v1/ -o /tmp/vb-v2/VoiceBridge-v1.zip a3b5e3b
(cd .vercel-output && zip -q -r /tmp/vb-v2/VoiceBridge-v1-preview.zip .)
cd /workspace/REA-Codex-Workspace
for artifact in /tmp/vb-v2/VoiceBridge-v1{,-preview}.zip; do
  /workspace/.rea-toolchain/node-v24.18.0-linux-x64/bin/node scripts/rea.mjs inspect-artifact "$artifact" --format json > "$artifact.rea.json"
done
```

| Inspected archive | SHA-256 observed by REA |
| --- | --- |
| V1 Git archive | `c29d15a2243ad5051a57660d11eb03416bfab929ef072ccfcf0ee6724a04fca2` |
| Existing preview output | `10b6d5caf04880a3a6a27704369ed16f8d4947cf08b968323acd1a5483b37008` |

## Local translation models

The `@langle/mt-en-es@2026.1125.0` and `@langle/mt-es-en@2026.1125.0` npm archives contain the Mozilla Firefox Translations base-memory model in four parts, its lexical shortlist and vocabulary, plus metadata and an MPL-2.0 license file. Each package credits Mozilla and identifies the original model directory. Neither archive publishes an entry point, dependencies, lifecycle scripts, or executable code. SHA-256 and byte length were recomputed for each part and for the reconstructed model, shortlist, and vocabulary in each direction. All matched the package manifests. [English–Spanish package](https://www.npmjs.com/package/@langle/mt-en-es/v/2026.1125.0) · [Spanish–English package](https://www.npmjs.com/package/@langle/mt-es-en/v/2026.1125.0) · [Mozilla model registry](https://mozilla.github.io/translations/model-registry/)

| Direction | Firefox record version | Joined model SHA-256 |
| --- | --- | --- |
| English → Spanish | 2.1 | `3b1c399511c01c84c36fae5c0524df44096288efdc8236e182b5c97d7ad2244c` |
| Spanish → English | 2.0 | `4aed7734152ae0045d1a69ae49c86cfda18f53c61f90e95e1d1de1c7c7c3b033` |

The registry advertised package integrity hashes, npm signatures, and SLSA attestations. `npm audit signatures` could not complete because an attestation verification download returned HTTP 403. The live Mozilla model endpoints were also blocked by the proxy. The SHA-256 and byte lengths of all six reconstructed files independently matched the official Remote Settings records checked into the Firefox source at commit `46b47ff24af5662c33b8651a14f683c6eb03b1f6`. The matching records are English–Spanish 2.1 and Spanish–English 2.0. For any public redistribution, keep both model notices with Mozilla attribution and source links. For a distributed Bergamot binary, preserve its notices and give recipients access to its exact matching MPL-covered source, including changes. [Firefox model hash records](https://github.com/mozilla-firefox/firefox/blob/46b47ff24af5662c33b8651a14f683c6eb03b1f6/services/settings/dumps/main/translations-models.json) · [Mozilla registry implementation](https://github.com/mozilla/translations/blob/main/site/model-registry/model-registry.mjs) · [Bergamot source and license](https://github.com/browsermt/bergamot-translator) · [MPL 2.0](https://www.mozilla.org/en-US/MPL/2.0/)

## Speech recognition and synthesis

| Option | Verified evidence and decision |
| --- | --- |
| faster-whisper | The MIT library is available through PyPI. Named models load separate CTranslate2 weights from Hugging Face. Model and card requests returned proxy 403, as did official OpenAI Whisper checkpoint requests. A local, explicitly supplied CTranslate2 model directory remains possible. [License](https://github.com/SYSTRAN/faster-whisper/blob/master/LICENSE) · [Model loading](https://github.com/SYSTRAN/faster-whisper#model-conversion) |
| Sherpa-ONNX Whisper | The multilingual tiny archive was downloadable from GitHub. It contains INT8 encoder and decoder files plus a token list. Observed SHA-256 is `c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1`. This artifact uses Sherpa-ONNX rather than CTranslate2. Preserve Whisper's MIT notice and the runtime's Apache-2.0 notices. The archive check establishes model availability, not recognition accuracy. [Release artifact](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.tar.bz2) · [Whisper license](https://github.com/openai/whisper/blob/main/LICENSE) · [Sherpa-ONNX](https://github.com/k2-fsa/sherpa-onnx) |
| Piper | The current engine is GPL-3.0-or-later. Its library is reachable on PyPI, while Hugging Face voice files and cards returned proxy 403. Directly inspected alternative GitHub builds of `en_US-joe-medium` and `es_ES-davefx-medium` both derive from the research-restricted Lessac corpus, even though their immediate datasets are CC0 and their current upstream names have been retrained. Exclude those exact builds. For another voice, inspect the actual pinned card and its training ancestry. [Piper licensing guidance](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/LICENSING.md) · [Commercial voice list](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/COMMERCIAL_USE.md) |
| Kokoro | Sherpa-ONNX publishes full and INT8 multilingual 1.0 and 1.1 builds. The underlying Kokoro-82M project lists Apache-2.0. Prefer disclosed fixed synthetic voices for V2 and retain the model, runtime, and any bundled eSpeak-NG notices as applicable. [Kokoro model](https://huggingface.co/hexgrad/Kokoro-82M) · [INT8 multilingual 1.0 artifact](https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_0.tar.bz2) · [eSpeak-NG license](https://github.com/espeak-ng/espeak-ng/blob/master/COPYING) |
| Marian / OPUS-MT | Marian's code is MIT. OPUS-MT's project lists both English–Spanish directions. The official Pouta downloads and Hugging Face cards returned proxy 403, so weights and their exact terms could not be independently inspected here. Firefox's packaged Bergamot models provide a reachable alternative. [Marian license](https://github.com/marian-nmt/marian-dev/blob/master/LICENSE.md) · [OPUS-MT models](https://github.com/Helsinki-NLP/OPUS-MT-train/tree/master/models) |

## LiveKit admission and closure

- Separate public invitation credentials from LiveKit room names and join JWTs. For a service with multiple instances, reserve seats and revoke invitation credentials atomically in shared storage. Restrict LiveKit join grants to the intended room, seat identity, microphone, and data. Keep join JWT expiry short. Use unique room names and reject previously closed invitations at the app API.
- A LiveKit join JWT can be presented directly to the media service while valid. Stable seat identity limits that credential to its assigned seat; a replay can still replace the current connection. Revoking the app invitation stops fresh issuance. On self-hosted LiveKit v1.13.11, explicit service-side room creation plus `room.auto_create: false` prevents an ordinary join token from recreating a deleted room. Do not provide clients with room-create permission. Confirm closure and reconnect behavior against the actual deployed LiveKit service. [Pinned room allocator](https://github.com/livekit/livekit/blob/v1.13.11/pkg/service/roomallocator.go) · [Pinned configuration](https://github.com/livekit/livekit/blob/v1.13.11/config-sample.yaml)
- LiveKit master documents optional `token_revocation.enabled` for participant removal or permission updates, using a cutoff against JWT `nbf`. Its retention should exceed the issued token lifetime. The feature was absent from the inspected v1.13.11 config and source. Treat LiveKit Cloud support as deployment-specific until an integration check establishes it. [Current sample configuration](https://github.com/livekit/livekit/blob/master/config-sample.yaml) · [Pinned room service](https://github.com/livekit/livekit/blob/v1.13.11/pkg/service/roomservice.go)
- Voice enrollment requires separate affirmative consent, clarity about what is retained, a revocation path, and a disclosure to other callers. Synthetic translation playback uses no personal voice enrollment.
