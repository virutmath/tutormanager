import { DurableObject } from "cloudflare:workers";

const MAX_MESSAGE_BYTES = 512 * 1024; // 512 KB (đủ cho ảnh base64 <= ~280 KB)
const ROOM_NAME_RE = /^[a-zA-Z0-9_-]{3,120}$/;
const KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_NICK_LENGTH = 60;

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

function isOriginAllowed(origin, allowedOriginEnv) {
  if (!allowedOriginEnv) return false;
  const allowedList = allowedOriginEnv
    .split(",")
    .map((item) => item.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (allowedList.length === 0) return false;
  if (allowedList.includes("*")) return true;
  if (!origin) return false;
  const normalizedOrigin = origin.trim().replace(/\/+$/, "");
  return allowedList.includes(normalizedOrigin);
}

function safeSend(ws, data) {
  try {
    ws.send(data);
  } catch {
    // Socket có thể đã đóng giữa lúc broadcast
  }
}

export class ChatRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Tự động trả lời "ping" -> "pong" mà không đánh thức Durable Object khỏi hibernation
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const url = new URL(request.url);
    const nick = (url.searchParams.get("nick") || "").trim().slice(0, MAX_NICK_LENGTH);
    const key = (url.searchParams.get("key") || "").trim();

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

    if (data.type !== "msg" || !data.payload || typeof data.payload !== "object") return;

    const { type, id, content, time } = data.payload;
    if ((type !== "text" && type !== "image") || typeof content !== "string") return;

    const outbound = JSON.stringify({
      type: "msg",
      payload: {
        type,
        id: typeof id === "string" ? id.slice(0, 64) : undefined,
        content,
        time: typeof time === "number" ? time : Date.now()
      }
    });

    for (const peer of this.ctx.getWebSockets()) {
      if (peer !== ws) {
        safeSend(peer, outbound);
      }
    }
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
      return jsonResponse({ ok: true, service: "tutormanager-chat" }, 200);
    }

    if (url.pathname !== "/ws") {
      return jsonResponse({ error: "Không tìm thấy endpoint." }, 404);
    }

    const allowedOriginEnv = typeof env.ALLOWED_ORIGIN === "string" ? env.ALLOWED_ORIGIN.trim() : "";
    if (!allowedOriginEnv) {
      return jsonResponse({ error: "Worker chưa cấu hình ALLOWED_ORIGIN." }, 500);
    }

    const origin = request.headers.get("Origin") || "";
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
