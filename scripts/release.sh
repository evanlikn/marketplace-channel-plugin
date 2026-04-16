#!/usr/bin/env bash

set -euo pipefail

SOURCE="${1:-.}"

echo "==> Running typecheck"
npm run typecheck

echo "==> Running build"
npm run build

if ! command -v clawhub >/dev/null 2>&1; then
  echo "Error: 'clawhub' CLI is not installed or not in PATH."
  echo "Install with: npm i -g clawhub"
  exit 1
fi

if clawhub package publish --help | rg -- "--dry-run" >/dev/null 2>&1; then
  echo "==> Running ClawHub package publish dry-run (source: ${SOURCE})"
  clawhub package publish "${SOURCE}" --dry-run
else
  echo "==> Current clawhub CLI does not support --dry-run, falling back to npm pack --dry-run"
  npm pack --dry-run >/dev/null
  echo "==> Validation-only dry-run completed (no publish executed)"
  echo "==> To publish for real, run: clawhub package publish \"${SOURCE}\""
fi

echo "==> Release dry-run completed"
