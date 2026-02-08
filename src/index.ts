import { DurableObject } from "cloudflare:workers";
import QRCode from "qrcode";

interface Env {
  SESSION_COORDINATOR: DurableObjectNamespace<CamBridgeSessionCoordinator>;
  ASSETS: Fetcher;
  PUBLIC_BASE_URL?: string;
  DEFAULT_TTL_SECONDS?: string;
}

type SessionState =
  | "created"
  | "waiting_for_phone"
  | "phone_connected"
  | "waiting_for_capture"
  | "photo_received"
  | "delivered_to_ios"
  | "expired"
  | "cancelled";

interface PhotoPayload {
  type: "photo";
  format: "jpeg" | "png";
  dataBase64: string;
  width: number;
  height: number;
  orientation: "portrait" | "landscape";
  capturedAt: string;
  cameraFacing: "user" | "environment";
}

interface SessionRecord {
  sessionId: string;
  token: string;
  createdAt: string;
  expiresAt: string;
  ttlSeconds: number;
  client: string;
  purpose: string;
  state: SessionState;
  phoneConnected: boolean;
  receiverConnected: boolean;
  lastEvent: string;
  lastPhoto?: PhotoPayload;
  bufferedPhoto?: PhotoPayload;
}

const MAX_BASE64_BYTES = 12 * 1024 * 1024;

export default {
  async fetch(request, env): Promise<Response> {
    try {
      const url = new URL(request.url);
      const pathname = url.pathname;

      if (request.method === "GET" && pathname === "/healthz") {
        return json({ status: "ok", now: new Date().toISOString() });
      }

      if (request.method === "GET" && pathname === "/") {
        return env.ASSETS.fetch(new Request(`${url.origin}/dashboard.html`));
      }

      if (request.method === "POST" && pathname === "/api/sessions") {
        const payload = await parseJsonBody<Record<string, unknown>>(request);
        const ttlSeconds = clampTtl(
          typeof payload.ttlSeconds === "number"
            ? payload.ttlSeconds
            : Number(env.DEFAULT_TTL_SECONDS ?? 600)
        );

        const sessionId = randomToken(16);
        const token = randomToken(24);
        const createdAt = new Date();
        const expiresAt = new Date(createdAt.getTime() + ttlSeconds * 1000).toISOString();

        const senderBase = resolveSenderBase(url, env);
        const receiverWsBase = toWsBase(senderBase);

        const stub = getSessionStub(env, sessionId);
        const initResponse = await stub.fetch("https://do/init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sessionId,
            token,
            ttlSeconds,
            createdAt: createdAt.toISOString(),
            expiresAt,
            client: typeof payload.client === "string" ? payload.client : "ios",
            purpose: typeof payload.purpose === "string" ? payload.purpose : "photo"
          })
        });

        if (!initResponse.ok) {
          return initResponse;
        }

        return json(
          {
            sessionId,
            receiverWsUrl: `${receiverWsBase}/ws/receiver/${sessionId}?token=${token}`,
            senderUrl: `${senderBase}/s/${sessionId}`,
            qrUrl: `${senderBase}/qr/${sessionId}.svg`,
            expiresAt
          },
          201
        );
      }

      const statusMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/status$/);
      if (request.method === "GET" && statusMatch) {
        const sessionId = decodeURIComponent(statusMatch[1]);
        const stub = getSessionStub(env, sessionId);
        return stub.fetch("https://do/status");
      }

      const photoMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/photo$/);
      if (request.method === "GET" && photoMatch) {
        const sessionId = decodeURIComponent(photoMatch[1]);
        const stub = getSessionStub(env, sessionId);
        return stub.fetch("https://do/photo");
      }

      const cancelMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/cancel$/);
      if (request.method === "POST" && cancelMatch) {
        const sessionId = decodeURIComponent(cancelMatch[1]);
        const stub = getSessionStub(env, sessionId);
        return stub.fetch("https://do/cancel", { method: "POST" });
      }

      const senderWsMatch = pathname.match(/^\/ws\/sender\/([^/]+)$/);
      if (senderWsMatch) {
        if (!isWebSocketUpgrade(request)) {
          return new Response("Expected websocket upgrade", { status: 426 });
        }
        const sessionId = decodeURIComponent(senderWsMatch[1]);
        const stub = getSessionStub(env, sessionId);
        return stub.fetch(new Request("https://do/ws/sender", request));
      }

      const receiverWsMatch = pathname.match(/^\/ws\/receiver\/([^/]+)$/);
      if (receiverWsMatch) {
        if (!isWebSocketUpgrade(request)) {
          return new Response("Expected websocket upgrade", { status: 426 });
        }
        const sessionId = decodeURIComponent(receiverWsMatch[1]);
        const query = url.search || "";
        const stub = getSessionStub(env, sessionId);
        return stub.fetch(new Request(`https://do/ws/receiver${query}`, request));
      }

      const senderPageMatch = pathname.match(/^\/s\/([^/]+)$/);
      if (request.method === "GET" && senderPageMatch) {
        const sessionId = decodeURIComponent(senderPageMatch[1]);
        const stub = getSessionStub(env, sessionId);
        const statusResponse = await stub.fetch("https://do/status");
        if (!statusResponse.ok) {
          return statusResponse;
        }

        const cameraHtml = await getAssetText(env, url, "/camera.html");
        return new Response(cameraHtml.replace("__SESSION_ID__", sessionId), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
        });
      }

      const qrMatch = pathname.match(/^\/qr\/([^/]+)\.(svg|png)$/);
      if (request.method === "GET" && qrMatch) {
        const sessionId = decodeURIComponent(qrMatch[1]);
        const stub = getSessionStub(env, sessionId);
        const statusResponse = await stub.fetch("https://do/status");
        if (!statusResponse.ok) {
          return statusResponse;
        }

        const senderUrl = `${resolveSenderBase(url, env)}/s/${sessionId}`;
        const svg = await QRCode.toString(senderUrl, {
          type: "svg",
          margin: 1,
          width: 512,
          errorCorrectionLevel: "M"
        });

        return new Response(svg, {
          headers: {
            "content-type": "image/svg+xml; charset=utf-8",
            "cache-control": "no-store"
          }
        });
      }

      const assetResponse = await env.ASSETS.fetch(request);
      if (assetResponse.status !== 404) {
        return assetResponse;
      }

      return new Response("Not found", { status: 404 });
    } catch (error) {
      return json(
        {
          error: {
            code: "internal_error",
            message: error instanceof Error ? error.message : String(error)
          }
        },
        500
      );
    }
  }
} satisfies ExportedHandler<Env>;

