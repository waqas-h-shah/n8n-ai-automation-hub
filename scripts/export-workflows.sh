#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p exports
docker compose exec -T n8n n8n export:workflow --all --separate --output=/exports
echo "Exported workflows to ./exports"
