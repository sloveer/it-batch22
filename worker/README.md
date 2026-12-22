# Telegram chat Worker

This Cloudflare Worker is a stateless CORS proxy between the static GitHub Pages site and Telegram. It does not use KV, Durable Objects, or any other server-side storage. The bot token is a Worker secret and must never be placed in the repository or frontend.

The bot token included in earlier setup instructions should be considered compromised. Revoke it with BotFather and use a newly generated token; do not reuse the exposed token.

## Deploy

Create a Cloudflare account, install Wrangler (`npm install -g wrangler`), then run:

```sh
cd worker
wrangler login
wrangler secret put BOT_TOKEN
wrangler deploy
```

`ADMIN_CHAT_ID` is configured in `[vars]` in `wrangler.toml`. Start a conversation with the bot from the admin account, and remove any webhook previously configured for the bot because this Worker polls with `getUpdates`. Copy the deployed Worker URL into `CONFIG.WORKER_URL` in `../index.html` and publish the site.

## Endpoints

- `POST /api/send` — JSON `{ student_id, student_name, text }`; sends an admin message prefixed with `[sid:<student_id>]`.
- `POST /api/send_file` — multipart `file`, `student_id`, `student_name`, optional `caption`; uploads a photo, video, audio file, or document to Telegram with the student marker in its caption.
- `GET /api/poll?student_id=<id>&offset=<n>` — calls Telegram `getUpdates` and returns only admin replies to messages marked for that student, plus `next_offset`.
- `GET /api/media?file_id=<id>` — gets the Telegram file path and redirects to Telegram's file URL.

The browser stores its own message cache and update offset in localStorage. There is no shared chat history across browsers or devices. Telegram `getUpdates` offsets are global to the bot: one student's browser can advance the offset and acknowledge updates before another student's browser polls, so this stateless design cannot guarantee that every student will receive their own reply. If reliable multi-student delivery is required, use shared server-side storage/queueing or a webhook-based backend.

The media endpoint uses a redirect to Telegram's file URL as requested. That redirect URL contains the bot token; it is not embedded in this repository or frontend source, but it can be visible in browser network tooling and should be treated as sensitive.

## Limits and security

Uploads are limited to 10 MiB. CORS is open to all origins as required, which is not authentication. Student IDs and names are supplied by the client and can be impersonated. Add an identity provider and server-side admission policy before using this for private or high-volume communications.

Never commit a bot token. If exposed, revoke it with BotFather and replace the Cloudflare Worker secret:

```sh
wrangler secret put BOT_TOKEN
```
