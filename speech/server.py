"""Authenticated, two-person speech processing and relay over WebSocket."""

import asyncio
from concurrent.futures import TimeoutError as CallbackTimeout
from dataclasses import dataclass
from http import HTTPStatus
import json
import os
from pathlib import Path
from subprocess import SubprocessError
import threading
import time
from urllib.parse import urlsplit
from uuid import uuid4

import jwt
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from engines import (
    DEFAULT_VOICES,
    SAMPLE_RATE,
    VOICES,
    Models,
    Translation,
    audio_bytes,
    pcm_samples,
    post_json,
    samples_with_prefix,
    validate_glossary,
)


MAX_FRAME_BYTES = 6400
MAX_SESSIONS = 16
ROOM_CHECK_INTERVAL = 10
MAX_UTTERANCE_SAMPLES = SAMPLE_RATE * 11
PRE_ROLL_SAMPLES = int(SAMPLE_RATE * 0.35)
MAX_HISTORY_BYTES = (MAX_UTTERANCE_SAMPLES + PRE_ROLL_SAMPLES + SAMPLE_RATE) * 2
ALLOWED_LOCAL_ADDRESSES = {"127.0.0.1", "localhost", "::1"}


@dataclass(frozen=True)
class Preferences:
    source: str
    target: str
    voice: str
    glossary: tuple

    @classmethod
    def parse(cls, message):
        source, target = message.get("from"), message.get("to")
        if source not in ("auto", *DEFAULT_VOICES) or target not in DEFAULT_VOICES:
            raise ValueError("Choose a supported speech language.")
        voice = message.get("voice") or DEFAULT_VOICES[target]
        if not isinstance(voice, str) or voice not in VOICES or VOICES[voice][0] != target:
            raise ValueError("Choose a voice for the listener's language.")
        return cls(source, target, voice, validate_glossary(message.get("glossary", [])))


def read_control(data):
    if not isinstance(data, str):
        raise ValueError("Expected a speech control message.")
    value = json.loads(data)
    if not isinstance(value, dict):
        raise ValueError("Invalid speech control message.")
    return value


class Service:
    def __init__(self, models, translator, token_secret, authorize_url):
        self.models = models
        self.translator = translator
        self.token_secret = token_secret
        self.authorize_url = authorize_url
        self.rooms = {}
        self.sessions = 0
        self.jobs = asyncio.Semaphore(4)

    def decode_claims(self, token):
        if not isinstance(token, str) or not 0 < len(token) <= 2048:
            raise ValueError("Missing speech token.")
        claims = jwt.decode(
            token,
            self.token_secret,
            algorithms=["HS256"],
            audience="voicebridge-speech",
            options={"require": ["sub", "room", "iat", "exp", "aud"], "strict_aud": True},
        )
        if not all(type(claims[key]) is int for key in ("iat", "exp")):
            raise ValueError("Invalid token times.")
        if not 0 < claims["exp"] - claims["iat"] <= 300:
            raise ValueError("Invalid speech token lifetime.")
        if not all(isinstance(claims[key], str) and 0 < len(claims[key]) <= 128 for key in ("sub", "room")):
            raise ValueError("Invalid speech token scope.")
        return claims["room"], claims["sub"]

    async def authorize(self, room, member):
        if not self.authorize_url:
            return True
        try:
            result = await asyncio.to_thread(
                post_json, self.authorize_url, {"room": room, "member": member}, 3, self.token_secret
            )
            return isinstance(result, dict) and result.get("status") == "open"
        except (OSError, ValueError):
            return False

    def peer(self, session):
        room = self.rooms.get(session.room, {})
        return next((peer for peer in room.values() if peer is not session), None)

    async def handle(self, websocket):
        if self.sessions >= MAX_SESSIONS:
            await websocket.close(1013, "Speech service is busy")
            return
        self.sessions += 1
        session = None
        tasks = []
        try:
            try:
                message = read_control(await asyncio.wait_for(websocket.recv(), timeout=5))
                if message.get("type") != "configure":
                    raise ValueError("Configure speech first.")
                room, member = self.decode_claims(message.get("token"))
                preferences = Preferences.parse(message)
            except (TimeoutError, jwt.InvalidTokenError, KeyError, ValueError, TypeError):
                await websocket.close(1008, "Invalid speech session")
                return
            if not await self.authorize(room, member):
                await websocket.close(1008, "Speech session is unavailable")
                return
            members = self.rooms.setdefault(room, {})
            if member in members or len(members) >= 2:
                await websocket.close(1008, "Speech room is full")
                return
            session = Session(self, websocket, room, member, preferences)
            members[member] = session
            await session.send_event({
                "type": "ready",
                "speaker": member,
                "sampleRate": SAMPLE_RATE,
                "voices": [
                    {"id": key, "language": language, "label": label}
                    for key, (language, label, _) in VOICES.items()
                ],
            })
            tasks = [
                asyncio.create_task(session.receive()),
                asyncio.create_task(session.process()),
                asyncio.create_task(session.recheck()),
            ]
            completed, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            for task in completed:
                task.result()
        except ConnectionClosed:
            pass
        finally:
            if session is not None:
                session.stopped.set()
                members = self.rooms.get(session.room)
                if members and members.get(session.member) is session:
                    del members[session.member]
                    if not members:
                        del self.rooms[session.room]
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self.sessions -= 1


