const storageKey = "pcgh-voicebridge-v3";
const verifierLifetime = 60 * 60 * 1000;

function browserStorage() {
  const memory = new Map();
  function isVerifier(key) {
    return key.startsWith(storageKey) && key.endsWith("-code-verifier");
  }

  return {
    getItem(key) {
      try {
        if (!isVerifier(key)) return localStorage.getItem(key) ?? sessionStorage.getItem(key) ?? memory.get(key) ?? null;
        const raw = localStorage.getItem(key);
        if (!raw) return memory.get(key) ?? null;
        const entry = JSON.parse(raw);
        if (entry.expiresAt > Date.now() && typeof entry.value === "string") return entry.value;
        localStorage.removeItem(key);
        return null;
      } catch {
        return memory.get(key) ?? null;
      }
    },
    setItem(key, value) {
      try {
        if (isVerifier(key)) {
          localStorage.setItem(key, JSON.stringify({ value, expiresAt: Date.now() + verifierLifetime }));
        } else {
          localStorage.setItem(key, value);
          sessionStorage.removeItem(key);
        }
        memory.delete(key);
      } catch {
        memory.set(key, value);
      }
    },
    removeItem(key) {
      memory.delete(key);
      try {
        localStorage.removeItem(key);
        sessionStorage.removeItem(key);
      } catch {
        // Session remains in memory only when the browser blocks storage.
      }
    },
  };
}

export async function loadAuth() {
  const response = await fetch("/api/v3/identity-config", {
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    const code = details?.code;
    const known = [
      "VOICEBRIDGE_AUTH_URL_MISSING", "VOICEBRIDGE_AUTH_URL_INVALID",
      "VOICEBRIDGE_AUTH_PUBLIC_KEY_MISSING", "VOICEBRIDGE_AUTH_PUBLIC_KEY_INVALID",
      "VOICEBRIDGE_AUTH_CONFIG_UNAVAILABLE",
    ];
    const reference = known.includes(code) ? code : "VOICEBRIDGE_AUTH_ENDPOINT_UNAVAILABLE";
    throw new Error(`Account service is unavailable in this deployment. Reference: ${reference}.`);
  }
  const config = await response.json();
  if (typeof window.supabase?.createClient !== "function") throw new Error("Sign-in library failed to load. Refresh and try again.");
  const origin = new URL(config.url);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname);
  if ((origin.protocol !== "https:" && !(origin.protocol === "http:" && loopback))
    || origin.username || origin.password || typeof config.key !== "string") {
    throw new Error("Account service configuration is invalid.");
  }

  const client = window.supabase.createClient(origin.href, config.key, {
    auth: {
      flowType: "pkce",
      persistSession: true,
      storageKey,
      storage: browserStorage(),
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  });
  return { auth: client.auth, config, client };
}

export function accountRedirect(recovery = false) {
  const redirect = new URL("/v3/", location.origin);
  if (recovery) redirect.searchParams.set("flow", "recovery");
  return redirect.href;
}

export function accountCallback() {
  const url = new URL(location.href);
  const query = url.searchParams;
  const hash = new URLSearchParams(url.hash.slice(1));
  return {
    recovery: query.get("flow") === "recovery" || query.get("type") === "recovery"
      || hash.get("type") === "recovery",
    tokenHash: query.get("token_hash"),
    type: query.get("type"),
    error: query.has("error") || hash.has("error"),
    code: query.has("code"),
  };
}

export function clearAccountCallback() {
  const url = new URL(location.href);
  for (const key of ["flow", "type", "code", "token_hash", "error", "error_code", "error_description"]) {
    url.searchParams.delete(key);
  }
  if (/(?:access_token|refresh_token|error|type)=/.test(url.hash)) url.hash = "";
  history.replaceState(null, "", url);
}
