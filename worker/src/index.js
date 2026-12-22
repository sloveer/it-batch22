// ⚠️ لا تكتب BOT_TOKEN هنا. استخدم: wrangler secret put BOT_TOKEN
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

const MAX_MESSAGE_LENGTH = 4096;
const MAX_CAPTION_LENGTH = 800;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MESSAGE_PREFIX = "📩 رسالة جديدة";

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function errorResponse(message, status = 400) {
  return jsonResponse({ ok: false, error: message }, status);
}

function endpointErrorResponse(endpoint, error, env) {
  let details = error instanceof Error ? error.message : String(error);
  if (env.BOT_TOKEN) details = details.split(env.BOT_TOKEN).join("[redacted]");
  details = details.replace(/[\r\n]/g, " ").slice(0, 240) || "Unknown error";
  console.error(`${endpoint} failed: ${details}`);
  return errorResponse(`تعذر إكمال الطلب حالياً: ${details}`, 502);
}

function validStudentId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(value);
}

function studentHeader(name, studentId) {
  const safeName = String(name || "").replace(/[\r\n]/g, " ").trim().slice(0, 120) || "طالب";
  return `${MESSAGE_PREFIX}\n👤 ${safeName}\n🆔 ${studentId}`;
}

async function telegramRequest(env, method, fields) {
  if (!env.BOT_TOKEN || !env.ADMIN_CHAT_ID) {
    throw new Error("Telegram is not configured");
  }
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && value !== null) form.append(key, value);
  }
  const response = await fetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`,
    { method: "POST", body: form },
  );
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok) {
    const description = typeof payload?.description === "string"
      ? payload.description.slice(0, 180)
      : `HTTP ${response.status}`;
    throw new Error(`Telegram API error: ${description}`);
  }
  return payload.result;
}

async function rateLimit(env, studentId, ip, action) {
  const studentLimit = action === "send" ? 10 : 60;
  const ipLimit = action === "send" ? 30 : 180;
  const minute = Math.floor(Date.now() / 60_000);
  const buckets = [
    [`rate:${action}:student:${studentId}:${minute}`, studentLimit],
    [`rate:${action}:ip:${ip}:${minute}`, ipLimit],
  ];
  for (const [key, limit] of buckets) {
    const count = Number(await env.CHAT_KV.get(key)) || 0;
    if (count >= limit) return false;
  }
  for (const [key] of buckets) {
    const count = Number(await env.CHAT_KV.get(key)) || 0;
    await env.CHAT_KV.put(key, String(count + 1), { expirationTtl: 120 });
  }
  return true;
}

async function rateLimitIp(env, ip, action, limit) {
  const minute = Math.floor(Date.now() / 60_000);
  const key = `rate:${action}:ip:${ip}:${minute}`;
  const count = Number(await env.CHAT_KV.get(key)) || 0;
  if (count >= limit) return false;
  await env.CHAT_KV.put(key, String(count + 1), { expirationTtl: 120 });
  return true;
}

function makeMessageId() {
  const random = new Uint16Array(1);
  crypto.getRandomValues(random);
  return Date.now() * 1000 + (random[0] % 1000);
}

async function saveMessage(env, studentId, message) {
  const id = makeMessageId();
  const saved = { id, ts: new Date().toISOString(), ...message };
  await env.CHAT_KV.put(`chat:${studentId}:${String(id).padStart(16, "0")}`, JSON.stringify(saved));
  const current = Number(await env.CHAT_KV.get(`last_seq:${studentId}`)) || 0;
  if (id > current) await env.CHAT_KV.put(`last_seq:${studentId}`, String(id));
  return saved;
}

async function storeTelegramMapping(env, telegramMessageId, studentId, studentName) {
  await env.CHAT_KV.put(
    `msg_map:${telegramMessageId}`,
    `${studentId}|${String(studentName).replace(/[\r\n]/g, " ").slice(0, 120)}`,
  );
}

async function sendText(request, env) {
  const length = Number(request.headers.get("Content-Length")) || 0;
  if (length > 16_384) return errorResponse("حجم الطلب أكبر من المسموح.", 413);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse("تعذر قراءة بيانات الرسالة.");
  }
  const { student_id: studentId, student_name: studentName, text } = body || {};
  if (!validStudentId(studentId)) return errorResponse("رقم الطالب غير صالح.");
  if (typeof text !== "string" || !text.trim() || text.length > MAX_MESSAGE_LENGTH) {
    return errorResponse(`يجب أن تكون الرسالة بين حرف واحد و${MAX_MESSAGE_LENGTH} حرف.`);
  }
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!await rateLimit(env, studentId, ip, "send")) {
    return errorResponse("تم تجاوز حد الإرسال مؤقتاً. حاول بعد دقيقة.", 429);
  }

  const header = studentHeader(studentName, studentId);
  let sent;
  if (`${header}\n💬 ${text.trim()}`.length <= MAX_MESSAGE_LENGTH) {
    sent = await telegramRequest(env, "sendMessage", {
      chat_id: env.ADMIN_CHAT_ID,
      text: `${header}\n💬 ${text.trim()}`,
    });
    await storeTelegramMapping(env, sent.message_id, studentId, studentName);
  } else {
    const headerMessage = await telegramRequest(env, "sendMessage", {
      chat_id: env.ADMIN_CHAT_ID,
      text: header,
    });
    await storeTelegramMapping(env, headerMessage.message_id, studentId, studentName);
    sent = await telegramRequest(env, "sendMessage", {
      chat_id: env.ADMIN_CHAT_ID,
      text: text.trim(),
    });
    await storeTelegramMapping(env, sent.message_id, studentId, studentName);
  }
  const message = await saveMessage(env, studentId, {
    sender: "user",
    text: text.trim(),
    file_type: "",
    file_telegram_id: "",
    file_name: "",
    file_size: 0,
  });
  return jsonResponse({ ok: true, id: message.id, message });
}

function getTelegramFile(result, mediaType) {
  if (mediaType === "photo") {
    const photos = Array.isArray(result.photo) ? result.photo : [];
    return photos[photos.length - 1] || null;
  }
  return result[mediaType] || null;
}

async function sendFile(request, env) {
  const contentLength = Number(request.headers.get("Content-Length")) || 0;
  if (contentLength > MAX_FILE_BYTES + 256 * 1024) {
    return errorResponse("الحد الأقصى لحجم الملف 10 ميغابايت.", 413);
  }
  let form;
  try {
    form = await request.formData();
  } catch {
    return errorResponse("تعذر قراءة الملف المرفق.");
  }
  const file = form.get("file");
  const studentId = form.get("student_id");
  const studentName = form.get("student_name");
  const caption = form.get("caption") || "";
  if (!validStudentId(studentId)) return errorResponse("رقم الطالب غير صالح.");
  if (!(file instanceof File) || !file.size) return errorResponse("لم يتم اختيار ملف صالح.");
  if (file.size > MAX_FILE_BYTES) return errorResponse("الحد الأقصى لحجم الملف 10 ميغابايت.", 413);
  if (typeof caption !== "string" || caption.length > MAX_CAPTION_LENGTH) {
    return errorResponse(`يجب ألا يتجاوز وصف الملف ${MAX_CAPTION_LENGTH} حرف.`);
  }
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!await rateLimit(env, studentId, ip, "send")) {
    return errorResponse("تم تجاوز حد الإرسال مؤقتاً. حاول بعد دقيقة.", 429);
  }

  const mime = file.type || "application/octet-stream";
  const mediaType = mime.startsWith("image/") ? "photo"
    : mime.startsWith("video/") ? "video"
      : mime.startsWith("audio/") ? "audio" : "document";
  const telegramMethod = mediaType === "photo" ? "sendPhoto"
    : mediaType === "video" ? "sendVideo"
      : mediaType === "audio" ? "sendAudio" : "sendDocument";
  const fieldName = mediaType === "photo" ? "photo"
    : mediaType === "video" ? "video"
      : mediaType === "audio" ? "audio" : "document";
  const title = studentHeader(studentName, studentId);
  const telegramCaption = `${title}${caption.trim() ? `\n💬 ${caption.trim()}` : ""}`;
  if (telegramCaption.length > 1024) return errorResponse("وصف الملف طويل جداً لإرساله إلى Telegram.");
  const telegramFile = await telegramRequest(env, telegramMethod, {
    chat_id: env.ADMIN_CHAT_ID,
    [fieldName]: file,
    caption: telegramCaption,
  });
  const fileInfo = getTelegramFile(telegramFile, mediaType);
  if (!fileInfo?.file_id) throw new Error("Telegram did not return a file identifier");
  await storeTelegramMapping(env, telegramFile.message_id, studentId, studentName);
  await env.CHAT_KV.put(`media:${fileInfo.file_id}`, studentId);
  const message = await saveMessage(env, studentId, {
    sender: "user",
    text: caption.trim(),
    file_type: mediaType,
    file_telegram_id: fileInfo.file_id,
    file_name: file.name.slice(0, 255),
    file_size: file.size,
  });
  return jsonResponse({ ok: true, id: message.id, message });
}

function parseTelegramFile(message) {
  if (Array.isArray(message.photo) && message.photo.length) {
    return { type: "photo", file: message.photo[message.photo.length - 1], name: "photo.jpg" };
  }
  for (const [key, type] of [["video", "video"], ["audio", "audio"], ["voice", "voice"], ["document", "document"]]) {
    if (message[key]?.file_id) {
      return {
        type,
        file: message[key],
        name: message[key].file_name || (type === "voice" ? "voice.ogg" : `${type}-attachment`),
      };
    }
  }
  return null;
}

async function saveAdminReply(env, update) {
  const message = update.message;
  if (!message || String(message.chat?.id) !== String(env.ADMIN_CHAT_ID) || !message.reply_to_message?.message_id) return;
  const mapping = await env.CHAT_KV.get(`msg_map:${message.reply_to_message.message_id}`);
  if (!mapping) return;
  const separator = mapping.indexOf("|");
  const studentId = separator < 0 ? "" : mapping.slice(0, separator);
  if (!validStudentId(studentId)) return;
  const text = message.text || message.caption || "";
  const attachment = parseTelegramFile(message);
  if (!text && !attachment) return;
  if (attachment) await env.CHAT_KV.put(`media:${attachment.file.file_id}`, studentId);
  await saveMessage(env, studentId, {
    sender: "admin",
    text: text.slice(0, MAX_MESSAGE_LENGTH),
    file_type: attachment?.type || "",
    file_telegram_id: attachment?.file.file_id || "",
    file_name: attachment?.name || "",
    file_size: attachment?.file.file_size || 0,
  });
}

async function saveAdminBroadcast(env, update) {
  const message = update.message;
  if (!message || String(message.chat?.id) !== String(env.ADMIN_CHAT_ID) || message.reply_to_message?.message_id) return;
  const text = message.text || message.caption || "";
  if (!text.trim()) return;
  const ts = Date.now();
  const broadcast = {
    text: text.trim().slice(0, MAX_MESSAGE_LENGTH),
    ts,
    expires_at: ts + 86_400_000,
  };
  await env.CHAT_KV.put("broadcast:active", JSON.stringify(broadcast), { expirationTtl: 86_400 });
}

async function cleanupExpiredBroadcast(env) {
  const value = await env.CHAT_KV.get("broadcast:active");
  if (!value) return;
  let broadcast;
  try {
    broadcast = JSON.parse(value);
  } catch {
    await env.CHAT_KV.delete("broadcast:active");
    return;
  }
  if (Number(broadcast.expires_at) <= Date.now()) await env.CHAT_KV.delete("broadcast:active");
}

async function processTelegramUpdates(env) {
  const offset = Number(await env.CHAT_KV.get("offset")) || 0;
  const query = new URLSearchParams({ timeout: "0", allowed_updates: JSON.stringify(["message"]) });
  if (offset > 0) query.set("offset", String(offset));
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getUpdates?${query}`);
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok || !Array.isArray(payload.result)) {
    throw new Error("Telegram update polling failed");
  }
  for (const update of payload.result) {
    if (!Number.isInteger(update.update_id)) continue;
    const seenKey = `tg_update:${update.update_id}`;
    if (!await env.CHAT_KV.get(seenKey)) {
      await saveAdminReply(env, update);
      await saveAdminBroadcast(env, update);
      await env.CHAT_KV.put(seenKey, "1", { expirationTtl: 7 * 24 * 60 * 60 });
    }
    await env.CHAT_KV.put("offset", String(update.update_id + 1));
  }
}

