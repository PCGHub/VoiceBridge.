# Azure Speech verification

The owner confirmed original audio, invitation joining and device controls on two devices. Live Azure and deployment validation are pending. The task shell's request to the Vercel domain returned a CONNECT 403, and Azure and Vercel credentials were absent from that shell.

## Local Azure adapter checks

- `npm test` passed 11 tests. The new endpoint cases use an injected provider and cover missing or invalid membership, cross-origin traffic, oversized audio, wrong voice language, capacity/quota refusal, event order, and rejection after room termination.
- `npm run build` passed. The local PostgreSQL migration test confirmed the quota RPC is unavailable to anon, available to service_role, and serializes leases.
- Azure service inference, physical-device measurements, Azure quota exhaustion, and deployed preview tests have not run. No Azure latency or verified provider-quota numbers are reported.
