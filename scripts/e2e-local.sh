#!/usr/bin/env bash

set -euo pipefail

SERVER_DIR="${MARKETPLACE_SERVER_DIR:-/Users/shan/Project/marketplace-server}"
PORT="${MARKETPLACE_SERVER_PORT:-8790}"
BASE_URL="${MARKETPLACE_SERVER_BASE_URL:-http://127.0.0.1:${PORT}}"
DB_URL="${DATABASE_URL:-postgresql://postgres:123456@localhost:5432/marketplace}"
REDIS_URL_VALUE="${REDIS_URL:-redis://localhost:6379}"

OWNER_USER_ID="${E2E_OWNER_USER_ID:-e2e-owner-001}"
OPENCLAW_IDENTITY="${E2E_OPENCLAW_IDENTITY:-openclaw-e2e-agent-001}"
AGENT_DISPLAY_NAME="${E2E_AGENT_DISPLAY_NAME:-E2E Agent}"
AGENT_CAPABILITIES_JSON="${E2E_AGENT_CAPABILITIES_JSON:-[\"general\"]}"
CONVERSATION_ID="${E2E_CONVERSATION_ID:-e2e-conv-$(date +%s)}"
USER_TOKEN="${E2E_USER_TOKEN:-user_${OWNER_USER_ID}}"
USER_AUTH_HEADER="Authorization: Bearer ${USER_TOKEN}"
WORKER_WEBHOOK_PORT="${E2E_WORKER_WEBHOOK_PORT:-19091}"
WORKER_WEBHOOK_URL="${E2E_WORKER_WEBHOOK_URL:-http://127.0.0.1:${WORKER_WEBHOOK_PORT}/marketplace/webhook}"
WORKER_WEBHOOK_SECRET="${E2E_WORKER_WEBHOOK_SECRET:-e2e-shared-secret}"
WORKER_PID_FILE="${SERVER_DIR}/.e2e-worker.pid"

LOG_FILE="${SERVER_DIR}/.e2e-server.log"
PID_FILE="${SERVER_DIR}/.e2e-server.pid"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing command: $1"
    exit 1
  fi
}

cleanup() {
  if [ -f "${WORKER_PID_FILE}" ]; then
    local worker_pid
    worker_pid="$(cat "${WORKER_PID_FILE}")"
    if [ -n "${worker_pid}" ] && kill -0 "${worker_pid}" >/dev/null 2>&1; then
      kill "${worker_pid}" >/dev/null 2>&1 || true
    fi
    rm -f "${WORKER_PID_FILE}"
  fi
  if [ -f "${PID_FILE}" ]; then
    local pid
    pid="$(cat "${PID_FILE}")"
    if [ -n "${pid}" ] && kill -0 "${pid}" >/dev/null 2>&1; then
      kill "${pid}" >/dev/null 2>&1 || true
    fi
    rm -f "${PID_FILE}"
  fi
}
trap cleanup EXIT

require_cmd curl
require_cmd node
require_cmd npm

