# SimCam Bridge (Cloudflare Worker)

SimCam Bridge is now a single Cloudflare Worker project that lets any phone send a captured image to an iOS Simulator app over WebSocket.

## Architecture

- Cloudflare Worker for HTTP APIs + QR + camera/dashboard pages
- Durable Object (`SessionCoordinator`) for per-session state and WebSocket fanout
- Static assets served from `public/`

## API

### REST
- `POST /api/sessions`
- `GET /api/sessions/:sessionId/status`
- `GET /api/sessions/:sessionId/photo`
- `POST /api/sessions/:sessionId/cancel`
- `GET /s/:sessionId`
- `GET /qr/:sessionId.svg` (also `.png` path accepted, served as SVG)
- `GET /healthz`

### WebSocket
- `/ws/receiver/:sessionId?token=...`
- `/ws/sender/:sessionId`

### Photo payload

```json
{
  "type": "photo",
  "format": "jpeg",
  "dataBase64": "...",
  "width": 1920,
  "height": 1080,
  "orientation": "landscape",
  "capturedAt": "2026-02-08T20:20:00.000Z",
  "cameraFacing": "environment"
}
```

## Local Development

1. Install dependencies:

```bash
npm install
```

2. Run worker locally:

```bash
npm run dev
```

3. Optional remote dev (actual Cloudflare edge):

```bash
npm run dev:remote
```

## Deploy

1. Authenticate with Cloudflare:

```bash
npx wrangler whoami
```

If not authenticated:

```bash
npx wrangler login
```

2. Deploy:

```bash
npm run deploy
```

## Configuration

`wrangler.jsonc`:
- Durable Object binding: `SESSION_COORDINATOR`
- Static assets binding: `ASSETS`
- Optional variable: `PUBLIC_BASE_URL` (set per environment to control sender/QR host)

Set `PUBLIC_BASE_URL` when you want QR/sender URLs to use a custom domain:

```bash
npx wrangler secret put PUBLIC_BASE_URL
```

(or add as `vars` in the target environment)

## iOS Simulator Integration

Keep your native plugin flow the same. Set your bridge URL to your deployed worker domain, for example:

- `https://simcam-bridge-worker.<subdomain>.workers.dev`

Your plugin still:
1. `POST /api/sessions`
2. Shows `qrUrl` (or `senderUrl`) for the phone
3. Connects to `receiverWsUrl`
4. Awaits `photo` message

Copy-ready Swift client file:
- `ios/SimCamBridgeClient.swift`

## Notes

- Session IDs and receiver tokens are random URL-safe tokens
- Session TTL default is 600s (clamped 30..3600)
- Base64 payload hard limit is 12 MB