export class CamBridgeSessionCoordinator extends DurableObject<Env> {
  private senderSocket: WebSocket | null = null;
  private receiverSocket: WebSocket | null = null;

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/init") {
      return this.initSession(request);
    }

    if (request.method === "GET" && url.pathname === "/status") {
      const session = await this.loadSession();
      if (!session) {
        return appError("session_not_found", "Session not found", 404);
      }
      await this.expireIfNeeded(session);
      return json(toStatusResponse(session));
    }

    if (request.method === "GET" && url.pathname === "/photo") {
      const session = await this.loadSession();
      if (!session) {
        return appError("session_not_found", "Session not found", 404);
      }
      if (!session.lastPhoto) {
        return appError("photo_not_found", "No photo captured for this session", 404);
      }
      return json(session.lastPhoto);
    }

    if (request.method === "POST" && url.pathname === "/cancel") {
      const session = await this.loadSession();
      if (!session) {
        return appError("session_not_found", "Session not found", 404);
      }

      session.state = "cancelled";
      session.lastEvent = "session_cancelled";
      session.phoneConnected = false;
      session.receiverConnected = false;
      await this.storeSession(session);
      this.closeSockets(1000, "cancelled");

      return json({
        sessionId: session.sessionId,
        state: session.state,
        cancelledAt: new Date().toISOString()
      });
    }

    if (url.pathname === "/ws/sender") {
      return this.connectSender(request);
    }

    if (url.pathname === "/ws/receiver") {
      return this.connectReceiver(request);
    }

    return new Response("Not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    const session = await this.loadSession();
    if (!session) {
      return;
    }

    if (isTerminalState(session.state)) {
      return;
    }

    if (new Date(session.expiresAt).getTime() <= Date.now()) {
      session.state = "expired";
      session.lastEvent = "session_expired";
      session.phoneConnected = false;
      session.receiverConnected = false;
      await this.storeSession(session);
      this.closeSockets(1001, "expired");
    }
  }

  private async initSession(request: Request): Promise<Response> {
    const payload = await parseJsonBody<Record<string, unknown>>(request);
    const sessionId = requiredString(payload.sessionId, "sessionId");
    const token = requiredString(payload.token, "token");
    const createdAt = requiredString(payload.createdAt, "createdAt");
    const expiresAt = requiredString(payload.expiresAt, "expiresAt");
    const ttlSeconds = clampTtl(Number(payload.ttlSeconds ?? 600));

    const existing = await this.loadSession();
    if (existing) {
      return json({ ok: true, alreadyInitialized: true });
    }

    const session: SessionRecord = {
      sessionId,
      token,
      createdAt,
      expiresAt,
      ttlSeconds,
      client: typeof payload.client === "string" ? payload.client : "ios",
      purpose: typeof payload.purpose === "string" ? payload.purpose : "photo",
      state: "waiting_for_phone",
      phoneConnected: false,
      receiverConnected: false,
      lastEvent: "session_created"
    };

    await this.ctx.storage.setAlarm(new Date(expiresAt).getTime());
    await this.storeSession(session);
    return json({ ok: true });
  }

  private async connectSender(request: Request): Promise<Response> {
    if (!isWebSocketUpgrade(request)) {
      return new Response("Expected websocket upgrade", { status: 426 });
    }

    const session = await this.requireActiveSession();
    if (session instanceof Response) {
      return session;
    }

    if (this.senderSocket && this.senderSocket.readyState === 1) {
      return appError("sender_already_connected", "Phone sender is already connected", 409);
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    this.senderSocket = server;

    session.phoneConnected = true;
    session.lastEvent = "phone_connected";
    session.state = session.receiverConnected ? "waiting_for_capture" : "phone_connected";
    await this.storeSession(session);

    sendJson(server, { type: "connected", role: "sender", sessionId: session.sessionId });

    if (this.receiverSocket && this.receiverSocket.readyState === 1) {
      sendJson(this.receiverSocket, { type: "phone_connected", sessionId: session.sessionId });
      sendJson(server, { type: "receiver_connected", sessionId: session.sessionId });
    }

    server.addEventListener("message", (event) => {
      this.ctx.waitUntil(this.handleSenderMessage(event.data));
    });

    server.addEventListener("close", () => {
      this.ctx.waitUntil(this.handleSenderClose());
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  private async connectReceiver(request: Request): Promise<Response> {
    if (!isWebSocketUpgrade(request)) {
      return new Response("Expected websocket upgrade", { status: 426 });
    }

    const session = await this.requireActiveSession();
    if (session instanceof Response) {
      return session;
    }

    const token = new URL(request.url).searchParams.get("token");
    if (!token || token !== session.token) {
      return appError("invalid_token", "Invalid receiver token", 401);
    }

    if (this.receiverSocket && this.receiverSocket.readyState === 1) {
      return appError("receiver_already_connected", "Receiver is already connected", 409);
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();
    this.receiverSocket = server;

    session.receiverConnected = true;
    session.lastEvent = "receiver_connected";
    session.state = session.phoneConnected ? "waiting_for_capture" : "waiting_for_phone";
    await this.storeSession(session);

    sendJson(server, { type: "connected", role: "receiver", sessionId: session.sessionId });

    if (this.senderSocket && this.senderSocket.readyState === 1) {
      sendJson(this.senderSocket, { type: "receiver_connected", sessionId: session.sessionId });
      sendJson(server, { type: "phone_connected", sessionId: session.sessionId });
    }

    if (session.bufferedPhoto) {
      sendJson(server, session.bufferedPhoto);
      session.bufferedPhoto = undefined;
      session.state = "delivered_to_ios";
      session.lastEvent = "delivered_to_ios";
      await this.storeSession(session);
    }

    server.addEventListener("message", (event) => {
      this.ctx.waitUntil(this.handleReceiverMessage(event.data));
    });

    server.addEventListener("close", () => {
      this.ctx.waitUntil(this.handleReceiverClose());
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleSenderMessage(raw: string | ArrayBuffer): Promise<void> {
    const session = await this.loadSession();
    if (!session || isTerminalState(session.state)) {
      return;
    }

    const value = parseWebSocketMessage(raw);
    if (!value || typeof value !== "object") {
      sendJson(this.senderSocket, { type: "error", code: "invalid_message", message: "Invalid sender payload" });
      return;
    }

    const photo = parsePhotoPayload(value);
    if (!photo) {
      sendJson(this.senderSocket, { type: "error", code: "invalid_photo", message: "Photo payload is invalid" });
      return;
    }

    if (byteLengthUtf8(photo.dataBase64) > MAX_BASE64_BYTES) {
      sendJson(this.senderSocket, {
        type: "error",
        code: "payload_too_large",
        message: "Photo payload exceeds maximum allowed size"
      });
      return;
    }

    session.lastPhoto = photo;
    session.lastEvent = "photo_received";
    session.state = "photo_received";

    if (this.receiverSocket && this.receiverSocket.readyState === 1) {
      sendJson(this.receiverSocket, photo);
      session.bufferedPhoto = undefined;
      session.state = "delivered_to_ios";
      session.lastEvent = "delivered_to_ios";
    } else {
      session.bufferedPhoto = photo;
    }

    await this.storeSession(session);
    sendJson(this.senderSocket, { type: "ack", status: "photo_received", sessionId: session.sessionId });
  }

  private async handleReceiverMessage(raw: string | ArrayBuffer): Promise<void> {
    const session = await this.loadSession();
    if (!session) {
      return;
    }

    const value = parseWebSocketMessage(raw);
    if (!value || typeof value !== "object" || typeof (value as Record<string, unknown>).type !== "string") {
      sendJson(this.receiverSocket, { type: "error", code: "invalid_message", message: "Invalid receiver message" });
      return;
    }

    const type = (value as Record<string, unknown>).type as string;
    if (type === "ping") {
      sendJson(this.receiverSocket, { type: "pong", ts: new Date().toISOString() });
      return;
    }

    if (type === "request_status") {
      sendJson(this.receiverSocket, {
        type: "status",
        sessionId: session.sessionId,
        state: session.state,
        phoneConnected: session.phoneConnected,
        receiverConnected: session.receiverConnected,
        hasPhoto: Boolean(session.lastPhoto)
      });
      return;
    }

    if (type === "cancel") {
      session.state = "cancelled";
      session.lastEvent = "session_cancelled";
      session.phoneConnected = false;
      session.receiverConnected = false;
      await this.storeSession(session);

      sendJson(this.receiverSocket, { type: "session_cancelled", sessionId: session.sessionId });
      sendJson(this.senderSocket, { type: "session_cancelled", sessionId: session.sessionId });
      this.closeSockets(1000, "cancelled");
      return;
    }

    sendJson(this.receiverSocket, { type: "error", code: "unsupported_type", message: "Unsupported receiver command" });
  }

  private async handleSenderClose(): Promise<void> {
    const session = await this.loadSession();
    if (!session) {
      return;
    }

    this.senderSocket = null;
    session.phoneConnected = false;
    session.lastEvent = "phone_disconnected";

    if (!isTerminalState(session.state)) {
      session.state = session.receiverConnected ? "waiting_for_phone" : "waiting_for_phone";
    }

    await this.storeSession(session);
    sendJson(this.receiverSocket, { type: "phone_disconnected", sessionId: session.sessionId });
  }

  private async handleReceiverClose(): Promise<void> {
    const session = await this.loadSession();
    if (!session) {
      return;
    }

    this.receiverSocket = null;
    session.receiverConnected = false;
    session.lastEvent = "receiver_disconnected";

    if (!isTerminalState(session.state)) {
      session.state = session.phoneConnected ? "phone_connected" : "waiting_for_phone";
    }

    await this.storeSession(session);
    sendJson(this.senderSocket, { type: "receiver_disconnected", sessionId: session.sessionId });
  }

  private closeSockets(code: number, reason: string): void {
    if (this.senderSocket && this.senderSocket.readyState === 1) {
      this.senderSocket.close(code, reason);
    }
    if (this.receiverSocket && this.receiverSocket.readyState === 1) {
      this.receiverSocket.close(code, reason);
    }

    this.senderSocket = null;
    this.receiverSocket = null;
  }

  private async requireActiveSession(): Promise<SessionRecord | Response> {
    const session = await this.loadSession();
    if (!session) {
      return appError("session_not_found", "Session not found", 404);
    }

    await this.expireIfNeeded(session);
    if (session.state === "expired") {
      return appError("session_inactive", "Session is expired", 410);
    }

    if (session.state === "cancelled") {
      return appError("session_inactive", "Session is cancelled", 410);
    }

    return session;
  }

  private async expireIfNeeded(session: SessionRecord): Promise<void> {
    if (isTerminalState(session.state)) {
      return;
    }

    if (new Date(session.expiresAt).getTime() <= Date.now()) {
      session.state = "expired";
      session.lastEvent = "session_expired";
      session.phoneConnected = false;
      session.receiverConnected = false;
      await this.storeSession(session);
      this.closeSockets(1001, "expired");
    }
  }

  private async loadSession(): Promise<SessionRecord | null> {
    const value = await this.ctx.storage.get<SessionRecord>("session");
    return value ?? null;
  }

  private async storeSession(session: SessionRecord): Promise<void> {
    await this.ctx.storage.put("session", session);
  }
}

async function getAssetText(env: Env, url: URL, path: string): Promise<string> {
  const request = new Request(`${url.origin}${path}`);
  const response = await env.ASSETS.fetch(request);
  if (!response.ok) {
    throw new Error(`Missing static asset: ${path}`);
  }
  return response.text();
}

function getSessionStub(env: Env, sessionId: string): DurableObjectStub<CamBridgeSessionCoordinator> {
  const id = env.SESSION_COORDINATOR.idFromName(sessionId);
  return env.SESSION_COORDINATOR.get(id);
}

function resolveSenderBase(url: URL, env: Env): string {
  if (env.PUBLIC_BASE_URL) {
    return normalizedBaseUrl(env.PUBLIC_BASE_URL);
  }
  return normalizedBaseUrl(`${url.protocol}//${url.host}`);
}

function normalizedBaseUrl(input: string): string {
  const url = new URL(input);
  return `${url.protocol}//${url.host}`;
}

function toWsBase(httpBase: string): string {
  if (httpBase.startsWith("https://")) {
    return `wss://${httpBase.slice("https://".length)}`;
  }
  if (httpBase.startsWith("http://")) {
    return `ws://${httpBase.slice("http://".length)}`;
  }
  return httpBase;
}

function isWebSocketUpgrade(request: Request): boolean {
  return (request.headers.get("upgrade") || "").toLowerCase() === "websocket";
}

function parseWebSocketMessage(raw: string | ArrayBuffer): unknown {
  const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parsePhotoPayload(value: unknown): PhotoPayload | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const payload = value as Record<string, unknown>;
  if (payload.type !== "photo") {
    return null;
  }

  if (payload.format !== "jpeg" && payload.format !== "png") {
    return null;
  }

  if (typeof payload.dataBase64 !== "string" || payload.dataBase64.length < 32) {
    return null;
  }

  if (!Number.isInteger(payload.width) || !Number.isInteger(payload.height)) {
    return null;
  }

  if (payload.orientation !== "portrait" && payload.orientation !== "landscape") {
    return null;
  }

  if (payload.cameraFacing !== "user" && payload.cameraFacing !== "environment") {
    return null;
  }

  if (typeof payload.capturedAt !== "string") {
    return null;
  }

  return {
    type: "photo",
    format: payload.format,
    dataBase64: payload.dataBase64,
    width: payload.width as number,
    height: payload.height as number,
    orientation: payload.orientation,
    capturedAt: payload.capturedAt,
    cameraFacing: payload.cameraFacing
  };
}

function toStatusResponse(session: SessionRecord) {
  return {
    sessionId: session.sessionId,
    state: session.state,
    phoneConnected: session.phoneConnected,
    receiverConnected: session.receiverConnected,
    lastEvent: session.lastEvent,
    expiresAt: session.expiresAt,
    hasPhoto: Boolean(session.lastPhoto)
  };
}

function isTerminalState(state: SessionState): boolean {
  return state === "expired" || state === "cancelled";
}

function randomToken(bytes: number): string {
  const value = crypto.getRandomValues(new Uint8Array(bytes));
  let raw = "";
  for (const item of value) {
    raw += String.fromCharCode(item);
  }
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function clampTtl(input: number): number {
  if (!Number.isFinite(input)) {
    return 600;
  }
  return Math.min(3600, Math.max(30, Math.floor(input)));
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.length) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function byteLengthUtf8(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function sendJson(socket: WebSocket | null, payload: unknown): void {
  if (!socket || socket.readyState !== 1) {
    return;
  }
  socket.send(JSON.stringify(payload));
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  });
}

function appError(code: string, message: string, status: number): Response {
  return json({ error: { code, message } }, status);
}

async function parseJsonBody<T>(request: Request): Promise<T> {
  const text = await request.text();
  if (!text) {
    return {} as T;
  }
  return JSON.parse(text) as T;
}
