"""HTTP adapter for the system Apertium translator."""

import hmac
import json
import os
import signal
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import BoundedSemaphore
import logging

# Map trusted language codes to installed Apertium mode names.
MODES = {("en", "es"): "eng-spa", ("es", "en"): "spa-eng"}
MAX_BODY_BYTES = 8192
MAX_TEXT_LENGTH = 1000
ENGINE_TIMEOUT = 8
api_key = os.environ.get("TRANSLATION_API_KEY", "")
translation_slots = BoundedSemaphore(4)


def translate(text, mode):
    # The apertium executable starts a pipeline. Kill the whole process group
    # on timeout so its child processes cannot accumulate.
    with subprocess.Popen(
        ["apertium", "-u", mode],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
        start_new_session=True,
    ) as process:
        try:
            stdout, stderr = process.communicate(text + "\n", timeout=ENGINE_TIMEOUT)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.communicate()
            raise
        if process.returncode != 0 or not stdout.strip():
            raise RuntimeError("Apertium could not translate the utterance")
        return stdout.strip()


class Handler(BaseHTTPRequestHandler):
    timeout = 6

    def respond(self, status, body):
        payload = json.dumps(body, ensure_ascii=True).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, _format, *_args):
        # Never log utterances or URL data.
        pass

    def do_GET(self):
        if self.path == "/health":
            self.respond(200, {"ok": True})
        else:
            self.respond(404, {"error": "Not found"})

    def do_POST(self):
        if self.path != "/translate":
            self.respond(404, {"error": "Not found"})
            return
        if api_key:
            provided = self.headers.get("Authorization", "")
            expected = f"Bearer {api_key}"
            if not hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8")):
                self.respond(401, {"error": "Unauthorized"})
                return
        if self.headers.get_content_type() != "application/json":
            self.respond(415, {"error": "Expected application/json"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_BODY_BYTES:
                self.respond(413, {"error": "Invalid body size"})
                return
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            text, source, target = body["text"], body["from"], body["to"]
            if not all(isinstance(value, str) for value in (text, source, target)):
                raise ValueError("Expected string fields")
            if not text.strip() or len(text) > MAX_TEXT_LENGTH or "\x00" in text:
                raise ValueError("Invalid utterance")
            text.encode("utf-8")
        except (KeyError, TypeError, ValueError):
            self.respond(400, {"error": "Invalid translation request"})
            return
        if source == target and source in ("en", "es"):
            self.respond(200, {"translation": text.strip()})
            return
        mode = MODES.get((source, target))
        if not mode:
            self.respond(400, {"error": "Unsupported language pair"})
            return
        if not translation_slots.acquire(blocking=False):
            self.respond(503, {"error": "Translation is busy"})
            return
        try:
            result = translate(text, mode)
        except subprocess.TimeoutExpired:
            logging.warning("Translation engine timeout")
            self.respond(504, {"error": "Translation timed out"})
        except (OSError, RuntimeError):
            logging.warning("Translation engine failure")
            self.respond(503, {"error": "Translation unavailable"})
        else:
            self.respond(200, {"translation": result})
        finally:
            translation_slots.release()


if __name__ == "__main__":
    # A health response is available only after both local models work.
    translate("Good morning.", MODES["en", "es"])
    translate("Buenos días.", MODES["es", "en"])
    host = os.environ.get("TRANSLATOR_HOST", "127.0.0.1")
    port = int(os.environ.get("TRANSLATOR_PORT", "8766"))
    if host not in ("127.0.0.1", "localhost") and not api_key:
        raise SystemExit("Set TRANSLATION_API_KEY before exposing the translator.")
    ThreadingHTTPServer((host, port), Handler).serve_forever()
