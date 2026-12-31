import { DurableObject } from "cloudflare:workers";

const MAX_MESSAGE_BYTES = 512 * 1024; // 512 KB (đủ cho ảnh base64 <= ~280 KB)
const ROOM_NAME_RE = /^[a-zA-Z0-9_-]{3,120}$/;
const KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_NICK_LENGTH = 60;

const RECENT_MSGS_KEY = "recent_msgs";
const PUSH_SUBS_KEY = "push_subs";
const MAX_RECENT_MESSAGES = 50;
const MAX_BUFFER_BYTES = 1200 * 1024; // ~1.2 MB (an toàn dưới giới hạn 2 MB/key của DO)
const MESSAGE_TTL_MS = 24 * 60 * 60 * 1000; // 24 giờ

const textEncoder = new TextEncoder();

function jsonResponse(body, status, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers
    }
  });
}

function getAllowedOrigins(allowedOriginEnv) {
  if (!allowedOriginEnv) return [];
  return allowedOriginEnv
    .split(",")
    .map((item) => item.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function isOriginAllowed(origin, allowedOriginEnv) {
  const allowedList = getAllowedOrigins(allowedOriginEnv);
  if (allowedList.length === 0) return false;
  if (allowedList.includes("*")) return true;
  if (!origin) return false;
  const normalizedOrigin = origin.trim().replace(/\/+$/, "");
  return allowedList.includes(normalizedOrigin);
}

function corsHeaders(origin, allowedOriginEnv) {
  if (!isOriginAllowed(origin, allowedOriginEnv)) return {};
  const allowedList = getAllowedOrigins(allowedOriginEnv);
  const allowOrigin = allowedList.includes("*") ? "*" : origin.trim().replace(/\/+$/, "");
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function safeSend(ws, data) {
  try {
    ws.send(data);
  } catch {
    // Socket có thể đã đóng giữa lúc broadcast
  }
}

// ===== WEB PUSH (VAPID ES256 + RFC 8291 aes128gcm) — ZERO DEPENDENCIES =====
function base64UrlEncode(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str) {
  const clean = String(str || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, dataBytes);
  return new Uint8Array(sig);
}

async function createVapidAuthHeader(endpoint, publicKeyB64, privateKeyB64, subject) {
  const pubBytes = base64UrlDecode(publicKeyB64);
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new Error("VAPID_PUBLIC_KEY không hợp lệ (cần P-256 uncompressed 65 bytes).");
  }
  const privBytes = base64UrlDecode(privateKeyB64);
  if (privBytes.length !== 32) {
    throw new Error("VAPID_PRIVATE_KEY không hợp lệ (cần 32 bytes base64url).");
  }

  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: base64UrlEncode(pubBytes.slice(1, 33)),
    y: base64UrlEncode(pubBytes.slice(33, 65)),
    d: base64UrlEncode(privBytes)
  };
  const signingKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );

  const origin = new URL(endpoint).origin;
  const header = base64UrlEncode(textEncoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = base64UrlEncode(textEncoder.encode(JSON.stringify({
    aud: origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject || "mailto:admin@tutormanager.local"
  })));
  const unsigned = `${header}.${claims}`;
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKey,
    textEncoder.encode(unsigned)
  );
  const jwt = `${unsigned}.${base64UrlEncode(new Uint8Array(sig))}`;
  return `vapid t=${jwt}, k=${publicKeyB64}`;
}

async function encryptWebPushPayload(payloadString, p256dhB64, authB64) {
  const uaPublicBytes = base64UrlDecode(p256dhB64);
  const authSecret = base64UrlDecode(authB64);
  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    uaPublicBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const asKeyPair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey("raw", asKeyPair.publicKey));
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaPublicKey }, asKeyPair.privateKey, 256)
  );

  // RFC 8291 key schedule
  const prkKey = await hmacSha256(authSecret, ecdhSecret);
  const keyInfo = concatBytes(textEncoder.encode("WebPush: info\0"), uaPublicBytes, asPublicBytes);
  const ikm = (await hmacSha256(prkKey, concatBytes(keyInfo, new Uint8Array([1])))).slice(0, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacSha256(salt, ikm);
  const cek = (await hmacSha256(prk, textEncoder.encode("Content-Encoding: aes128gcm\0\x01"))).slice(0, 16);
  const nonce = (await hmacSha256(prk, textEncoder.encode("Content-Encoding: nonce\0\x01"))).slice(0, 12);

  const contentKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const plaintext = concatBytes(textEncoder.encode(payloadString), new Uint8Array([2])); // final record delimiter
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, contentKey, plaintext)
  );

  // Header: salt(16) || rs(4 BE = 4096) || idlen(1 = 65) || asPublicBytes(65)
  const rsBytes = new Uint8Array([0x00, 0x00, 0x10, 0x00]);
  const idLen = new Uint8Array([asPublicBytes.length]);
  return concatBytes(salt, rsBytes, idLen, asPublicBytes, ciphertext);
}

