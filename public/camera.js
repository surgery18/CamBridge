const sessionId = window.SIMCAM_SESSION_ID;
const preview = document.getElementById("preview");
const captureCanvas = document.getElementById("captureCanvas");
const capturedImage = document.getElementById("capturedImage");
const connectionStatus = document.getElementById("connectionStatus");
const resultText = document.getElementById("resultText");
const errorPanel = document.getElementById("errorPanel");

const flipBtn = document.getElementById("flipBtn");
const torchBtn = document.getElementById("torchBtn");
const captureBtn = document.getElementById("captureBtn");
const retakeBtn = document.getElementById("retakeBtn");
const sendBtn = document.getElementById("sendBtn");

let stream;
let facingMode = "environment";
let torchEnabled = false;
let ws;
let captured;

main().catch((error) => {
  showError(`Failed to start camera UI: ${String(error)}`);
});

async function main() {
  if (!sessionId) {
    showError("Session ID missing.");
    return;
  }

  await connectWs();
  await startCamera();
  wireEvents();
}

async function connectWs() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${protocol}//${window.location.host}/ws/sender/${encodeURIComponent(sessionId)}`;

  ws = new WebSocket(wsUrl);
  ws.onopen = () => {
    connectionStatus.textContent = "Connected to bridge";
  };

  ws.onmessage = (event) => {
    const msg = parseJson(event.data);
    if (!msg) {
      return;
    }

    if (msg.type === "ack") {
      resultText.textContent = "Photo sent successfully.";
    }

    if (msg.type === "error") {
      showError(msg.message || "Bridge returned an error");
    }

    if (msg.type === "session_cancelled") {
      showError("Session cancelled by receiver.");
      sendBtn.disabled = true;
      captureBtn.disabled = true;
    }
  };

  ws.onclose = () => {
    connectionStatus.textContent = "Disconnected";
  };
}

async function startCamera() {
  if (!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) {
    showError("getUserMedia is unavailable in this browser.");
    return;
  }

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: 1920 },
        height: { ideal: 1080 }
      },
      audio: false
    });
  } catch (error) {
    const hint = window.isSecureContext
      ? "Camera permission denied or unavailable."
      : "This page is not in a secure context. Use HTTPS tunnel (ngrok/localtunnel) or localhost.";
    showError(`${hint} ${String(error)}`);
    return;
  }

  preview.srcObject = stream;
}

function wireEvents() {
  flipBtn.addEventListener("click", async () => {
    facingMode = facingMode === "environment" ? "user" : "environment";
    stopStream();
    await startCamera();
  });

  torchBtn.addEventListener("click", async () => {
    if (!stream) {
      return;
    }

    const [track] = stream.getVideoTracks();
    const capabilities = track.getCapabilities ? track.getCapabilities() : {};
    if (!capabilities.torch) {
      resultText.textContent = "Torch unsupported on this device/browser.";
      return;
    }

    torchEnabled = !torchEnabled;
    try {
      await track.applyConstraints({ advanced: [{ torch: torchEnabled }] });
      resultText.textContent = `Torch ${torchEnabled ? "enabled" : "disabled"}`;
    } catch {
      resultText.textContent = "Unable to change torch state.";
    }
  });

  captureBtn.addEventListener("click", () => {
    if (!stream || !preview.videoWidth || !preview.videoHeight) {
      showError("Camera not ready.");
      return;
    }

    captureCanvas.width = preview.videoWidth;
    captureCanvas.height = preview.videoHeight;
    const ctx = captureCanvas.getContext("2d");

    if (!ctx) {
      showError("Canvas context unavailable.");
      return;
    }

    ctx.drawImage(preview, 0, 0, captureCanvas.width, captureCanvas.height);
    const dataUrl = captureCanvas.toDataURL("image/jpeg", 0.9);
    captured = {
      format: "jpeg",
      dataBase64: dataUrl.replace(/^data:image\/\w+;base64,/, ""),
      width: captureCanvas.width,
      height: captureCanvas.height,
      orientation: captureCanvas.width > captureCanvas.height ? "landscape" : "portrait",
      capturedAt: new Date().toISOString(),
      cameraFacing: facingMode
    };

    capturedImage.src = dataUrl;
    capturedImage.hidden = false;
    preview.hidden = true;
    retakeBtn.hidden = false;
    sendBtn.hidden = false;
  });

  retakeBtn.addEventListener("click", () => {
    captured = undefined;
    capturedImage.hidden = true;
    preview.hidden = false;
    retakeBtn.hidden = true;
    sendBtn.hidden = true;
    resultText.textContent = "";
  });

  sendBtn.addEventListener("click", () => {
    if (!captured) {
      showError("Take a photo first.");
      return;
    }

    if (!ws || ws.readyState !== WebSocket.OPEN) {
      showError("WebSocket not connected.");
      return;
    }

    ws.send(
      JSON.stringify({
        type: "photo",
        format: captured.format,
        dataBase64: captured.dataBase64,
        width: captured.width,
        height: captured.height,
        orientation: captured.orientation,
        capturedAt: captured.capturedAt,
        cameraFacing: captured.cameraFacing
      })
    );

    resultText.textContent = "Sending...";
  });
}

function stopStream() {
  if (!stream) {
    return;
  }

  for (const track of stream.getTracks()) {
    track.stop();
  }
}

function showError(message) {
  errorPanel.hidden = false;
  errorPanel.textContent = message;
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

window.addEventListener("beforeunload", () => {
  stopStream();
});
