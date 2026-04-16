import { createServer } from "node:http";

function readArg(name, fallback) {
  const raw = process.argv.find((item) => item.startsWith(`--${name}=`));
  if (!raw) return fallback;
  const value = raw.slice(name.length + 3).trim();
  return value || fallback;
}

const MOCK_MARKETPLACE_PORT = Number(readArg("port", "19090"));
const GATEWAY_BASE_URL = readArg("gateway-base-url", "http://127.0.0.1:8080");
const WEBHOOK_PATH = readArg("webhook-path", "/marketplace/webhook");
const WEBHOOK_SECRET = readArg("webhook-secret", "");
const WEBHOOK_TEXT = readArg("webhook-text", "Hello from local debug script.");

const MOCK_BASE_URL = `http://127.0.0.1:${MOCK_MARKETPLACE_PORT}`;
const outboundPath = readArg("outbound-path", "/api/channels/marketplace/messages");

function now() {
  return new Date().toISOString();
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

function writeJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(payload));
}

const server = createServer(async (req, res) => {
  const url = req.url ?? "/";
  const method = req.method ?? "GET";
  const body = await readJson(req);

  if (method === "POST" && url === "/api/agents/register") {
    console.log(`[${now()}] mock register`, body);
    return writeJson(res, 200, { ok: true, message: "registered" });
  }
  if (method === "POST" && url === "/api/agents/heartbeat") {
    console.log(`[${now()}] mock heartbeat`, body);
    return writeJson(res, 200, { ok: true, message: "heartbeat accepted" });
  }
  if (method === "POST" && url === "/api/agents/unregister") {
    console.log(`[${now()}] mock unregister`, body);
    return writeJson(res, 200, { ok: true, message: "unregistered" });
  }
  if (method === "POST" && url === outboundPath) {
    console.log(`[${now()}] mock outbound message`, body);
    return writeJson(res, 200, { ok: true, messageId: `out-${Date.now()}` });
  }

  writeJson(res, 404, { ok: false, error: "not found", method, url });
});

async function triggerInboundWebhook() {
  const payload = {
    messageId: `msg-${Date.now()}`,
    conversationId: "conv-local-debug",
    userId: "user-local-debug",
    text: WEBHOOK_TEXT,
    metadata: {
      source: "local-debug-script"
    }
  };

  const headers = { "content-type": "application/json" };
  if (WEBHOOK_SECRET) headers["x-marketplace-signature"] = WEBHOOK_SECRET;

  const url = `${GATEWAY_BASE_URL}${WEBHOOK_PATH}`;
  console.log(`[${now()}] sending inbound webhook -> ${url}`);
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload)
  });
  const text = await response.text().catch(() => "");
  console.log(`[${now()}] inbound webhook response`, response.status, text);
}

server.listen(MOCK_MARKETPLACE_PORT, () => {
  console.log(`[${now()}] mock marketplace listening at ${MOCK_BASE_URL}`);
  console.log(`[${now()}] set plugin env to:`);
  console.log(`export MARKETPLACE_BASE_URL="${MOCK_BASE_URL}"`);
  console.log(`export MARKETPLACE_OUTBOUND_MESSAGE_PATH="${outboundPath}"`);
  console.log(`export MARKETPLACE_WEBHOOK_PATH="${WEBHOOK_PATH}"`);
  if (WEBHOOK_SECRET) {
    console.log(`export MARKETPLACE_WEBHOOK_SECRET="${WEBHOOK_SECRET}"`);
  }

  setTimeout(() => {
    void triggerInboundWebhook().catch((error) => {
      console.error(`[${now()}] inbound webhook trigger failed`, error);
    });
  }, 1500);
});

process.on("SIGINT", () => {
  console.log(`\n[${now()}] shutting down mock marketplace...`);
  server.close(() => process.exit(0));
});
