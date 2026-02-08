const createSessionBtn = document.getElementById("createSessionBtn");
const cancelSessionBtn = document.getElementById("cancelSessionBtn");
const sessionIdEl = document.getElementById("sessionId");
const senderUrlEl = document.getElementById("senderUrl");
const receiverWsUrlEl = document.getElementById("receiverWsUrl");
const statusEl = document.getElementById("status");
const qrImage = document.getElementById("qrImage");
const lastPhoto = document.getElementById("lastPhoto");

let activeSession = null;
let pollHandle;

createSessionBtn.addEventListener("click", createSession);
cancelSessionBtn.addEventListener("click", cancelSession);

async function createSession() {
  clearPolling();
  const response = await fetch("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client: "dashboard", purpose: "photo", ttlSeconds: 600 })
  });

  const payload = await response.json();
  if (!response.ok) {
    statusEl.textContent = payload.error?.message ?? "session creation failed";
    return;
  }

  activeSession = payload;
  sessionIdEl.textContent = payload.sessionId;
  senderUrlEl.textContent = payload.senderUrl;
  receiverWsUrlEl.textContent = payload.receiverWsUrl;
  statusEl.textContent = "waiting_for_phone";
  qrImage.src = payload.qrUrl;
  cancelSessionBtn.disabled = false;

  pollHandle = window.setInterval(pollStatus, 1000);
}

async function pollStatus() {
  if (!activeSession) {
    return;
  }

  const response = await fetch(`/api/sessions/${encodeURIComponent(activeSession.sessionId)}/status`);
  const payload = await response.json();

  if (!response.ok) {
    statusEl.textContent = payload.error?.message ?? "status error";
    return;
  }

  statusEl.textContent = `${payload.state} | phone:${payload.phoneConnected} receiver:${payload.receiverConnected}`;

  if (payload.hasPhoto) {
    const photoPayload = await fetchPhoto(activeSession.sessionId);
    if (photoPayload?.dataBase64) {
      lastPhoto.src = `data:image/${photoPayload.format};base64,${photoPayload.dataBase64}`;
      lastPhoto.hidden = false;
    }
  }
}

async function fetchPhoto(sessionId) {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/photo`);
  if (!response.ok) {
    return null;
  }
  return response.json();
}

async function cancelSession() {
  if (!activeSession) {
    return;
  }

  await fetch(`/api/sessions/${encodeURIComponent(activeSession.sessionId)}/cancel`, { method: "POST" });
  statusEl.textContent = "cancelled";
  cancelSessionBtn.disabled = true;
  clearPolling();
}

function clearPolling() {
  if (pollHandle) {
    window.clearInterval(pollHandle);
    pollHandle = undefined;
  }
}
