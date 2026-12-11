# VoiceBridge V3 preview deployment

## Verified deployment history

GitHub reports that the V3 checks workflow passed at `17a1ed9`, while the intended Vercel project reported a failed deployment for the same commit. The repository also has a separate GitHub status for a project named `pcgh-voicebridge`. Verify that the selected project is specifically `pcgh-voicebridge-v2` in the existing team and that the V3 branch is not the production branch before assigning an alias or deploying. [GitHub Actions](https://github.com/PCGHub/VoiceBridge./actions/runs/47134673051) · [Failed Vercel deployment](https://vercel.com/pcgrowthhub-2263s-projects/pcgh-voicebridge-v2/AnHXF4ueoPcg6Uh5j9D2z6vuXTdV)

The intended project succeeded with 11 API entry points at `cece931e` and with 12 at `2471a774`. Its status first failed at 13 when the messaging endpoint was added in `4d8110f0`, and the branch still had 13 entry points at `17a1ed9`. This is consistent with the Vercel Hobby deployment function limit. The provider build logs were unavailable, so the specific reported failure remains unverified. [Vercel Functions limits](https://vercel.com/docs/functions/limitations)

The workspace could read GitHub statuses and CI history. Requests to the Vercel API and hosting domain, Supabase project and management API, and Render health and management endpoints received outbound proxy 403 responses. No Vercel, Supabase, LiveKit, Render, or Azure credentials were available in the shell. Hosted schemas, plan details, health, routes, and any new preview remain unverified.

## Preview prerequisites

- Use the existing dedicated Vercel project and its Preview environment. The name, team, and IDs in the brief are references until independently checked with the connected account. Do not promote, use `--prod`, change the production domain, or enable additional billing.
- Keep Deployment Protection enabled. Give authorized testers access through Vercel's existing access controls, and use independent verified test accounts for the application itself.
- Configure Node.js 22.x and run `npm ci`, `npm test`, and `npm run build`. The static output includes the separate V3 dashboard, V2.2 invitation frontend, LiveKit SDK, and a same-origin Supabase browser SDK with bundled notices.
- Check which migrations are already applied using the linked Supabase project's catalog and migration history. The SQL under `identity/v3_*.sql` includes historical schema records. Apply only the missing reviewed migrations and preserve all records. Do not reset the database or replay historical CREATE TABLE statements against existing tables.
- Keep the public PUN identity provider and third-party OAuth client registration disabled until role-specific API and database isolation pass with real provider-issued credentials.

## Preview configuration

| Setting | Purpose |
| --- | --- |
| `SUPABASE_URL` | Verified dedicated VoiceBridge Supabase project URL. |
| `SUPABASE_PUBLISHABLE_KEY` or `SUPABASE_ANON_KEY` | Public key for sign-in and the browser SDK. Configure allowed auth redirect URLs for the preview origin. |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-side access for V3 state transitions and V2.2 room RPCs. Store in Preview secrets. |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Existing LiveKit media configuration. Store both key and secret in server settings. |
| `LIVEKIT_STRICT_ADMISSION` | Set to `1` for V3 preview only after proving the provider rejects raw unexpired tokens after the room is deleted. Hosted direct calls otherwise stay disabled. |
| `ENABLE_V3_SWEEP` | Set to `1` after the call lifecycle migration to include direct calls in the existing authenticated maintenance endpoint. |
| `INTERNAL_VERIFICATION_SECRET`, `INTERNAL_VERIFICATION_ISSUER_TOKEN` | Separate, server-only internal OTP protection and issuer credentials. Leave unset to disable verification until configured. |
| `PUBLIC_ORIGIN` | Exact HTTPS preview origin for same-origin checks on applicable APIs. |
| `AZURE_SPEECH_KEY`, `AZURE_SPEECH_REGION` | Existing speech credentials and region. Check SKU and usage limits through the provider. |
| `ENABLE_V3_MULTILINGUAL` | Keep unset while validating normal calls. Enable `1` only on the preview for direct bilingual acceptance tests. |
| `SPEECH_WS_URL`, `SPEECH_TOKEN_SECRET` | Existing optional V2.2 local speech worker, where deployed. |
| `CRON_SECRET` | Existing authenticated maintenance endpoint secret, where scheduled. |
| `TRANSLATION_URL`, `TRANSLATION_API_KEY` | Existing optional Apertium fallback service. Verify the Render endpoint with the permitted runtime. |

Never paste keys or tokens into deployment logs, issue comments, shell history, or test reports. Use the project's secret store and preview-only configuration.

## Deploy and smoke test

1. In the connected Vercel project, inspect the previous failure's build log and confirm the root cause. Confirm the V3 branch and exact commit, select Preview, and keep the existing production deployment and aliases untouched.
2. Verify the V3 scope in the Supabase project and apply the missing reviewed migrations. Check anon/authenticated/service-role grants and RLS with test accounts.
3. Deploy the exact V3 commit to a restricted preview. Record the deployment ID, commit and Ready status from the connected provider.
4. Verify `/v3`, `/v3/`, `/v3/supabase.js`, `/`, `/call`, and anonymous rejection from the direct media, messages and verification routes. Inspect the browser's origin and audio permission state.
5. Complete the acceptance checklist with two real accounts and physical devices. Validate the V2.2 fallback independently, record failures and remove only explicitly isolated test data.

Use the previous Ready preview as the rollback target if this preview fails. Keep database changes additive and preserve the schema and rows; if needed, disable the preview or its feature flags and use a reviewed forward fix. Production promotion remains separate.

### Identity bootstrap diagnostics

The V3 browser uses `/api/v3/identity-config` directly. The original
`/api/identity-config` route remains available. A protected Preview operator
can inspect the endpoint from an authorized session without copying its
configuration response. Runtime logs contain only a fixed reason code:

| Code | Check in the existing VoiceBridge Preview project |
| --- | --- |
| `VOICEBRIDGE_AUTH_URL_MISSING` / `VOICEBRIDGE_AUTH_URL_INVALID` | Confirm `SUPABASE_URL` is the existing VoiceBridge V3 HTTPS origin, with no credentials or path. |
| `VOICEBRIDGE_AUTH_PUBLIC_KEY_MISSING` / `VOICEBRIDGE_AUTH_PUBLIC_KEY_INVALID` | Confirm `SUPABASE_PUBLISHABLE_KEY` or the legacy `SUPABASE_ANON_KEY` is a valid public key from that same project. |
| `VOICEBRIDGE_AUTH_ENDPOINT_UNAVAILABLE` | Verify Deployment Protection access, the function route and Vercel runtime status. |
| `VOICEBRIDGE_AUTH_CONFIG_UNAVAILABLE` | Review the Vercel function failure for the exact Preview commit. |

A successful bootstrap verifies only that the URL and public key have valid
forms. Confirm project and key pairing in the authorized Supabase dashboard,
then validate Auth and PUN lifecycle using approved accounts on Preview.
Keep the existing VoiceBridge account store, exact Preview redirect URL,
and server credentials. Never substitute the standalone NetBridge project.
