# Azure Speech integration progress

## Baseline

- V2 branch baseline: `988fad2537da9b5ea407803a1b65876c4d611f2d`.
- The owner verified two-device original audio and room controls. The current browser client expects a separately configured WebSocket worker.
- The checkout is current with the remote. The public configuration probe returned a proxy CONNECT 403. Azure and Vercel credentials are absent from the task shell. Production variable values were not read.
- Added the three recovery documents in this checkpoint. Next, implement a bounded, room-authorized Azure adapter without replacing the existing room or original-voice paths.
