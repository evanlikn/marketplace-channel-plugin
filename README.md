# Marketplace Channel Plugin

`marketplace-channel-plugin` is a standalone OpenClaw channel plugin used to publish a local agent instance to a Marketplace service and keep it alive with heartbeat.

This repository has been aligned with OpenClaw/ClawHub plugin publish guidance:

- Native plugin manifest (`openclaw.plugin.json`) with required `id` + `configSchema`
- Channel metadata (`channels`, `channelEnvVars`, `channelConfigs`)
- Compatible package metadata (`package.json > openclaw`)
- Release flow through `clawhub package publish`

## Features

- Bootstrap marketplace identity (`/api/agents/bootstrap`)
- Register agent to marketplace (`/api/agents/register`)
- Send periodic heartbeat (`/api/agents/heartbeat`)
- Unregister agent (`/api/agents/unregister`)
- Inbound message webhook (`MARKETPLACE_WEBHOOK_PATH`) for receiving user messages
- Route inbound messages to OpenClaw embedded agent sessions (conversation scoped)
- Outbound reply delivery to marketplace (`MARKETPLACE_OUTBOUND_MESSAGE_PATH`)
- Gateway RPC method for active push: `marketplace.sendMessage`
- Setup adapter for OpenClaw setup wizard (`openclaw setup`)
- Manual commands:
  - `marketplace-channel-setup`
  - `marketplace-channel-login`
  - `marketplace-channel-logout`
  - `marketplace-channel-auth-status`
  - `marketplace-channel-publish`
  - `marketplace-channel-unpublish`
- Optional auto-start on boot via env flag

## Requirements

- Node.js >= 22
- pnpm or npm
- OpenClaw runtime that matches `package.json > openclaw.compat`

## Install Dependencies

```bash
pnpm install
```

## Local Development

```bash
pnpm typecheck
pnpm build
```

## Local Integration Debug

Use the built-in local debug script to simulate marketplace services and trigger one inbound webhook.

```bash
npm run debug:local-channel
```

Optional args for debug script:

- `--gateway-base-url=http://127.0.0.1:8080`
- `--port=19090`
- `--webhook-text="Hello from local debug script."`

The script provides mock endpoints:

- `POST /api/agents/register`
- `POST /api/agents/heartbeat`
- `POST /api/agents/unregister`
- `POST /api/channels/marketplace/messages`

## One-command E2E Debug (plugin + marketplace-server)

Run:

```bash
npm run debug:e2e
```

This script will:

- Build and start `marketplace-server`
- Wait for `GET /healthz`
- Validate:
  - `POST /api/agents/register`
  - `POST /api/agents/heartbeat`
  - `POST /api/channels/marketplace/messages`
  - `POST /api/agents/unregister`

Useful env overrides:

- `MARKETPLACE_SERVER_DIR` (default `/Users/shan/Project/marketplace-server`)
- `MARKETPLACE_SERVER_BASE_URL` (default `http://127.0.0.1:8787`)
- `DATABASE_URL` (default `postgresql://postgres:postgres@localhost:5432/marketplace`)
- `REDIS_URL` (default `redis://localhost:6379`)
- `E2E_OWNER_USER_ID`, `E2E_OPENCLAW_IDENTITY`, `E2E_CONVERSATION_ID`

## Release Dry Run

Local one-command release preflight:

```bash
npm run release:dry-run
```

Optional source override (defaults to current directory):

```bash
bash ./scripts/release.sh your-org/marketplace-channel-plugin
```

## Runtime Configuration

The plugin reads runtime values from environment variables:

### Minimal Variables (Required + Recommended)

Required (must set):

- `MARKETPLACE_BASE_URL`

Recommended for production:

- `MARKETPLACE_AGENT_WEBHOOK_URL` (required in routed multi-agent mode)
- `MARKETPLACE_CHANNEL_ENABLED=true` (auto publish on startup)
- `MARKETPLACE_WEBHOOK_SECRET` (protect inbound webhook)

Minimal copy/paste example:

```bash
export MARKETPLACE_BASE_URL="https://marketplace.example.com"
export MARKETPLACE_AGENT_WEBHOOK_URL="https://agent-1.example.com/marketplace/webhook"
export MARKETPLACE_CHANNEL_ENABLED=true
export MARKETPLACE_WEBHOOK_SECRET="shared-secret"
```

Login flow:

1. Run OpenClaw setup wizard (`openclaw setup`) and select Marketplace channel, or run `marketplace-channel-setup`.
2. If prompted, run `marketplace-channel-login`.
3. Approve login in marketplace account with `userCode` / `verificationUrl`.
4. Run `marketplace-channel-setup` again (or `marketplace-channel-publish`) to finish publish.

Direct login flow (without wizard):

1. Run `marketplace-channel-login`.
2. Browser opens marketplace authorization page with a one-time user code.
3. Approve login in marketplace account.
4. Plugin stores owner token + refresh token locally and uses them automatically.

