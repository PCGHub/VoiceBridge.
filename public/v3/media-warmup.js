// Warm the public media origin without requesting a credential, joining a room,
// acquiring a microphone, or reserving a participant. Like LiveKit's tokenless
// prepareConnection(), this is an HTTPS HEAD solely to warm DNS/TLS.
export function mediaWarmupOrigin(value) {
  try {
    const url = new URL(value);
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash
      || (url.protocol !== "wss:" && !(local && url.protocol === "ws:"))) return null;
    return url.origin.replace(/^ws/, "http");
  } catch { return null; }
}

export function createMediaWarmup({ fetcher = fetch, now = () => performance.now(), intervalMs = 45_000 } = {}) {
  let attempt;
  function start(value) {
    const origin = mediaWarmupOrigin(value);
    if (!origin) return;
    const at = now();
    if (attempt?.origin === origin && (attempt.status === "pending" || at - attempt.at < intervalMs)) return;
    attempt?.controller.abort();
    const controller = new AbortController();
    const current = { origin, at, controller, status: "pending" };
    attempt = current;
    const timeout = setTimeout(() => controller.abort(), 3000);
    Promise.resolve().then(() => fetcher(origin, {
      method: "HEAD", mode: "no-cors", credentials: "omit", redirect: "error",
      cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal,
    })).then(() => { current.status = "transport reached"; },
      () => { current.status = "not confirmed"; })
      .finally(() => { current.duration = Math.round(now() - at); clearTimeout(timeout); });
  }
  function snapshot(value) {
    const origin = mediaWarmupOrigin(value);
    if (!origin || attempt?.origin !== origin || now() - attempt.at >= intervalMs) return null;
    return { status: attempt.status, age: Math.round(now() - attempt.at), duration: attempt.duration };
  }
  function reset() {
    attempt?.controller.abort();
    attempt = undefined;
  }
  return { start, snapshot, reset };
}
