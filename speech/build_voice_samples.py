"""Regenerate the dashboard's canned voice previews with the pinned Kokoro model."""
import argparse
from pathlib import Path
from threading import Event
import wave

from engines import Models, VOICES, audio_bytes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("models")
    parser.add_argument("--output", default=Path(__file__).parent.parent / "public" / "voices", type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    model = Models(args.models, "tiny")
    phrases = {"en": "Welcome to VoiceBridge.", "es": "Te damos la bienvenida a VoiceBridge."}
    for key, (language, _, _) in VOICES.items():
        chunks = []

        def collect(samples, *_):
            chunks.append(audio_bytes(samples))
            return 1

        model.speak(phrases[language], key, collect, Event())
        if not chunks:
            raise RuntimeError(f"No sample generated for {key}")
        with wave.open(str(args.output / f"{key}.wav"), "wb") as output:
            output.setparams((1, 2, model.tts.sample_rate, 0, "NONE", "not compressed"))
            output.writeframes(b"".join(chunks))


if __name__ == "__main__":
    main()
