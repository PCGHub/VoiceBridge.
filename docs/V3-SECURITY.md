# VoiceBridge V3 security

- Private V3 APIs accept first-party, confirmed Supabase sessions. Validate exact issuer, audience, subject, expiry, and absence of an OAuth client claim. Verify the token through the intended Auth service before using the subject in any service-role query.
- Private database reads require the participant and a first-party session under RLS. Restrict service RPC execution to the service role. Keep that credential server-side.
- PUNs are globally unique within VoiceBridge. A private reservation survives identity deletion without retaining account data in the reservation. Call and message endpoints normalize supported aliases and bound abuse, rather than offering unrestricted directory search.
- Calls cap rooms at two participants, lease each participant, and scope media JWTs to the microphone. Data publishing is only enabled for multilingual calls. Do not set `LIVEKIT_STRICT_ADMISSION=1` for hosted V3 until the actual provider rejects raw, still-valid token replay after deletion. Keep public OAuth disabled until hosted client isolation passes independently.
- Internal OTP issuance requires a dedicated issuer credential distinct from the HMAC/delivery secret. Codes expire, have a bounded attempt limit, and are consumed atomically. Verification inbox records are not ordinary messages. Keep both keys in secret settings only.
- Request payloads are bounded; server responses with sensitive data disable caching. Browser UI renders message and caption text without HTML. Auth uses the maintained Supabase SDK and tab-scoped session persistence.
- Ordinary text has TLS in transit and provider storage protection. The service can read it. E2EE, audited device-key recovery, granular issuer profiles, and public third-party OAuth are outstanding.

Validate hosted claims, read and write policies, exactly scoped Vercel/LiveKit deployments, credential rotation, RPC grants and independent test accounts before enabling external identity features.
