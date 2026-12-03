# V3 outstanding work

| Priority | Phase | Issue and impact | Evidence and next action |
| --- | --- | --- | --- |
| Critical | 9 | Hosted preview and previous build logs inaccessible. | Workspace requests to Vercel, Supabase, and Render returned proxy 403. Inspect the linked Vercel project logs and migrate only the approved VoiceBridge database through a connected authorized environment. Do not promote. No additional paid service is assumed. |
| High | 2, 8 | Hosted enrollment, mail recovery, RLS and policy advisor remain unverified. | Run independent email and session tests on the dedicated preview with the approved auth redirect. Run provider security advisor. Requires an authorized Supabase connection. |
| High | 3, 4 | Native background ringing, forced TURN, WAN changes and low-end phone loads are unverified. | Foreground calls and browser SDK recovery are implemented. Test physical mobile network hops and closed-app behavior. Add opt-in Web Push where its delivery prerequisites can be verified. |
| High | 5 | Hosted Azure, real two-device translation and plan quotas remain unverified. | Keep direct multilingual flag disabled by default. On an authorized preview validate provider bindings, actual latency and two-way speech; keep V2.2 fallback. |
| High | 6 | Ordinary messages are server-visible, and delivered/read receipts, user blocking and E2EE recovery remain incomplete. | The message RPC provides idempotency, pagination and rate protection. Design reviewed E2EE/key lifecycle before offering encrypted conversations. |
| High | 7 | Public OIDC activation and independent OAuth test clients remain blocked. | First-party isolation is implemented. Verify actual provider-issued OAuth clients, consent, exact redirects and revocation before enabling. Econtent and Crowd remain untouched. |
| Medium | 1 | Contacts remain device-local. Full physical cross-browser UX remains unverified. | Validate local usability and only add a synced contacts schema if required. |
| Medium | 8 | Physical device security and comprehensive network performance remain open. | Execute the acceptance checklist and record metrics. Local automation does not establish hosted packet tolerance or intelligibility. |
