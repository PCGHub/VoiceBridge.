# VoiceBridge V3 Web Push

## Preview activation

1. Verify that the preview branch uses an authorized Supabase database. Compare its migration history with the repository and apply the missing `supabase/migrations/202612040002_v3_web_push.sql` through the existing migration process. Do not change a production/shared database under preview-only authorization.
2. Generate a dedicated P-256 VAPID pair on a trusted machine using the pinned dependency. Redirect tool output to a protected local file rather than displaying it in a shared terminal.

   ```sh
   umask 077
   node --input-type=module -e "import { generateVAPIDKeys } from 'web-push'; process.stdout.write(JSON.stringify(generateVAPIDKeys()))" > voicebridge-preview-vapid.json
   ```

3. Set `ENABLE_V3_PUSH=1`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT` (use an organization-controlled support `mailto:` address) in Vercel for **Preview** and **only** `feature/voicebridge-v3-foundation`. Reuse the existing server-only Supabase service role and `CRON_SECRET`. Do not add push settings to the production environment. Preserve the working LiveKit configuration and keep multilingual and OAuth disabled. Deploy the branch as Preview. Key rotation requires re-registering older subscriptions.
4. Ensure the existing authenticated maintenance scheduler calls `GET /api/maintenance` with `Authorization: Bearer <CRON_SECRET>` against the preview at least once per minute. Fast dispatch after a committed dial or send uses Vercel's request lifetime. The scheduled drain is required for missed calls and retries. Vercel Hobby cron is unsuitable for one-minute jobs. Use an existing no-cost scheduler, or preview Supabase Cron and pg_net if available on the existing project. Keep the URL and bearer secret in the preview Vault and avoid placing their values in SQL text or logs. A protected Vercel preview also needs an approved server-to-server access method. A typical missing scheduler can be created in the preview only after configuring those Vault entries and checking for an existing job:

   ```sql
   select cron.schedule('voicebridge-preview-push', '* * * * *', $job$
     select net.http_get(
       url := (select decrypted_secret from vault.decrypted_secrets where name = 'voicebridge_preview_maintenance_url'),
       headers := jsonb_build_object(
         'Authorization',
         'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'voicebridge_preview_cron_secret')
       ),
       timeout_milliseconds := 25000
     );
   $job$);
   ```

   Verify a successful authenticated maintenance invocation before testing missed calls. Calls delayed by a scheduler outage can outlive the delivery window. Unprocessed queue entries expire automatically at the next maintenance run. Disable the feature and remove only the preview schedule if rolling back.

## Physical-device test

1. Sign in as different users on two devices. On the receiving device, open Identity → Background notifications, keep message previews off, and enable alerts. Use a stable HTTPS preview origin. On iPhone/iPad use iOS/iPadOS 16.4 or later, add the site to the Home Screen, and enable notifications from the installed app.
2. Lock the recipient's screen, dial their PCGH number, and verify one alert and **Calling…** on the caller. Tap the alert, confirm the correct incoming call UI opens, and check that **Ringing…** begins when the recipient UI receives and acknowledges the call. Tap Accept in the app, verify voice both ways, minimize, expand and end. Where action buttons appear, Decline opens the authenticated app and rejects only that active incoming call. Accept opens the app for the microphone confirmation gesture.
3. Repeat with the app backgrounded or closed. Cancel before opening an alert, then test expiry and an already-answered alert. Old alerts must offer no connection. Let a call expire and wait for the scheduled drain to test the missed-call alert. Test airplane mode and Wi-Fi/mobile switching separately.
4. Send a message to the backgrounded recipient. Verify one alert and the correct conversation when selected. Enable preview text and repeat, then mute messages and confirm the alert is suppressed. Test logout followed by sign-in to another account on the same browser, and test the original account on a second subscribed device.
5. Repeat on Android Chrome, Android installed PWA, desktop Chrome/Edge/Firefox, and iPhone Home Screen PWA. Record OS/browser versions, device lock and install state, provider receipt and actual device behavior separately.

## Platform and security boundaries

Notifications are OS-managed alerts. Background JavaScript, sound and vibration patterns, action buttons, lock-screen display and app badges vary by browser and OS. A closed browser or force-stopped app may not receive an alert. Web Push cannot reliably present a native-style continuous incoming ring or start microphone audio without bringing the app forward. Native Android and iOS integrations would be necessary for a reliable system call screen and native background call behavior.

Dispatch verifies current call state when claiming a job. A call can still end between claiming and delivery. Provider TTL, app reconciliation and the missed-call alert limit stale notifications, and the authenticated call RPC rejects stale acceptance. An existing lock-screen alert cannot be reliably recalled from all operating systems. Closed-client subscription renewal is reconciled on the next authenticated visit. Badge counts are device-local, and notification previews are opt-in. Web Push payload encryption does not provide end-to-end encryption for VoiceBridge messages. Audio, access tokens, and VAPID private keys are not included in push payloads.
