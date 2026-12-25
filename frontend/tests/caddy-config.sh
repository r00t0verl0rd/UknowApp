#!/usr/bin/env bash
# Run from the repository root after building frontend/dist.
set -Eeuo pipefail

expected='uknowschool.ru, www.uknowschool.ru'
custom='test.uknowschool.ru'
# Match the Caddy runtime image actually used by the frontend Dockerfile.
image=$(awk 'tolower($1) == "from" && $2 ~ /^caddy:/ {print $2}' frontend/Dockerfile)
test -n "$image"
config="$PWD/frontend/Caddyfile:/etc/caddy/Caddyfile:ro"

compose_address() {
  "$@" docker compose --env-file /dev/null -f docker-compose.yml -f <(printf "services:\n  core:\n    env_file: !reset []\n") config --format json |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["services"]["web_panel"]["environment"]["CADDY_SITE_ADDRESS"])'
}

validate() {
  docker run --rm --entrypoint caddy \
    -v "$config" "$@" "$image" \
    validate --config /etc/caddy/Caddyfile --adapter caddyfile
}

# Reproduce production with no new .env variable and an empty override.
unset_address=$(compose_address env -u CADDY_SITE_ADDRESS)
empty_address=$(compose_address env CADDY_SITE_ADDRESS=)
custom_address=$(compose_address env CADDY_SITE_ADDRESS="$custom")
test "$unset_address" = "$expected"
test "$empty_address" = "$expected"
test "$custom_address" = "$custom"

# Real Caddy parsing/provisioning, not just a regular expression.
validate
validate -e "CADDY_SITE_ADDRESS=$unset_address"
validate -e "CADDY_SITE_ADDRESS=$custom_address"

# Start the same Caddy configuration over loopback HTTP without ACME/DNS
# dependencies. Ensure the built SPA is actually served.
tmp=$(mktemp -d)
container="uknow-caddy-smoke-$$"
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT
docker run -d --name "$container" --entrypoint caddy \
  -p 127.0.0.1::80 -e CADDY_SITE_ADDRESS=http://localhost \
  -v "$config" -v "$PWD/frontend/dist:/srv:ro" "$image" \
  run --config /etc/caddy/Caddyfile --adapter caddyfile
address=$(docker port "$container" 80/tcp)
if ! curl --retry 10 --retry-all-errors --retry-delay 1 --max-time 10 \
    -fsS -H 'Host: localhost' "http://$address/" -o "$tmp/index.html"; then
  docker logs "$container"
  exit 1
fi
cmp frontend/dist/index.html "$tmp/index.html"

# Even when the backend is absent, the proxy must emit exactly one CSP
# for each documentation page, without relaxing the SPA policy.
for path in / /docs /redoc; do
  curl -sS -H 'Host: localhost' -D "$tmp/headers" -o /dev/null "http://$address$path"
  test "$(grep -ic '^content-security-policy:' "$tmp/headers")" = 1
  policy=$(grep -i '^content-security-policy:' "$tmp/headers")
  if [ "$path" = / ]; then
    [[ "$policy" != *cdn.jsdelivr.net* ]]
  else
    [[ "$policy" == *cdn.jsdelivr.net* ]]
    [[ "$policy" == *"script-src 'self' 'unsafe-inline'"* ]]
  fi
done
