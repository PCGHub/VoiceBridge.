# VoiceBridge V3 architecture

The V3 dashboard lives at `/v3` and V2.2 invitation calling remains available at `/` and `/call`. Both run over an existing internet connection. PUNs are application identifiers distinct from telephone numbers or proof of identity.

| Layer | Responsibility |
| --- | --- |
| V3 browser | Supabase browser auth, dialer and device-local account contacts, direct-call and message UI, LiveKit audio, and optional translation. |
| Vercel or standalone Node | Same-origin API, first-party access checks, room lifecycle integration, private inbox transport, and the Azure speech bridge. |
| Supabase | Auth, PUN allocation and retirement, enforced participant records, call transitions, messages, quota and verification state. |
| LiveKit | WebRTC media transport. Each call receives a provisioned two-participant microphone room and short-lived scoped media tokens. |
| Speech | Shared Azure budget and streaming speech results where enabled. V2.2 additionally retains the separate speech worker and configured fallback engines. |

Direct-call mutations use PostgreSQL RPCs. Dials serialize conflicting accounts; each active participant renews a bounded lease. The service deletes ended LiveKit rooms and records successful cleanup. Hosted direct media requires a provider verified to reject replay after room deletion. The browser polls with backoff and retries admitted media sessions.

Verification codes use a purpose- and recipient-bound digest for checking and encrypted internal delivery. Ordinary messages currently use server-visible storage and HTTPS. External SMS, PSTN routing, and public PCGH OAuth are separate capabilities.

The migration files under `identity/v3_*.sql` document historical objects. Use the additive migrations under `supabase/migrations` for the development branch. For isolated integration tests, use the documented fixture runner.
