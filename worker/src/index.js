// ⚠️ لا تكتب BOT_TOKEN هنا. أضفه باستخدام: wrangler secret put BOT_TOKEN
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

const MAX_MESSAGE_LENGTH = 4096;
const MAX_CAPTION_LENGTH = 800;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const STUDENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(message, status = 400) {
  return jsonResponse({ ok: false, error: message }, status);
}

function logError(endpoint, error, env) {
  let message = error instanceof Error ? error.message : String(error);
  if (env.BOT_TOKEN) message = message.split(env.BOT_TOKEN).join("[redacted]");
  message = message.replace(/[\r\n]/g, " ").slice(0, 240);
  console.error(`${endpoint} failed: ${message}`);
  return message || "Unknown error";
}

function validateStudentId(studentId) {
  return typeof studentId === "string" && STUDENT_ID_PATTERN.test(studentId);
}

function cleanStudentName(name) {
  return String(name || "طالب").replace(/[\r\n]/g, " ").trim().slice(0, 120) || "طالب";
}

async function telegramRequest(env, method, fields) {
  if (!env.BOT_TOKEN || !env.ADMIN_CHAT_ID) {
    throw new Error("Telegram is not configured: set BOT_TOKEN secret and ADMIN_CHAT_ID var");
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
    throw new Error(`Telegram API error (${method}): ${description}`);
  }
  return payload.result;
}

async function sendMessage(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON request body.");
  }
  const { student_id: studentId, student_name: studentName, text } = body || {};
  if (!validateStudentId(studentId)) return errorResponse("Invalid student_id.");
  if (typeof text !== "string" || !text.trim() || text.length > MAX_MESSAGE_LENGTH) {
    return errorResponse(`text must contain 1-${MAX_MESSAGE_LENGTH} characters.`);
  }

  const safeName = cleanStudentName(studentName);
  const telegramMessage = `[sid:${studentId}] ${safeName}: ${text.trim()}`;
  if (telegramMessage.length > 4096) return errorResponse("The Telegram message is too long.");
  const sent = await telegramRequest(env, "sendMessage", {
    chat_id: env.ADMIN_CHAT_ID,
    text: telegramMessage,
  });
  return jsonResponse({ ok: true, message_id: sent.message_id });
}

function getTelegramFile(result, mediaType) {
  if (mediaType === "photo") {
    const photos = Array.isArray(result.photo) ? result.photo : [];
    return photos[photos.length - 1] || null;
  }
  return result[mediaType] || null;
}

async function sendFile(request, env) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return errorResponse("Invalid multipart request.");
  }
  const file = form.get("file");
  const studentId = form.get("student_id");
  const studentName = cleanStudentName(form.get("student_name"));
  const caption = form.get("caption") || "";
  if (!validateStudentId(studentId)) return errorResponse("Invalid student_id.");
  if (!(file instanceof File) || !file.size) return errorResponse("A valid file is required.");
  if (file.size > MAX_FILE_BYTES) return errorResponse("Maximum file size is 10 MiB.", 413);
  if (typeof caption !== "string" || caption.length > MAX_CAPTION_LENGTH) {
    return errorResponse(`caption must not exceed ${MAX_CAPTION_LENGTH} characters.`);
  }

  const mime = file.type || "application/octet-stream";
  const mediaType = mime.startsWith("image/") ? "photo"
    : mime.startsWith("video/") ? "video"
      : mime.startsWith("audio/") ? "audio" : "document";
  const method = mediaType === "photo" ? "sendPhoto"
    : mediaType === "video" ? "sendVideo"
      : mediaType === "audio" ? "sendAudio" : "sendDocument";
  const field = mediaType === "photo" ? "photo"
    : mediaType === "video" ? "video"
      : mediaType === "audio" ? "audio" : "document";
  const telegramCaption = `[sid:${studentId}] ${studentName}${caption.trim() ? `: ${caption.trim()}` : ""}`;
  if (telegramCaption.length > 1024) return errorResponse("The Telegram caption is too long.");

  const sent = await telegramRequest(env, method, {
    chat_id: env.ADMIN_CHAT_ID,
    [field]: file,
    caption: telegramCaption,
  });
  const telegramFile = getTelegramFile(sent, mediaType);
  if (!telegramFile?.file_id) throw new Error("Telegram response did not contain file_id.");
  return jsonResponse({
    ok: true,
    message_id: sent.message_id,
    file_type: mediaType,
    file_id: telegramFile.file_id,
    file_name: file.name.slice(0, 255),
    file_size: file.size,
  });
}