class Session:
    def __init__(self, service, websocket, room, member, preferences):
        self.service = service
        self.websocket = websocket
        self.room = room
        self.member = member
        self.preferences = preferences
        self.vad = service.models.detector()
        self.send_lock = asyncio.Lock()
        self.utterances = asyncio.Queue(maxsize=2)
        self.stopped = threading.Event()
        self.last_frame = time.monotonic()
        self.frame_budget = SAMPLE_RATE * 12
        self.audio_history = bytearray()
        self.samples_received = 0

    async def send_event(self, event):
        async with self.send_lock:
            if self.stopped.is_set():
                return
            await self.websocket.send(json.dumps(event))

    async def error(self, code, message):
        await self.send_event({"type": "error", "code": code, "message": message})

    async def recheck(self):
        while True:
            await asyncio.sleep(ROOM_CHECK_INTERVAL)
            if not await self.service.authorize(self.room, self.member):
                self.stopped.set()
                await self.websocket.close(1008, "Speech session ended")
                return

    async def receive(self):
        async for data in self.websocket:
            if isinstance(data, bytes):
                if len(data) % 2 or not 0 < len(data) <= MAX_FRAME_BYTES:
                    await self.websocket.close(1008, "Invalid speech frame")
                    return
                now = time.monotonic()
                self.frame_budget = min(
                    SAMPLE_RATE * 12, self.frame_budget + (now - self.last_frame) * SAMPLE_RATE * 1.25
                ) - len(data) // 2
                self.last_frame = now
                if self.frame_budget < 0:
                    await self.websocket.close(1008, "Speech frames exceed the allowed rate")
                    return
                self.audio_history.extend(data)
                del self.audio_history[:max(0, len(self.audio_history) - MAX_HISTORY_BYTES)]
                self.samples_received += len(data) // 2
                self.vad.accept_waveform(pcm_samples(data))
                await self.queue_segments()
            else:
                try:
                    control = read_control(data)
                    if control.get("type") == "flush":
                        self.vad.flush()
                        await self.queue_segments()
                    elif control.get("type") == "configure":
                        self.preferences = Preferences.parse(control)
                        self.vad.reset()
                        self.audio_history.clear()
                        self.samples_received = 0
                        await self.send_event({"type": "configured"})
                    else:
                        raise ValueError("Unrecognized speech command.")
                except (ValueError, TypeError):
                    await self.error("invalid-control", "Check your language and voice settings.")

    async def queue_segments(self):
        dropped = False
        while not self.vad.empty():
            # Copy the C++ buffer before removing the current segment.
            segment = self.vad.front
            history_start = self.samples_received - len(self.audio_history) // 2
            segment_offset = max(0, (segment.start - history_start) * 2)
            prefix = self.audio_history[max(0, segment_offset - PRE_ROLL_SAMPLES * 2):segment_offset]
            samples = samples_with_prefix(segment.samples, prefix)[:MAX_UTTERANCE_SAMPLES]
            self.vad.pop()
            try:
                self.utterances.put_nowait((samples, self.preferences))
            except asyncio.QueueFull:
                dropped = True
        if dropped:
            await self.error("busy", "Speech processing is busy. Pause briefly and try again.")

    async def process(self):
        while True:
            samples, preferences = await self.utterances.get()
            async with self.service.jobs:
                await self.process_utterance(samples, preferences)

    async def process_utterance(self, samples, preferences):
        started = time.monotonic()
        try:
            text, detected = await asyncio.to_thread(
                self.service.models.recognize, samples, preferences.source
            )
        except (RuntimeError, ValueError):
            await self.error("recognition-failed", "Could not recognize this utterance.")
            return
        if not text or self.stopped.is_set():
            return
        source = detected if preferences.source == "auto" else preferences.source
        if source not in DEFAULT_VOICES:
            await self.error("unsupported-language", "Speak English or Spanish, or select a source language.")
            return
        speaker = {"id": uuid4().hex, "speaker": self.member, "text": text, "from": source}
        await self.send_event({
            "type": "recognized",
            **speaker,
            "recognitionMs": round((time.monotonic() - started) * 1000),
        })

        try:
            translation, engine = await asyncio.to_thread(
                self.service.translator.translate, text, source, preferences.target, preferences.glossary
            )
        except (OSError, RuntimeError, ValueError, TypeError, AttributeError):
            await self.error("translation-failed", "Could not translate this utterance.")
            return
        if self.stopped.is_set():
            return
        event = {
            "type": "translated",
            **speaker,
            "translation": translation,
            "to": preferences.target,
            "engine": engine,
            "processingMs": round((time.monotonic() - started) * 1000),
        }
        await self.send_event(event)
        peer = self.service.peer(self)
        if peer is None:
            return
        try:
            await peer.send_event(event)
            if source != preferences.target:
                await self.stream_audio(peer, speaker["id"], translation, preferences.voice, preferences.target)
        except ConnectionClosed:
            return

    async def stream_audio(self, peer, utterance_id, text, voice, target):
        loop = asyncio.get_running_loop()
        models = self.service.models
        began = False

        async def send(samples):
            nonlocal began
            if self.stopped.is_set() or peer.stopped.is_set() or self.service.peer(self) is not peer:
                return False
            if not began:
                began = True
                await peer.websocket.send(json.dumps({
                    "type": "audio-start",
                    "id": utterance_id,
                    "speaker": self.member,
                    "sampleRate": models.tts.sample_rate,
                    "to": target,
                    "encoding": "pcm_s16le",
                }))
            block = audio_bytes(samples)
            for offset in range(0, len(block), MAX_FRAME_BYTES):
                await peer.websocket.send(block[offset:offset + MAX_FRAME_BYTES])
            return True

        def callback(samples, _progress):
            if self.stopped.is_set() or peer.stopped.is_set():
                return 0
            pending = asyncio.run_coroutine_threadsafe(send(samples), loop)
            try:
                return int(pending.result(timeout=5))
            except (CallbackTimeout, ConnectionClosed):
                pending.cancel()
                return 0

        async with peer.send_lock:
            try:
                await asyncio.to_thread(models.speak, text, voice, callback, self.stopped)
            except (OSError, RuntimeError, ValueError, SubprocessError):
                await peer.websocket.send(json.dumps({
                    "type": "error", "code": "synthesis-failed", "message": "Translated audio is unavailable."
                }))
            finally:
                if began and not peer.stopped.is_set():
                    await peer.websocket.send(json.dumps({"type": "audio-end", "id": utterance_id}))


