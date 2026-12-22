# Telegram chat Worker

This Worker proxies the static GitHub Pages chat to Telegram. The bot token is a secret and must never be placed in this repository, in the page source, or in a URL. **The token pasted in the setup request is exposed; revoke it with BotFather and create a replacement before deploying. Do not reuse the exposed token.**

## Deploy

1. Create a Cloudflare account at <https://dash.cloudflare.com/sign-up>.
2. Install Wrangler and sign in:

   ```sh
   npm install -g wrangler
   wrangler login
   ```

3. From this directory, create the KV namespace:

   ```sh
   cd worker
   wrangler kv namespace create CHAT_KV
   ```

   Copy the returned namespace ID into `wrangler.toml`, replacing `REPLACE_WITH_CHAT_KV_NAMESPACE_ID`.

4. Add the newly rotated bot token and the administrator chat ID as Worker secrets. Wrangler prompts for each value:

   ```sh
   wrangler secret put BOT_TOKEN
   wrangler secret put ADMIN_CHAT_ID
   ```

   Enter the new token from BotFather and the administrator's chat ID (`6892621798`). Do not pass either secret as a command-line argument.

5. Deploy the Worker and its Durable Object migration:

   ```sh
   wrangler deploy
   ```

6. Copy the `workers.dev` URL shown by Wrangler into `CONFIG.WORKER_URL` at the top of the inline script in `../index.html`, then publish the updated site.
7. Open the bot in Telegram and send `/start` from the administrator account at least once. This Worker uses `getUpdates`; remove any webhook previously configured for this bot before testing. Admin replies must use Telegram's **Reply** action on the bot message; unthreaded messages are ignored.

## Endpoints

- `POST /api/send` — JSON `{ student_id, student_name, text }`
- `POST /api/send_file` — multipart fields `file`, `student_id`, `student_name`, and optional `caption`
- `GET /api/poll?student_id=...&after=...` — messages newer than the supplied sequence
- `GET /api/media/<file_id>?student_id=...` — streams a file through the Worker so the bot token is not exposed in a Telegram redirect URL

The `ChatPoller` Durable Object serializes Telegram `getUpdates` processing across concurrent student polls; message bodies and Telegram file ownership are stored in the `CHAT_KV` namespace. File uploads are limited to 10 MiB. The Worker applies best-effort limits of 10 sends/minute and 60 polls/minute per student (with additional per-IP limits); the higher poll allowance supports the 2.5-second client polling interval. KV counters are not an authentication mechanism.

## Security notes

CORS is open as requested, but CORS does not authenticate callers. Student IDs and names are supplied by the static client and are not proof of identity. Rate limits reduce accidental or automated abuse but cannot prevent impersonation or a determined denial-of-service attack. For private or high-volume use, add an identity provider and Cloudflare Turnstile or a stronger server-side admission policy before enabling the public URL.

Keep the bot token and `ADMIN_CHAT_ID` in Worker secrets only. If a token is ever pasted into chat, a terminal command, source control, or a public issue, revoke it with BotFather immediately and deploy a new secret.

## Test after deployment

Use the site over HTTPS. Send a short message from a student profile, verify Telegram displays the supplied student name and ID, then reply to that bot message in Telegram. The student's chat should receive the reply on its next 2.5-second poll. Repeat with an image and a document; never test with the revoked token.
