# Phase 7 — PCGH Identity

Status: design only; no public identity endpoints enabled.

Use a standards-compliant OAuth 2.0/OpenID Connect provider with authorization code + PKCE S256, exact registered HTTPS redirect URIs, state and nonce validation, issuer/audience checks, short-lived credentials and revocable consent. Do not implement a custom token protocol. Evaluate provider compatibility with existing Supabase Auth before enabling endpoints. PUN is a display identifier, never a password or proof of ownership. Use stable subject identifiers; disclose PUN only with explicit scope and consent. Never share Supabase service-role credentials with clients. External SMS and verification delivery remain out of scope until independently implemented and tested.

Initial clients: VoiceBridge, Econtent and PCGH Crowd, each separately registered and isolated. Do not change existing application authentication or databases without a migration and rollback plan. No production deployment.

Acceptance: verified user login; explicit consent; reject unregistered redirects, missing PKCE, replayed codes, wrong audience and unauthorized scopes; revocation; account recovery; two independent test clients; security review. Phase 6 verification and Phase 8 outstanding security requirements remain open.