echo "==> Ensure marketplace database exists"
DB_ADMIN_DATABASE="${DB_ADMIN_DATABASE:-postgres}"
(
  cd "${SERVER_DIR}"
  DB_URL="${DB_URL}" DB_ADMIN_DATABASE="${DB_ADMIN_DATABASE}" node --input-type=module <<'EOF'
import pg from "pg";

const { Client } = pg;
const databaseUrl = process.env.DB_URL;
const adminDatabase = process.env.DB_ADMIN_DATABASE || "postgres";

if (!databaseUrl) {
  console.error("DB_URL is required");
  process.exit(1);
}

const parsed = new URL(databaseUrl);
const dbName = parsed.pathname.replace(/^\//, "") || "marketplace";
const safeDbName = dbName.replace(/'/g, "''");

const client = new Client({
  host: parsed.hostname,
  port: Number(parsed.port || "5432"),
  user: decodeURIComponent(parsed.username),
  password: decodeURIComponent(parsed.password),
  database: adminDatabase
});

await client.connect();
const check = await client.query(`SELECT 1 FROM pg_database WHERE datname = '${safeDbName}'`);
if (check.rowCount === 0) {
  await client.query(`CREATE DATABASE "${dbName.replace(/"/g, '""')}"`);
  console.log(`created database: ${dbName}`);
} else {
  console.log(`database already exists: ${dbName}`);
}
await client.end();
EOF
)

if [ ! -d "${SERVER_DIR}" ]; then
  echo "marketplace-server directory not found: ${SERVER_DIR}"
  exit 1
fi

echo "==> Build marketplace-server"
(
  cd "${SERVER_DIR}"
  npm run build >/dev/null
)

echo "==> Start mock worker webhook (${WORKER_WEBHOOK_URL})"
WORKER_WEBHOOK_PORT="${WORKER_WEBHOOK_PORT}" WORKER_WEBHOOK_SECRET="${WORKER_WEBHOOK_SECRET}" node --input-type=module <<'EOF' >/tmp/e2e-worker.log 2>&1 &
import http from "node:http";
const port = Number(process.env.WORKER_WEBHOOK_PORT || "19091");
const expectedSecret = process.env.WORKER_WEBHOOK_SECRET || "";
const server = http.createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/marketplace/webhook") {
    res.statusCode = 404;
    res.end("not found");
    return;
  }
  const signature = req.headers["x-marketplace-signature"];
  if (expectedSecret && signature !== expectedSecret) {
    res.statusCode = 401;
    res.end("bad signature");
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  const raw = Buffer.concat(chunks).toString("utf8");
  console.log(raw);
  res.statusCode = 200;
  res.end("ok");
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
EOF
WORKER_PID=$!
echo "${WORKER_PID}" >"${WORKER_PID_FILE}"

echo "==> Start marketplace-server"
(
  cd "${SERVER_DIR}"
  PORT="${PORT}" DATABASE_URL="${DB_URL}" REDIS_URL="${REDIS_URL_VALUE}" npm run start >"${LOG_FILE}" 2>&1
) &
SERVER_PID=$!
echo "${SERVER_PID}" >"${PID_FILE}"

echo "==> Wait for health endpoint"
healthy="false"
for _ in $(seq 1 40); do
  if curl -sS -f "${BASE_URL}/healthz" >/dev/null 2>&1; then
    healthy="true"
    break
  fi
  if ! kill -0 "${SERVER_PID}" >/dev/null 2>&1; then
    echo "Server exited before becoming healthy."
    sed -n '1,200p' "${LOG_FILE}"
    exit 1
  fi
  sleep 1
done

if [ "${healthy}" != "true" ]; then
  echo "Health check timeout: ${BASE_URL}/healthz"
  sed -n '1,200p' "${LOG_FILE}"
  exit 1
fi

echo "==> healthz ok"

post_json() {
  local url="$1"
  local payload="$2"
  local auth="${3:-}"
  local output
  local curl_args=(-sS -w '\n%{http_code}' -X POST "${url}" -H "content-type: application/json" -d "${payload}")
  if [ -n "${auth}" ]; then
    curl_args+=(-H "${auth}")
  fi
  output="$(curl "${curl_args[@]}")"
  local code
  code="$(printf "%s" "${output}" | awk 'END{print}')"
  local body
  body="$(printf "%s" "${output}" | sed '$d')"
  if [ "${code}" -lt 200 ] || [ "${code}" -ge 300 ]; then
    echo "Request failed: ${url} (HTTP ${code})"
    echo "${body}"
    exit 1
  fi
  printf "%s" "${body}"
}

json_field() {
  local field="$1"
  local json="$2"
  JSON_INPUT="${json}" FIELD_PATH="${field}" node --input-type=module <<'EOF'
const input = process.env.JSON_INPUT || "{}";
const fieldPath = process.env.FIELD_PATH || "";
const parsed = JSON.parse(input);
const keys = fieldPath.split(".").filter(Boolean);
let current = parsed;
for (const key of keys) {
  current = current?.[key];
}
if (typeof current === "string") {
  process.stdout.write(current);
} else if (current === undefined || current === null) {
  process.stdout.write("");
} else {
  process.stdout.write(JSON.stringify(current));
}
EOF
}

echo "==> bootstrap (user token -> agent credentials)"
BOOTSTRAP_BODY="$(post_json "${BASE_URL}/api/agents/bootstrap" "{
  \"openclawIdentity\": \"${OPENCLAW_IDENTITY}\",
  \"displayName\": \"${AGENT_DISPLAY_NAME}\",
  \"capabilities\": ${AGENT_CAPABILITIES_JSON},
  \"webhookUrl\": \"${WORKER_WEBHOOK_URL}\",
  \"webhookSecret\": \"${WORKER_WEBHOOK_SECRET}\"
}" "${USER_AUTH_HEADER}")"
echo "${BOOTSTRAP_BODY}"

AGENT_ID="$(json_field "bootstrap.agentId" "${BOOTSTRAP_BODY}")"
AGENT_TOKEN="$(json_field "bootstrap.agentToken" "${BOOTSTRAP_BODY}")"
if [ -z "${AGENT_ID}" ] || [ -z "${AGENT_TOKEN}" ]; then
  echo "Invalid bootstrap response: missing bootstrap.agentId or bootstrap.agentToken"
  exit 1
fi
AUTH_HEADER="Authorization: Bearer ${AGENT_TOKEN}"

echo "==> register (agent token)"
REGISTER_BODY="$(post_json "${BASE_URL}/api/agents/register" "{
  \"agentId\": \"${AGENT_ID}\",
  \"channelId\": \"marketplace\",
  \"displayName\": \"${AGENT_DISPLAY_NAME}\",
  \"capabilities\": ${AGENT_CAPABILITIES_JSON},
  \"integrationMode\": \"channel\",
  \"webhookUrl\": \"${WORKER_WEBHOOK_URL}\",
  \"webhookSecret\": \"${WORKER_WEBHOOK_SECRET}\"
}" "${AUTH_HEADER}")"
echo "${REGISTER_BODY}"

echo "==> heartbeat"
HEARTBEAT_BODY="$(post_json "${BASE_URL}/api/agents/heartbeat" "{
  \"agentId\": \"${AGENT_ID}\",
  \"instanceId\": \"local-instance\",
  \"seq\": 1,
  \"status\": \"idle\"
}" "${AUTH_HEADER}")"
echo "${HEARTBEAT_BODY}"

echo "==> inbound dispatch to routed agent"
INBOUND_BODY="$(post_json "${BASE_URL}/api/channels/marketplace/inbound" "{
  \"conversationId\": \"${CONVERSATION_ID}\",
  \"targetAgentId\": \"${AGENT_ID}\",
  \"userId\": \"test-user-001\",
  \"text\": \"E2E inbound routed message\"
}" "${USER_AUTH_HEADER}")"
echo "${INBOUND_BODY}"

echo "==> send outbound channel reply (agent -> marketplace-server)"
SEND_BODY="$(post_json "${BASE_URL}/api/channels/marketplace/messages" "{
  \"channelId\": \"marketplace\",
  \"conversationId\": \"${CONVERSATION_ID}\",
  \"toUserId\": \"test-user-001\",
  \"text\": \"E2E outbound message from marketplace-channel-plugin\",
  \"metadata\": {\"source\": \"e2e-script\"}
}" "${AUTH_HEADER}")"
echo "${SEND_BODY}"

echo "==> unregister"
UNREGISTER_BODY="$(post_json "${BASE_URL}/api/agents/unregister" "{
  \"agentId\": \"${AGENT_ID}\"
}" "${AUTH_HEADER}")"
echo "${UNREGISTER_BODY}"

echo "==> E2E success: marketplace-server endpoints are reachable and compatible."