async function sendWebPushNotification(subscription, payloadObj, env) {
  const publicKey = (env.VAPID_PUBLIC_KEY || "").trim();
  const privateKey = (env.VAPID_PRIVATE_KEY || "").trim();
  if (!publicKey || !privateKey) return { ok: false, skipped: true };

  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    return { ok: false, expired: true };
  }

  const body = await encryptWebPushPayload(
    JSON.stringify(payloadObj),
    subscription.keys.p256dh,
    subscription.keys.auth
  );
  const authorization = await createVapidAuthHeader(
    subscription.endpoint,
    publicKey,
    privateKey,
    (env.VAPID_SUBJECT || "").trim()
  );

  const res = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      "Authorization": authorization,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      "TTL": "86400",
      "Urgency": "high"
    },
    body
  });
  return {
    ok: res.ok,
    status: res.status,
    expired: res.status === 404 || res.status === 410
  };
}

export class ChatRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Tự động trả lời "ping" -> "pong" mà không đánh thức Durable Object khỏi hibernation
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async _getRecentMessages() {
    try {
      const stored = await this.ctx.storage.get(RECENT_MSGS_KEY);
      if (!Array.isArray(stored)) return [];
      const cutoff = Date.now() - MESSAGE_TTL_MS;
      return stored.filter((item) => item && item.payload && typeof item.serverTs === "number" && item.serverTs >= cutoff);
    } catch {
      return [];
    }
  }

  async _appendRecentMessage(senderKey, payload, serverTs) {
    const list = await this._getRecentMessages();
    list.push({ senderKey, payload, serverTs });
    while (list.length > MAX_RECENT_MESSAGES) list.shift();
    let encoded = JSON.stringify(list);
    while (encoded.length > MAX_BUFFER_BYTES && list.length > 1) {
      list.shift();
      encoded = JSON.stringify(list);
    }
    try {
      await this.ctx.storage.put(RECENT_MSGS_KEY, list);
    } catch {
      // Bỏ qua lỗi ghi tạm nếu storage quá tải để không làm gián đoạn relay realtime
    }
  }

  async _getPushSubs() {
    try {
      const subs = await this.ctx.storage.get(PUSH_SUBS_KEY);
      return subs && typeof subs === "object" ? subs : {};
    } catch {
      return {};
    }
  }

  async _notifyOfflinePeers(senderKey, senderNick, payload, onlineKeys) {
    if (!this.env.VAPID_PUBLIC_KEY || !this.env.VAPID_PRIVATE_KEY) return;
    const subs = await this._getPushSubs();
    const keys = Object.keys(subs);
    if (keys.length === 0) return;

    const preview = payload.type === "image"
      ? "📷 Đã gửi một ảnh"
      : String(payload.content || "").slice(0, 140);
    const pushPayload = {
      title: senderNick || "Tin nhắn mới",
      body: preview,
      icon: "./icons/icon.svg",
      badge: "./icons/icon.svg",
      url: "./chat.html",
      tag: "chat-message"
    };

    let dirty = false;
    for (const subKey of keys) {
      if (subKey === senderKey || onlineKeys.has(subKey)) continue;
      try {
        const result = await sendWebPushNotification(subs[subKey], pushPayload, this.env);
        if (result.expired) {
          delete subs[subKey];
          dirty = true;
        }
      } catch {
        // Không làm ảnh hưởng phiên chat nếu dịch vụ push tạm lỗi
      }
    }
    if (dirty) {
      try { await this.ctx.storage.put(PUSH_SUBS_KEY, subs); } catch {}
    }
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/push/subscribe" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: "JSON không hợp lệ." }, 400); }
      const key = String(body?.key || "").trim();
      const nick = String(body?.nick || "").trim().slice(0, MAX_NICK_LENGTH);
      const sub = body?.subscription;
      if (!KEY_RE.test(key) || !sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
        return jsonResponse({ error: "Subscription không hợp lệ." }, 400);
      }
      if (!String(sub.endpoint).startsWith("https://")) {
        return jsonResponse({ error: "Endpoint push phải dùng HTTPS." }, 400);
      }
      const subs = await this._getPushSubs();
      subs[key] = {
        endpoint: String(sub.endpoint),
        keys: {
          p256dh: String(sub.keys.p256dh),
          auth: String(sub.keys.auth)
        },
        nick,
        updatedAt: Date.now()
      };
      await this.ctx.storage.put(PUSH_SUBS_KEY, subs);
      return jsonResponse({ ok: true }, 200);
    }

    if (url.pathname === "/push/unsubscribe" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: "JSON không hợp lệ." }, 400); }
      const key = String(body?.key || "").trim();
      if (!KEY_RE.test(key)) return jsonResponse({ error: "Key không hợp lệ." }, 400);
      const subs = await this._getPushSubs();
      if (subs[key]) {
        delete subs[key];
        await this.ctx.storage.put(PUSH_SUBS_KEY, subs);
      }
      return jsonResponse({ ok: true }, 200);
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const nick = (url.searchParams.get("nick") || "").trim().slice(0, MAX_NICK_LENGTH);
    const key = (url.searchParams.get("key") || "").trim();
    const sinceParam = Number(url.searchParams.get("since") || 0);
    const sinceTs = Number.isFinite(sinceParam) && sinceParam > 0 ? sinceParam : 0;

    if (!nick || !KEY_RE.test(key)) {
      return jsonResponse({ error: "Thiếu hoặc sai tham số nick/key." }, 400);
    }

    const existingSockets = this.ctx.getWebSockets();
    const alreadyPresent = existingSockets.some((ws) => {
      const meta = ws.deserializeAttachment();
      return meta && meta.key === key;
    });

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server, [key]);
    server.serializeAttachment({ nick, key });

    // Gửi danh sách người đang có mặt trong phòng cho client mới kết nối
    const presencesMap = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment();
      if (meta && meta.key && meta.nick) {
        presencesMap.set(meta.key, { key: meta.key, nick: meta.nick });
      }
    }
    safeSend(server, JSON.stringify({
      type: "presence_sync",
      presences: Array.from(presencesMap.values())
    }));

    // Gửi bù các tin nhắn bị lỡ trong lúc client rớt mạng / ngủ nền (tối đa 50 tin / 24h)
    const recent = await this._getRecentMessages();
    const missed = recent
      .filter((item) => item.senderKey !== key && item.serverTs > sinceTs)
      .map((item) => ({ ...item.payload, serverTs: item.serverTs }));
    if (missed.length > 0) {
      safeSend(server, JSON.stringify({ type: "sync_msgs", messages: missed }));
    }

    // Thông báo cho các client khác nếu người này mới tham gia (không trùng tab/reconnect)
    if (!alreadyPresent) {
      const joinEvent = JSON.stringify({ type: "presence_join", nick, key });
      for (const ws of existingSockets) {
        safeSend(ws, joinEvent);
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string") return;
    if (message === "ping") {
      safeSend(ws, "pong");
      return;
    }
    if (new TextEncoder().encode(message).byteLength > MAX_MESSAGE_BYTES) {
      safeSend(ws, JSON.stringify({ type: "error", message: "Tin nhắn quá lớn." }));
      return;
    }

    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }
    if (!data || typeof data !== "object") return;

    if (data.type === "ping") {
      safeSend(ws, JSON.stringify({ type: "pong" }));
      return;
    }

    if (data.type === "presence_state") {
      const currentMeta = ws.deserializeAttachment() || {};
      ws.serializeAttachment({
        ...currentMeta,
        visible: Boolean(data.visible),
        lastStateAt: Date.now()
      });
      return;
    }

    if (data.type !== "msg" || !data.payload || typeof data.payload !== "object") return;

    const { type, id, content, time } = data.payload;
    if ((type !== "text" && type !== "image") || typeof content !== "string") return;

    const serverTs = Date.now();
    const cleanPayload = {
      type,
      id: typeof id === "string" ? id.slice(0, 64) : undefined,
      content,
      time: typeof time === "number" ? time : serverTs,
      serverTs
    };

    const meta = ws.deserializeAttachment();
    const senderKey = meta?.key || "";
    const senderNick = meta?.nick || "";
    await this._appendRecentMessage(senderKey, cleanPayload, serverTs);

    const outbound = JSON.stringify({
      type: "msg",
      payload: cleanPayload
    });

    const activeVisibleKeys = new Set();
    for (const peer of this.ctx.getWebSockets()) {
      if (peer !== ws) {
        const peerMeta = peer.deserializeAttachment();
        // Chỉ bỏ qua Web Push khi peer đang thực sự nhìn thấy màn hình chat
        if (peerMeta?.key && peerMeta.visible !== false) {
          activeVisibleKeys.add(peerMeta.key);
        }
        safeSend(peer, outbound);
      }
    }

    // Gửi Web Push ngầm cho người đang offline, ngủ nền hoặc đã chuyển sang app khác
    this.ctx.waitUntil(this._notifyOfflinePeers(senderKey, senderNick, cleanPayload, activeVisibleKeys));
  }

  async webSocketClose(ws, code, reason) {
    this._handleDisconnect(ws, code, reason);
  }

  async webSocketError(ws) {
    this._handleDisconnect(ws, 1011, "error");
  }

  _handleDisconnect(ws, code, reason) {
    const meta = ws.deserializeAttachment();
    try {
      ws.close(code >= 1000 && code <= 4999 ? code : 1000, reason || "closed");
    } catch {
      // Đã đóng
    }

    if (!meta || !meta.key) return;

    const remainingSockets = this.ctx.getWebSockets().filter((other) => other !== ws);
    const stillPresent = remainingSockets.some((other) => {
      const otherMeta = other.deserializeAttachment();
      return otherMeta && otherMeta.key === meta.key;
    });

    if (!stillPresent) {
      const leaveEvent = JSON.stringify({
        type: "presence_leave",
        nick: meta.nick,
        key: meta.key
      });
      for (const other of remainingSockets) {
        safeSend(other, leaveEvent);
      }
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      const pushEnabled = Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
      return jsonResponse({ ok: true, service: "tutormanager-chat", pushEnabled }, 200);
    }

    const allowedOriginEnv = typeof env.ALLOWED_ORIGIN === "string" ? env.ALLOWED_ORIGIN.trim() : "";
    const origin = request.headers.get("Origin") || "";
    const headers = corsHeaders(origin, allowedOriginEnv);

    if (request.method === "OPTIONS") {
      if (!allowedOriginEnv) return jsonResponse({ error: "Worker chưa cấu hình ALLOWED_ORIGIN." }, 500);
      if (!headers["Access-Control-Allow-Origin"]) return jsonResponse({ error: "Origin không được phép." }, 403);
      return new Response(null, { status: 204, headers });
    }

    if (url.pathname === "/push/vapid-public-key" && request.method === "GET") {
      if (!allowedOriginEnv) return jsonResponse({ error: "Worker chưa cấu hình ALLOWED_ORIGIN." }, 500);
      if (!headers["Access-Control-Allow-Origin"]) return jsonResponse({ error: "Origin không được phép." }, 403);
      const publicKey = (env.VAPID_PUBLIC_KEY || "").trim();
      const enabled = Boolean(publicKey && (env.VAPID_PRIVATE_KEY || "").trim());
      return jsonResponse({ enabled, publicKey: enabled ? publicKey : null }, 200, headers);
    }

    if ((url.pathname === "/push/subscribe" || url.pathname === "/push/unsubscribe") && request.method === "POST") {
      if (!allowedOriginEnv) return jsonResponse({ error: "Worker chưa cấu hình ALLOWED_ORIGIN." }, 500);
      if (!headers["Access-Control-Allow-Origin"]) return jsonResponse({ error: "Origin không được phép." }, 403);
      let body;
      try { body = await request.clone().json(); } catch { return jsonResponse({ error: "JSON không hợp lệ." }, 400, headers); }
      const room = String(body?.room || "").trim();
      if (!ROOM_NAME_RE.test(room)) return jsonResponse({ error: "Tên phòng không hợp lệ." }, 400, headers);
      const id = env.CHAT_ROOMS.idFromName(room);
      const stub = env.CHAT_ROOMS.get(id);
      const res = await stub.fetch(request);
      const text = await res.text();
      return new Response(text, {
        status: res.status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          ...headers
        }
      });
    }

    if (url.pathname !== "/ws") {
      return jsonResponse({ error: "Không tìm thấy endpoint." }, 404);
    }

    if (!allowedOriginEnv) {
      return jsonResponse({ error: "Worker chưa cấu hình ALLOWED_ORIGIN." }, 500);
    }
    if (!isOriginAllowed(origin, allowedOriginEnv)) {
      return jsonResponse({ error: "Origin không được phép." }, 403);
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse({ error: "Chỉ hỗ trợ kết nối WebSocket." }, 426);
    }

    const room = (url.searchParams.get("room") || "").trim();
    const nick = (url.searchParams.get("nick") || "").trim();
    const key = (url.searchParams.get("key") || "").trim();

    if (!ROOM_NAME_RE.test(room)) {
      return jsonResponse({ error: "Tên phòng không hợp lệ." }, 400);
    }
    if (!nick || nick.length > MAX_NICK_LENGTH || !KEY_RE.test(key)) {
      return jsonResponse({ error: "Thiếu hoặc sai tham số nick/key." }, 400);
    }

    const id = env.CHAT_ROOMS.idFromName(room);
    const stub = env.CHAT_ROOMS.get(id);
    return stub.fetch(request);
  }
};
