"""CPU inference and translation engines for the speech worker."""

from pathlib import Path
import json
import os
import re
import shutil
import subprocess
import threading
import urllib.request

import numpy as np
import sherpa_onnx


SAMPLE_RATE = 16_000
MAX_TEXT = 600
VOICES = {
    "en-heart": ("en", "Heart", 3),
    "en-adam": ("en", "Adam", 11),
    "es-dora": ("es", "Dora", 28),
    "es-alex": ("es", "Alex", 29),
    "es-santa": ("es", "Santa", 53),
}
DEFAULT_VOICES = {"en": "en-heart", "es": "es-dora"}
PHONEME_REPLACEMENTS = {
    "d͡ʒ": "ʤ", "t͡ʃ": "ʧ", "t͡s": "ʦ", "d͡z": "ʣ",
    "aɪ": "I", "aʊ": "W", "eɪ": "A", "oʊ": "O", "ɔɪ": "Y",
}


class RejectRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def post_json(url, payload, timeout, bearer=None):
    headers = {"Content-Type": "application/json"}
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"
    request = urllib.request.Request(url, json.dumps(payload).encode(), headers)
    opener = urllib.request.build_opener(RejectRedirects)
    with opener.open(request, timeout=timeout) as response:
        body = response.read(16_385)
        if len(body) > 16_384:
            raise ValueError("Service response too large")
        return json.loads(body)


def validate_glossary(value):
    if not isinstance(value, list) or len(value) > 12:
        raise ValueError("Glossary must have at most 12 entries.")
    terms = {}
    for entry in value:
        if not isinstance(entry, dict):
            raise ValueError("Glossary entries need a source and target.")
        source, target = entry.get("source"), entry.get("target")
        if not all(isinstance(term, str) and 0 < len(term.strip()) <= 80 for term in (source, target)):
            raise ValueError("Glossary terms must have 1–80 characters.")
        if any(any(ord(char) < 32 or 0xD800 <= ord(char) <= 0xDFFF for char in term) for term in (source, target)):
            raise ValueError("Glossary terms cannot contain control characters.")
        terms[source.strip().casefold()] = (source.strip(), target.strip())
    return tuple(terms.values())


def glossary_parts(text, glossary):
    """Keep protected phrases out of translation to preserve exact wording."""
    if not glossary:
        return [(text, None)]
    terms = {source.casefold(): target for source, target in glossary}
    patterns = sorted((source for source, _ in glossary), key=len, reverse=True)
    matches = re.finditer(
        r"(?<!\w)(?:" + "|".join(re.escape(term) for term in patterns) + r")(?!\w)",
        text,
        flags=re.IGNORECASE,
    )
    start = 0
    parts = []
    for match in matches:
        target = terms.get(match.group().casefold())
        if target is None:
            continue
        parts.extend(((text[start:match.start()], None), (None, target)))
        start = match.end()
    parts.append((text[start:], None))
    return parts


class Translation:
    def __init__(self, neural_url, fallback_url, neural_key, fallback_key):
        self.neural_url = neural_url
        self.fallback_url = fallback_url
        self.neural_key = neural_key
        self.fallback_key = fallback_key

    def translate(self, text, source, target, glossary):
        parts = glossary_parts(text, glossary)
        if source == target:
            output = "".join(mapped if mapped is not None else part for part, mapped in parts)
            return output, "identity"
        if len(parts) > 13:
            raise ValueError("Too many glossary occurrences in one utterance.")

        def translate_parts(url, timeout, bearer=None):
            translated = []
            for part, mapped in parts:
                if mapped is not None or not part.strip() or not any(char.isalnum() for char in part):
                    translated.append(mapped if mapped is not None else part)
                    continue
                result = post_json(
                    url, {"text": part.strip(), "from": source, "to": target}, timeout, bearer
                ).get("translation")
                if not isinstance(result, str) or not result.strip() or len(result) > 1800:
                    raise ValueError("Invalid translation response")
                start = len(part) - len(part.lstrip())
                end = len(part.rstrip())
                translated.append(part[:start] + result.strip() + part[end:])
            return "".join(translated).strip()

        if self.neural_url:
            try:
                return translate_parts(self.neural_url, 2, self.neural_key), "bergamot"
            except (OSError, ValueError, TypeError, AttributeError):
                pass
        return translate_parts(self.fallback_url, 5, self.fallback_key), "apertium"