function getReplyFile(message) {
  if (Array.isArray(message.photo) && message.photo.length) {
    return { type: "photo", file: message.photo[message.photo.length - 1], name: "photo.jpg" };
  }
  for (const [key, type] of [
    ["video", "video"],
    ["audio", "audio"],
    ["voice", "voice"],
    ["document", "document"],
  ]) {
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

function getStudentIdFromReply(reply) {
  const source = `${reply?.text || ""}\n${reply?.caption || ""}`;
  return source.match(/\[sid:([^\]]+)\]/)?.[1] || "";
}

async function pollReplies(url, env) {
  const studentId = url.searchParams.get("student_id") || "";
  const offsetText = url.searchParams.get("offset") || "0";
  const offset = Number(offsetText);
  if (!validateStudentId(studentId)) return errorResponse("Invalid student_id.");
  if (!/^\d+$/.test(offsetText) || !Number.isSafeInteger(offset) || offset < 0) {
    return errorResponse("offset must be a non-negative integer.");
  }
  if (!env.BOT_TOKEN || !env.ADMIN_CHAT_ID) {
    return errorResponse("Telegram is not configured.", 503);
  }

  const query = new URLSearchParams({
    offset: String(offset),
    timeout: "0",
    allowed_updates: JSON.stringify(["message"]),
  });
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/getUpdates?${query}`);
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok || !Array.isArray(payload.result)) {
    const reason = payload?.description || `HTTP ${response.status}`;
    throw new Error(`Telegram API error (getUpdates): ${String(reason).slice(0, 180)}`);
  }

  const messages = [];
  let nextOffset = offset;
  for (const update of payload.result) {
    if (!Number.isSafeInteger(update.update_id)) continue;
    nextOffset = Math.max(nextOffset, update.update_id + 1);
    const message = update.message;
    if (
      !message?.reply_to_message ||
      String(message.chat?.id) !== String(env.ADMIN_CHAT_ID) ||
      getStudentIdFromReply(message.reply_to_message) !== studentId
    ) continue;

    const attachment = getReplyFile(message);
    const text = message.text || message.caption || "";
    if (!text && !attachment) continue;
    messages.push({
      sender: "admin",
      text,
      file_type: attachment?.type || "",
      file_telegram_id: attachment?.file.file_id || "",
      file_name: attachment?.name || "",
      file_size: attachment?.file.file_size || 0,
      message_id: message.message_id,
      ts: new Date((Number(message.date) || 0) * 1000).toISOString(),
    });
  }
  return jsonResponse({ ok: true, messages, next_offset: nextOffset });
}

async function getMedia(url, env) {
  const fileId = url.searchParams.get("file_id") || "";
  if (!fileId || fileId.length > 1024) return errorResponse("Invalid file_id.");
  if (!env.BOT_TOKEN) return errorResponse("Telegram is not configured.", 503);
  const response = await fetch(
    `https://api.telegram.org/bot${env.BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`,
  );
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok || !payload.result?.file_path) {
    const reason = payload?.description || `HTTP ${response.status}`;
    throw new Error(`Telegram API error (getFile): ${String(reason).slice(0, 180)}`);
  }
  return new Response(null, {
    status: 302,
    headers: {
      ...CORS_HEADERS,
      Location: `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${payload.result.file_path}`,
      "Cache-Control": "private, no-store",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    try {
      if (request.method === "POST" && url.pathname === "/api/send") {
        return await sendMessage(request, env);
      }
      if (request.method === "POST" && url.pathname === "/api/send_file") {
        return await sendFile(request, env);
      }
      if (request.method === "GET" && url.pathname === "/api/poll") {
        return await pollReplies(url, env);
      }
      if (request.method === "GET" && url.pathname === "/api/media") {
        return await getMedia(url, env);
      }
      return errorResponse("Not found.", 404);
    } catch (error) {
      const details = logError(url.pathname, error, env);
      return errorResponse(`تعذر إكمال الطلب حالياً: ${details}`, 502);
    }
  },
};