async function listStudentMessages(env, studentId, after) {
  const prefix = `chat:${studentId}:`;
  const messages = [];
  let cursor;
  do {
    const page = await env.CHAT_KV.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const item of page.keys) {
      const id = Number(item.name.slice(prefix.length));
      if (Number.isFinite(id) && id > after) {
        const value = await env.CHAT_KV.get(item.name);
        if (value) messages.push(JSON.parse(value));
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && messages.length < 1000);
  messages.sort((left, right) => Number(left.id) - Number(right.id));
  const lastMessage = messages.reduce((maximum, message) => Math.max(maximum, Number(message.id) || 0), 0);
  return { messages: messages.slice(0, 1000), last_seq: Math.max(after, lastMessage) };
}

export class ChatPoller {
  constructor(state, env) {
    this.env = env;
    this.tail = Promise.resolve();
    this.lastUpdateCheck = 0;
  }

  fetch(request) {
    const task = this.tail.then(() => this.handle(request));
    this.tail = task.catch(() => undefined);
    return task;
  }

  async handle(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ ok: false, error: "Invalid poll request" }), { status: 400 });
    }
    if (body?.action === "refresh") {
      try {
        if (Date.now() - this.lastUpdateCheck >= 750) {
          this.lastUpdateCheck = Date.now();
          await processTelegramUpdates(this.env);
        }
        await cleanupExpiredBroadcast(this.env);
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
        });
      } catch (error) {
        console.error("Telegram refresh failed:", error.message);
        return new Response(JSON.stringify({ ok: false }), { status: 502 });
      }
    }
    const studentId = body?.student_id;
    const after = Number(body?.after) || 0;
    if (!validStudentId(studentId) || !Number.isSafeInteger(after) || after < 0) {
      return new Response(JSON.stringify({ ok: false, error: "Invalid poll parameters" }), { status: 400 });
    }
    try {
      await cleanupExpiredBroadcast(this.env);
      if (Date.now() - this.lastUpdateCheck >= 750) {
        this.lastUpdateCheck = Date.now();
        await processTelegramUpdates(this.env);
      }
      await this.env.CHAT_KV.put(`last_seen:${studentId}`, new Date().toISOString(), { expirationTtl: 30 * 24 * 60 * 60 });
      const result = await listStudentMessages(this.env, studentId, after);
      return new Response(JSON.stringify({ ok: true, ...result }), {
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
      });
    } catch (error) {
      console.error("Chat poll failed:", error.message);
      return new Response(JSON.stringify({ ok: false, error: "تعذر جلب الرسائل حالياً." }), { status: 502 });
    }
  }
}