class Models:
    def __init__(self, directory, whisper_size):
        root = Path(directory)
        whisper = root / f"sherpa-onnx-whisper-{whisper_size}"
        kokoro = root / "kokoro-int8-multi-lang-v1_0"
        self.espeak = shutil.which("espeak-ng")
        if not self.espeak:
            raise ValueError("Install espeak-ng before starting the speech worker.")
        self.espeak_data_dir = os.environ.get("ESPEAK_DATA_DIR")
        self.phoneme_tokens = {
            line.rsplit(" ", 1)[0] for line in (kokoro / "tokens.txt").read_text().splitlines()
        }
        self.asr = sherpa_onnx.OfflineRecognizer.from_whisper(
            encoder=str(whisper / f"{whisper_size}-encoder.int8.onnx"),
            decoder=str(whisper / f"{whisper_size}-decoder.int8.onnx"),
            tokens=str(whisper / f"{whisper_size}-tokens.txt"),
            language="",
            task="transcribe",
            num_threads=2,
        )
        self.asr_lock = threading.Lock()
        kokoro_model = sherpa_onnx.OfflineTtsKokoroModelConfig(
            model=str(kokoro / "model.int8.onnx"),
            voices=str(kokoro / "voices.bin"),
            tokens=str(kokoro / "tokens.txt"),
            data_dir=str(kokoro / "espeak-ng-data"),
        )
        self.tts = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(
            model=sherpa_onnx.OfflineTtsModelConfig(kokoro=kokoro_model, num_threads=2),
            max_num_sentences=1,
        ))
        if self.tts.num_speakers <= max(sid for _, _, sid in VOICES.values()):
            raise ValueError("Unexpected Kokoro voice count.")
        self.tts_lock = threading.Lock()
        self.vad_config = sherpa_onnx.VadModelConfig()
        self.vad_config.sample_rate = SAMPLE_RATE
        self.vad_config.num_threads = 1
        self.vad_config.silero_vad.model = str(root / "silero_vad.onnx")
        self.vad_config.silero_vad.min_speech_duration = 0.24
        self.vad_config.silero_vad.min_silence_duration = 0.42
        self.vad_config.silero_vad.max_speech_duration = 10.0

    def detector(self):
        return sherpa_onnx.VoiceActivityDetector(self.vad_config, buffer_size_in_seconds=14)

    def recognize(self, samples, language="auto"):
        with self.asr_lock:
            stream = self.asr.create_stream()
            if language == "auto":
                stream.set_option("language_candidates", ",".join(DEFAULT_VOICES))
            else:
                stream.set_option("language", language)
            stream.accept_waveform(SAMPLE_RATE, samples)
            self.asr.decode_stream(stream)
            result = stream.result
            return result.text.strip()[:MAX_TEXT], result.lang.strip("<|>").lower()

    def speak(self, text, voice, callback, stopped):
        language, _, sid = VOICES[voice]
        phonemes = self.phonemize(text, language, stopped)
        with self.tts_lock:
            if not stopped.is_set() and phonemes:
                config = sherpa_onnx.GenerationConfig()
                config.sid = sid
                config.phoneme_codepoints = phonemes
                self.tts.generate("", config=config, callback=callback)

    def phonemize(self, text, language, stopped):
        """Supply explicit IPA for both languages, including names and glossary terms."""
        command = [self.espeak, "-q", "--ipa=2", "-v", "es" if language == "es" else "en-us", "--stdin"]
        if self.espeak_data_dir:
            command.insert(1, f"--path={self.espeak_data_dir}")

        sentences = re.findall(r"[^.!?]+[.!?]*", text[:MAX_TEXT])
        output = []
        for sentence in sentences[:10]:
            if stopped.is_set():
                break
            result = subprocess.run(
                command,
                input=sentence,
                encoding="utf-8",
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=2,
                check=True,
            )
            ipa = " ".join(result.stdout.split())
            ipa = re.sub(r"\([a-z-]+\)", "", ipa)
            for source, target in PHONEME_REPLACEMENTS.items():
                ipa = ipa.replace(source, target)
            if language == "en":
                ipa = ipa.replace("ː", "").replace("ɾ", "T")
            ipa = "".join(value for value in ipa if value in self.phoneme_tokens).strip()
            if ipa:
                punctuation = sentence.strip()[-1:] if sentence.strip() else ""
                output.append([ord(value) for value in ipa + (punctuation if punctuation in (".", "!", "?") else ".")])
        return output


def pcm_samples(frame):
    return np.frombuffer(frame, dtype="<i2").astype(np.float32) / 32768


def samples_with_prefix(samples, prefix):
    return np.concatenate((pcm_samples(prefix), np.asarray(samples, dtype=np.float32)))


def audio_bytes(samples):
    return (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