`MARKETPLACE_OWNER_TOKEN` is now optional and only used as fallback (for local debug or CI).

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MARKETPLACE_CHANNEL_ENABLED` | No | `false` | Whether to auto publish + start heartbeat on startup |
| `MARKETPLACE_BASE_URL` | Yes | - | Marketplace API base URL |
| `MARKETPLACE_OWNER_TOKEN` | No | - | Optional fallback token. Preferred flow is `marketplace-channel-login` |
| `MARKETPLACE_AGENT_CAPABILITIES` | No | - | Fallback comma-separated capability list, only used when runtime cannot provide capabilities |
| `MARKETPLACE_HEARTBEAT_INTERVAL_MS` | No | `15000` | Heartbeat interval in milliseconds (minimum `5000`) |
| `MARKETPLACE_WEBHOOK_SECRET` | No | - | Shared secret for inbound webhook header `x-marketplace-signature` |
| `MARKETPLACE_WEBHOOK_PATH` | No | `/marketplace/webhook` | Inbound webhook route path |
| `MARKETPLACE_OUTBOUND_MESSAGE_PATH` | No | `/api/channels/marketplace/messages` | Marketplace API path used to send replies |
| `MARKETPLACE_AGENT_WEBHOOK_URL` | Yes (for routed multi-agent chat) | - | Public webhook URL registered to marketplace-server for this agent instance |

Example:

```bash
export MARKETPLACE_CHANNEL_ENABLED=true
export MARKETPLACE_BASE_URL="https://marketplace.example.com"
export MARKETPLACE_AGENT_CAPABILITIES="general,tools"
export MARKETPLACE_HEARTBEAT_INTERVAL_MS=15000
export MARKETPLACE_WEBHOOK_SECRET="shared-secret"
export MARKETPLACE_WEBHOOK_PATH="/marketplace/webhook"
export MARKETPLACE_OUTBOUND_MESSAGE_PATH="/api/channels/marketplace/messages"
export MARKETPLACE_AGENT_WEBHOOK_URL="https://agent-1.example.com/marketplace/webhook"
```

## Channel Message Pipeline

### 1) Inbound (Marketplace -> OpenClaw)

Marketplace should call:

- `POST {gatewayBaseUrl}{MARKETPLACE_WEBHOOK_PATH}`
- Header: `x-marketplace-signature: <MARKETPLACE_WEBHOOK_SECRET>` (if configured)
- JSON payload:

```json
{
  "messageId": "msg-001",
  "conversationId": "conv-100",
  "userId": "user-88",
  "text": "Please summarize today's tasks.",
  "metadata": {
    "source": "marketplace-ui"
  }
}
```

The plugin maps `conversationId` to a stable OpenClaw session id and routes the message into `runtime.agent.runEmbeddedAgent(...)`.

### 2) Reply Chain (OpenClaw -> Marketplace)

After the agent returns text, plugin posts to:

- `POST {MARKETPLACE_BASE_URL}{MARKETPLACE_OUTBOUND_MESSAGE_PATH}`

Body contains:

- `conversationId`
- `toUserId`
- `text`
- `inReplyToMessageId` (when inbound provides `messageId`)
- `routeSessionId` (for traceability)

### 3) Active Outbound Send (without inbound webhook)

Plugin exposes gateway method:

- `marketplace.sendMessage`

Params:

```json
{
  "conversationId": "conv-100",
  "toUserId": "user-88",
  "text": "Manually pushed message.",
  "inReplyToMessageId": "msg-001",
  "metadata": {
    "source": "operator"
  }
}
```

This allows an operator-side service to push proactive messages into a marketplace conversation.

## Multi-agent Routing Mode

To achieve Telegram-like behavior where any configured agent can be routed by `marketplace-server`:

- plugin calls `POST /api/agents/bootstrap` first, using OpenClaw runtime identity + owner token
- server maps `(ownerUserId, openclawIdentity)` to a stable `agentId` and issues `agentToken`
- each agent instance must expose and register its own `MARKETPLACE_AGENT_WEBHOOK_URL`
- `marketplace-server` dispatches user inbound messages through `POST /api/channels/marketplace/inbound`
- server picks target agent by conversation binding (or online fallback) and forwards to that agent webhook

## ClawHub Publish Flow

Follow the official package publish flow:

```bash
# 1) Local validation dry-run (typecheck/build + packaging check)
npm run release:dry-run

# 2) Publish
clawhub package publish your-org/marketplace-channel-plugin
```

After publishing, users install with:

```bash
openclaw plugins install clawhub:@marketplace/openclaw-plugin-channel
```

## Pre-publish Checklist

- `openclaw.plugin.json` exists and validates
- `package.json` contains `openclaw.extensions` and `openclaw.compat`
- Build passes: `pnpm typecheck && pnpm build`
- README includes setup, config, and usage instructions
- Source repository is public and maintained (recommended by community plugin quality bar)

## Manual Commands

When plugin is loaded and config is valid:

- `marketplace-channel-setup`: guided setup with controlled config writes (recommended)
- `marketplace-channel-publish`: publish immediately
- `marketplace-channel-unpublish`: stop heartbeat and unregister

## Troubleshooting

- `Missing login credentials`: run `marketplace-channel-login`, or set `MARKETPLACE_OWNER_TOKEN` as fallback.
- Heartbeat errors in logs: verify marketplace endpoint and token scope.
- Registration API non-2xx: plugin now throws explicit HTTP status and response body for faster diagnosis.
