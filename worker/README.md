# Telegram chat Worker

This Worker proxies the static GitHub Pages chat to Telegram. The bot token is a secret and must never be placed in this repository, in the page source, or in a URL. **The token pasted in the setup request is exposed; revoke it with BotFather and create a replacement before deploying. Do not reuse the exposed token.**

## Deploy

Create a free Cloudflare account at <https://dash.cloudflare.com/sign-up>, install Wrangler with `npm install -g wrangler`, and then run these commands in order:

```sh
cd worker
wrangler login
wrangler kv:namespace create CHAT_KV
wrangler secret put BOT_TOKEN
wrangler secret put ADMIN_CHAT_ID
wrangler deploy
```

Copy the KV namespace ID from the create command into `wrangler.toml`, replacing `REPLACE_WITH_CHAT_KV_NAMESPACE_ID`. When prompted, paste the **newly rotated** token from BotFather and enter administrator chat ID `6892621798`; do not pass either value as a command-line argument, and never save the bot token in a file. The `.env.example` is a checked-in template with an empty token field and is not loaded by Wrangler. Open the bot in Telegram and send `/start` from the administrator account at least once. This Worker uses `getUpdates`; remove any webhook previously configured for this bot before testing. Copy the deployed `workers.dev` URL into `CONFIG.WORKER_URL` at the top of the inline script in `../index.html`, then publish the updated site.

## Endpoints

- `POST /api/send` — JSON `{ student_id, student_name, text }`
- `POST /api/send_file` — multipart fields `file`, `student_id`, `student_name`, and optional `caption`
- `GET /api/poll?student_id=...&after=...` — messages newer than the supplied sequence
- `GET /api/broadcast` — the current admin broadcast, if it has not expired
- `GET /api/media/<file_id>?student_id=...` — streams a file through the Worker so the bot token is not exposed in a Telegram redirect URL

The `ChatPoller` Durable Object serializes Telegram `getUpdates` processing across concurrent student polls; message bodies and Telegram file ownership are stored in the `CHAT_KV` namespace. File uploads are limited to 10 MiB. The Worker applies best-effort limits of 10 sends/minute and 60 polls/minute per student (with additional per-IP limits); the higher poll allowance supports the 2.5-second client polling interval. KV counters are not an authentication mechanism.

## Admin broadcasts

Send a normal text message to the bot without replying to a student's message to publish it in the site's home-page ticker for 24 hours. The latest broadcast replaces any earlier one. Reply to a student's Telegram message with Telegram's **Reply** action to deliver a private response to that student; a reply is never treated as a broadcast. Expired broadcasts are removed during student polling and are also filtered from the public endpoint.

## Security notes

CORS is open as requested, but CORS does not authenticate callers. Student IDs and names are supplied by the static client and are not proof of identity. Rate limits reduce accidental or automated abuse but cannot prevent impersonation or a determined denial-of-service attack. For private or high-volume use, add an identity provider and Cloudflare Turnstile or a stronger server-side admission policy before enabling the public URL.

Keep the bot token and `ADMIN_CHAT_ID` in Worker secrets only. If a token is ever pasted into chat, a terminal command, source control, or a public issue, revoke it with BotFather immediately and deploy a new secret.

## Test after deployment

Use the site over HTTPS. Send a short message from a student profile, verify Telegram displays the supplied student name and ID, then reply to that bot message in Telegram. The student's chat should receive the reply on its next 2.5-second poll. Repeat with an image and a document; never test with the revoked token.
