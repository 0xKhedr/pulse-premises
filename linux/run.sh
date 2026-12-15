#!/bin/bash
set -euo pipefail
TASK_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -f "$TASK_ROOT/.env" ]; then
    export SBMS_ENV_FILE="$TASK_ROOT/.env"
else
    export DB_FILE="${DB_FILE:-$TASK_ROOT/smarthome.db}"
    export UPLOAD_DIR="${UPLOAD_DIR:-$TASK_ROOT/uploads}"
fi
export PORT="${PORT:-8000}"
cd "$TASK_ROOT/web"
if [ "${SBMS_RELOAD:-0}" = "1" ]; then exec npm run dev; fi
if [ ! -f .next/BUILD_ID ]; then npm run build; fi
exec npm start
