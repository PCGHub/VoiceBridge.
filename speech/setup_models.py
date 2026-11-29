"""Download and verify the pinned public models used by the speech worker."""

import argparse
import hashlib
from pathlib import Path
import shutil
import tarfile
import tempfile
from urllib.request import urlopen


RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
WHISPER = {
    "tiny": "c46116994e539aa165266d96b325252728429c12535eb9d8b6a2b10f129e66b1",
    "base": "911b2083efd7c0dca2ac3b358b75222660dc09fb716d64fbfc417ba6c99ff3de",
}
KOKORO = "72c347230107ef8a31098ec4d468a605244beef5f1ed00db97efa13518800653"
SILERO = "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6"


def get_asset(root, location, expected, archive_cache):
    name = location.rsplit("/", maxsplit=1)[-1]
    staging = root / name
    cached = archive_cache / name if archive_cache else None
    if cached and cached.is_file():
        shutil.copyfile(cached, staging)
    else:
        with urlopen(f"{RELEASES}/{location}", timeout=90) as response, staging.open("wb") as target:
            shutil.copyfileobj(response, target)
    with staging.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != expected:
            raise ValueError(f"SHA-256 verification failed for {name}")
    return staging


def install_archive(root, temp, group, name, expected, required, nested, archive_cache):
    destination = root / name
    marker = destination / ".source.sha256"
    if marker.is_file() and marker.read_text().strip() == expected and all(
        (destination / relative).exists() for relative in (*required, *nested)
    ):
        return
    archive = get_asset(temp, f"{group}/{name}.tar.bz2", expected, archive_cache)
    with tarfile.open(archive, mode="r:bz2") as model:
        members = []
        for member in model:
            if not member.name.startswith(f"{name}/"):
                continue
            relative = member.name[len(name) + 1:]
            if relative in required or any(relative == item or relative.startswith(f"{item}/") for item in nested):
                members.append(member)
        model.extractall(temp, members=members, filter="data")
    unpacked = temp / name
    if not all((unpacked / relative).exists() for relative in (*required, *nested)):
        raise ValueError(f"Missing model files in {archive.name}")
    if destination.exists():
        # Install only the named model files into an existing cache directory.
        shutil.copytree(unpacked, destination, dirs_exist_ok=True)
    else:
        unpacked.rename(destination)
    marker.write_text(expected + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--whisper", choices=WHISPER, default="tiny")
    parser.add_argument("--archives", type=Path, help="Optional cache of original download archives")
    args = parser.parse_args()
    directory = args.directory.resolve()
    directory.mkdir(parents=True, exist_ok=True)
    size = args.whisper
    with tempfile.TemporaryDirectory(dir=directory) as work:
        temp = Path(work)
        install_archive(
            directory, temp, "asr-models", f"sherpa-onnx-whisper-{size}", WHISPER[size],
            (f"{size}-encoder.int8.onnx", f"{size}-decoder.int8.onnx", f"{size}-tokens.txt"),
            (), args.archives,
        )
        install_archive(
            directory, temp, "tts-models", "kokoro-int8-multi-lang-v1_0", KOKORO,
            ("LICENSE", "README.md", "model.int8.onnx", "voices.bin", "tokens.txt", "lexicon-us-en.txt"),
            ("espeak-ng-data",), args.archives,
        )
        vad = directory / "silero_vad.onnx"
        if vad.is_file():
            with vad.open("rb") as source:
                existing_hash = hashlib.file_digest(source, "sha256").hexdigest()
        else:
            existing_hash = None
        if existing_hash != SILERO:
            get_asset(temp, "asr-models/silero_vad.onnx", SILERO, args.archives).replace(vad)
    print(f"Verified Whisper {size}, Kokoro int8 and Silero VAD under {directory}.")


if __name__ == "__main__":
    main()