async function pollStudent(request, env, studentId, url) {
  if (!validStudentId(studentId)) return errorResponse("رقم الطالب غير صالح.");
  const after = Number(url.searchParams.get("after") || 0);
  if (!Number.isSafeInteger(after) || after < 0) return errorResponse("مؤشر الرسائل غير صالح.");
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!await rateLimit(env, studentId, ip, "poll")) {
    return errorResponse("عدد طلبات التحديث مرتفع. حاول بعد دقيقة.", 429);
  }
  const poller = env.CHAT_POLLERS.get(env.CHAT_POLLERS.idFromName("telegram-updates"));
  const result = await poller.fetch("https://chat-poller/poll", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ student_id: studentId, after }),
  });
  const body = await result.json().catch(() => ({ ok: false, error: "تعذر جلب الرسائل." }));
  return jsonResponse(body, result.status);
}

async function getMedia(request, env, fileId, url) {
  const studentId = url.searchParams.get("student_id") || "";
  if (!validStudentId(studentId) || !fileId || fileId.length > 1024) return errorResponse("الملف غير موجود.", 404);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!await rateLimit(env, studentId, ip, "media")) return errorResponse("عدد طلبات التنزيل مرتفع.", 429);
  const owner = await env.CHAT_KV.get(`media:${fileId}`);
  if (owner !== studentId) return errorResponse("الملف غير موجود.", 404);
  const telegram = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const result = await telegram.json().catch(() => null);
  if (!telegram.ok || !result?.ok || !result.result?.file_path) return errorResponse("تعذر تحميل الملف.", 502);
  const media = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${result.result.file_path}`);
  if (!media.ok) return errorResponse("تعذر تحميل الملف.", 502);
  const contentType = media.headers.get("Content-Type") || "application/octet-stream";
  const safeType = /^(image|video|audio)\//.test(contentType) ? contentType : "application/octet-stream";
  return new Response(media.body, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": safeType,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": safeType === "application/octet-stream" ? "attachment" : "inline",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (!env.CHAT_KV) return errorResponse("خدمة الدردشة غير مهيأة.", 503);
    try {
      if (request.method === "GET" && url.pathname === "/api/broadcast") {
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        if (!await rateLimitIp(env, ip, "broadcast", 180)) return errorResponse("عدد طلبات البث مرتفع.", 429);
        if (env.CHAT_POLLERS) {
          const poller = env.CHAT_POLLERS.get(env.CHAT_POLLERS.idFromName("telegram-updates"));
          const refresh = await poller.fetch("https://chat-poller/refresh", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "refresh" }),
          });
          if (!refresh.ok) return errorResponse("تعذر تحديث البث حالياً.", 502);
        }
        await cleanupExpiredBroadcast(env);
        const value = await env.CHAT_KV.get("broadcast:active");
        if (!value) return jsonResponse({ active: false });
        const broadcast = JSON.parse(value);
        return jsonResponse({
          active: true,
          text: String(broadcast.text || "").slice(0, MAX_MESSAGE_LENGTH),
          ts: Number(broadcast.ts) || 0,
          expires_at: Number(broadcast.expires_at) || 0,
        });
      }
      if (request.method === "POST" && url.pathname === "/api/send") {
        try {
          return await sendText(request, env);
        } catch (error) {
          return endpointErrorResponse("/api/send", error, env);
        }
      }
      if (request.method === "POST" && url.pathname === "/api/send_file") {
        try {
          return await sendFile(request, env);
        } catch (error) {
          return endpointErrorResponse("/api/send_file", error, env);
        }
      }
      if (request.method === "GET" && url.pathname === "/api/poll") {
        if (!env.CHAT_POLLERS) return errorResponse("خدمة الدردشة غير مهيأة.", 503);
        return await pollStudent(request, env, url.searchParams.get("student_id") || "", url);
      }
      const mediaMatch = url.pathname.match(/^\/api\/media\/(.+)$/);
      if (request.method === "GET" && mediaMatch) {
        let fileId;
        try {
          fileId = decodeURIComponent(mediaMatch[1]);
        } catch {
          return errorResponse("معرف الملف غير صالح.", 400);
        }
        return await getMedia(request, env, fileId, url);
      }
      return errorResponse("المسار غير موجود.", 404);
    } catch (error) {
      console.error("Chat request failed:", error.message);
      return errorResponse("تعذر إكمال الطلب حالياً.", 502);
    }
  },
};
