#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../web"
if ! command -v node >/dev/null 2>&1; then echo 'Install Node.js 24 (or 22.13+) first.' >&2; exit 1; fi
node -e "const [major,minor]=process.versions.node.split('.').map(Number);if(major<22||(major===22&&minor<13)){console.error('Node.js 22.13+ is required');process.exit(1)}"
npm ci
npm run build
echo 'Installed the fullstack Next.js application. Configure web/.env.local or the root .env, then run bash linux/run.sh.'
