#!/usr/bin/env bash
set -euo pipefail

collection="${1:-support_kb}"
host="${QDRANT_HOST:-http://localhost:6333}"

curl -fsS -X PUT "${host}/collections/${collection}" \
  -H 'Content-Type: application/json' \
  -d '{"vectors":{"size":1536,"distance":"Cosine"}}'
echo
echo "Collection ${collection} is ready at ${host}"
