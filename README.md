# PCGH VoiceBridge 2.0

Start a two-person voice call, share its invitation, and speak English or Spanish. LiveKit carries the original call audio. VoiceBridge’s server transcribes speech, translates finalized phrases with Bergamot, and streams synthesized Kokoro audio to the other participant. Original captions appear as soon as transcription returns, ahead of translated captions and audio.

## Use VoiceBridge

- Choose **New call** to create a new room and invitation. Guests open the link without a VoiceBridge account.
- Test the microphone level, speaker output, and selected translation voice before you join. Give permission to send microphone audio to your guest and to the translation server.
- Set your language manually or use language detection. Select a listening mode and add glossary terms when a translation needs to preserve specific wording.
- End the call from the host dashboard. Guests return to the dashboard and the invitation stops working.

Voice processing runs server-side. VoiceBridge does not store conversations by default. Room metadata and hashed invitation and session credentials are stored separately from media. Voice cloning is unavailable. The five selectable voices are synthetic, and the dashboard voice samples are generated with the same Kokoro model.

## Develop and deploy

[Local setup, deployment, and configuration](docs/V2-DEPLOYMENT.md) covers strict LiveKit admission, room persistence, speech services, and Vercel. Read the [REA and upstream review](docs/V2-RESEARCH.md) for model provenance, licensing, and provider replay behavior.