def http_endpoint(base, path):
    return f"{base.rstrip('/')}{path}" if base else None


async def main():
    host = os.environ.get("SPEECH_HOST", "127.0.0.1")
    port = int(os.environ.get("SPEECH_PORT") or os.environ.get("PORT", "8777"))
    secret = os.environ.get("SPEECH_TOKEN_SECRET", "")
    origin = os.environ.get("SPEECH_ALLOWED_ORIGIN")
    authorize_url = os.environ.get("SPEECH_AUTHORIZE_URL")
    if not secret:
        raise SystemExit("Set SPEECH_TOKEN_SECRET before starting the speech service.")
    if host not in ALLOWED_LOCAL_ADDRESSES:
        if len(secret.encode()) < 32 or not origin or not authorize_url:
            raise SystemExit("Public speech service requires a 32-byte secret, allowed origin and authorization URL.")
        if not origin.startswith("https://") or not authorize_url.startswith("https://"):
            raise SystemExit("Public speech service requires HTTPS origin and authorization URL.")
    if authorize_url:
        parsed = urlsplit(authorize_url)
        if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in ALLOWED_LOCAL_ADDRESSES):
            raise SystemExit("Speech authorization must use HTTPS except on loopback.")
    model_dir = os.environ.get("SPEECH_MODEL_DIR", str(Path(__file__).with_name("models")))
    translator = Translation(
        http_endpoint(os.environ.get("NEURAL_TRANSLATION_URL"), "/translate"),
        http_endpoint(os.environ.get("TRANSLATION_URL", "http://127.0.0.1:8766"), "/translate"),
        os.environ.get("NEURAL_TRANSLATION_API_KEY"),
        os.environ.get("TRANSLATION_API_KEY"),
    )
    whisper_size = os.environ.get("SPEECH_WHISPER_MODEL", "tiny")
    if whisper_size not in ("tiny", "base"):
        raise SystemExit("SPEECH_WHISPER_MODEL must be tiny or base.")
    service = Service(Models(model_dir, whisper_size), translator, secret, authorize_url)
    # Native libraries can print portions of the handled text to stderr.
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 2)

    def request(connection, incoming):
        if incoming.path == "/health":
            return connection.respond(HTTPStatus.OK, "ok\n")
        if incoming.path != "/speech":
            return connection.respond(HTTPStatus.NOT_FOUND, "not found\n")
        return None

    async with serve(
        service.handle,
        host,
        port,
        origins=[origin] if origin else None,
        process_request=request,
        max_size=8192,
        max_queue=8,
        compression=None,
        close_timeout=2,
        ping_interval=15,
        ping_timeout=15,
    ) as server:
        print(f"Speech service listening on port {port}.", flush=True)
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
