# Changelog

All notable changes to this project are documented in this file.

The format is based on Keep a Changelog, and this project follows Semantic Versioning.

## [Unreleased]

### Added

- Full marketplace channel messaging pipeline:
  - Inbound webhook receiver and payload validation.
  - Conversation-scoped routing to embedded OpenClaw agent session.
  - Outbound reply delivery with reply-chain metadata.
  - Gateway method `marketplace.sendMessage` for proactive outbound messages.
- Local integration debug script:
  - Added `npm run debug:local-channel` to run a mock marketplace service and auto-trigger one inbound webhook.
- One-command real E2E debug script:
  - Added `npm run debug:e2e` to validate integration with local `marketplace-server`.
- New runtime env vars for message pipeline:
  - `MARKETPLACE_WEBHOOK_SECRET`
  - `MARKETPLACE_WEBHOOK_PATH`
  - `MARKETPLACE_OUTBOUND_MESSAGE_PATH`

## [0.1.0] - 2026-04-13

### Added

- Initial standalone Marketplace channel plugin skeleton.
- Marketplace registration, heartbeat, and unregister runtime flow.
- Plugin manifest hardening for ClawHub/OpenClaw publish requirements:
  - Added channel env metadata and channel config descriptors.
  - Added UI hints and schema defaults/constraints.
- Runtime resilience improvements:
  - Configurable heartbeat interval (`MARKETPLACE_HEARTBEAT_INTERVAL_MS`).
  - HTTP non-2xx error handling for marketplace API calls.
- Documentation improvements:
  - Expanded README with setup, config, publish flow, and troubleshooting.
  - Added `.env.example`.
  - Added local release dry-run script (`npm run release:dry-run`).
