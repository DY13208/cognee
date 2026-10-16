#!/usr/bin/env bash
# Called from compose-up.sh after dependencies are up, before final recreation.
set -euo pipefail

module=cognee.modules.migration.deploy_ontology
probe=0
docker compose run --rm --no-deps --entrypoint python cognee -m "$module" --check || probe=$?
if [[ "$probe" -eq 0 ]]; then
  echo "[ontology-migration] not needed"
  exit 0
fi
if [[ "$probe" -ne 10 ]]; then
  echo "[ontology-migration] probe failed; no source data changed" >&2
  exit "$probe"
fi

running="$(docker compose ps --status running --services)"
writers=()
while IFS= read -r service; do
  case "$service" in cognee|cognee-mcp) writers+=("$service") ;; esac
done <<<"$running"

restore_writers() {
  local status=$?
  trap - EXIT
  if [[ ${#writers[@]} -gt 0 ]]; then
    if ! docker compose start "${writers[@]}"; then
      echo "[ontology-migration] failed to restore local services" >&2
      [[ "$status" -ne 0 ]] || status=1
    fi
  fi
  exit "$status"
}
trap restore_writers EXIT
if [[ ${#writers[@]} -gt 0 ]]; then
  docker compose stop "${writers[@]}"
fi
running="$(docker compose ps --status running --services)"
if grep -Eq '^(cognee|cognee-mcp)$' <<<"$running"; then
  echo "[ontology-migration] writers still running; refusing migration" >&2
  exit 1
fi

echo "[ontology-migration] backing up, merging, verifying and cleaning approved sources"
docker compose run --rm --no-deps -e ONTOLOGY_MERGE_OFFLINE=1 \
  --entrypoint python cognee -m "$module"
