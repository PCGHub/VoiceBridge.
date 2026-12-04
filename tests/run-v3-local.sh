#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Dedicated, disposable containers; never point this fixture runner at a hosted Supabase database.
run_id="voicebridge-v3-test-$$"
db="${run_id}-db"
auth="${run_id}-auth"
rest="${run_id}-rest"
livekit="${run_id}-media"
logs="$(mktemp -d)"
gateway_pid=''
app_pid=''
cleanup() {
  status=$?
  [[ -z "$app_pid" ]] || kill "$app_pid" 2>/dev/null || true
  [[ -z "$gateway_pid" ]] || kill "$gateway_pid" 2>/dev/null || true
  if (( status != 0 )); then
    cat "$logs/app.log" "$logs/gateway.log" 2>/dev/null || true
  fi
  docker rm -f "$auth" "$rest" "$db" "$livekit" >/dev/null 2>&1 || true
  docker network rm "$run_id" >/dev/null 2>&1 || true
  rm -rf "$logs"
}
trap cleanup EXIT

export V3_TEST_GATEWAY_PORT="${V3_TEST_GATEWAY_PORT:-5547}"
export V3_TEST_AUTH_PORT="${V3_TEST_AUTH_PORT:-5548}"
export V3_TEST_REST_PORT="${V3_TEST_REST_PORT:-5549}"
export PORT="${V3_TEST_APP_PORT:-3103}"
media_port="${V3_TEST_LIVEKIT_PORT:-7892}"
media_tcp=$((media_port + 1))
media_udp=$((media_port + 2))
export V3_TEST_APP_URL="http://127.0.0.1:$PORT"
export SUPABASE_URL="http://127.0.0.1:$V3_TEST_GATEWAY_PORT"
export SUPABASE_AUTH_ISSUER="$SUPABASE_URL/auth/v1"
export PUBLIC_ORIGIN="$V3_TEST_APP_URL"
export HOST=127.0.0.1
export LIVEKIT_URL="ws://127.0.0.1:$media_port"
export LIVEKIT_API_KEY='local-voicebridge-test'
export LIVEKIT_API_SECRET="$(openssl rand -hex 32)"
# Local LiveKit disables room auto-creation in its config below. Hosted token
# revocation is a separate capability and is not emulated by this fixture.
unset LIVEKIT_STRICT_ADMISSION
export V3_TEST_JWT_SECRET="$(openssl rand -hex 32)"
export V3_TEST_POSTGRES="$db"
export ROOM_DATABASE_PATH="$logs/room-database.sqlite"
export SUPABASE_ANON_KEY="$(node tests/v3-local-token.mjs anon)"
export SUPABASE_SERVICE_ROLE_KEY="$(node tests/v3-local-token.mjs service_role)"
export INTERNAL_VERIFICATION_SECRET="$(openssl rand -hex 32)"
export INTERNAL_VERIFICATION_ISSUER_TOKEN="$(openssl rand -hex 32)"
unset SUPABASE_PUBLISHABLE_KEY

wait_http() {
  local url="$1"
  for _ in $(seq 1 100); do
    if curl -fsS --max-time 1 "$url" >/dev/null 2>&1; then return; fi
    sleep 0.2
  done
  printf 'Timed out waiting for %s\n' "$url" >&2
  return 1
}

docker network create "$run_id" >/dev/null
pg_password='voicebridge-integration-fixture'
docker run --detach --rm --name "$db" --network "$run_id" \
  -e "POSTGRES_PASSWORD=$pg_password" postgres:17-bookworm >/dev/null
for _ in $(seq 1 80); do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep 0.25
done
docker exec -i "$db" psql -U postgres -v ON_ERROR_STOP=1 < tests/v3-local-postgres.sql >/dev/null
database_url="postgres://postgres:$pg_password@$db:5432/postgres"

docker run --detach --rm --name "$auth" --network "$run_id" \
  -p "127.0.0.1:$V3_TEST_AUTH_PORT:9999" \
  -e API_EXTERNAL_URL="$SUPABASE_AUTH_ISSUER" \
  -e GOTRUE_SITE_URL="$V3_TEST_APP_URL/v3" \
  -e GOTRUE_URI_ALLOW_LIST="$V3_TEST_APP_URL/v3" \
  -e GOTRUE_API_HOST=0.0.0.0 -e GOTRUE_API_PORT=9999 \
  -e GOTRUE_DB_DRIVER=postgres -e GOTRUE_DB_NAMESPACE=auth \
  -e GOTRUE_DB_DATABASE_URL="$database_url?search_path=auth" \
  -e GOTRUE_JWT_SECRET="$V3_TEST_JWT_SECRET" -e GOTRUE_JWT_ISSUER="$SUPABASE_AUTH_ISSUER" \
  -e GOTRUE_JWT_AUD=authenticated -e GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated \
  -e GOTRUE_JWT_ADMIN_ROLES=service_role \
  -e GOTRUE_EXTERNAL_EMAIL_ENABLED=true -e GOTRUE_MAILER_AUTOCONFIRM=true \
  supabase/gotrue:v2.186.0 >/dev/null
wait_http "http://127.0.0.1:$V3_TEST_AUTH_PORT/health" || { docker logs --tail 20 "$auth"; exit 1; }

for migration in identity/v3_identity_foundation.sql identity/v3_messages.sql supabase/migrations/*.sql; do
  docker exec -i "$db" psql -U postgres -v ON_ERROR_STOP=1 < "$migration" >/dev/null
done

docker run --detach --rm --name "$rest" --network "$run_id" \
  -p "127.0.0.1:$V3_TEST_REST_PORT:3000" \
  -e PGRST_DB_URI="$database_url" -e PGRST_DB_SCHEMAS=public \
  -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET="$V3_TEST_JWT_SECRET" \
  postgrest/postgrest:v13.0.7 >/dev/null

media_config="$(cat <<YAML
port: $media_port
bind_addresses: ['127.0.0.1']
rtc:
  tcp_port: $media_tcp
  udp_port: $media_udp
  node_ip: 127.0.0.1
  enable_loopback_candidate: true
room:
  auto_create: false
keys:
  $LIVEKIT_API_KEY: $LIVEKIT_API_SECRET
YAML
)"
docker run --detach --rm --name "$livekit" --network host \
  -e LIVEKIT_CONFIG="$media_config" livekit/livekit-server:v1.13.11 >/dev/null
wait_http "http://127.0.0.1:$media_port/" || { docker logs --tail 20 "$livekit"; exit 1; }

node tests/v3-local-gateway.mjs > "$logs/gateway.log" 2>&1 &
gateway_pid=$!
wait_http "$SUPABASE_URL/auth/v1/health"
node server.mjs > "$logs/app.log" 2>&1 &
app_pid=$!
wait_http "$V3_TEST_APP_URL/health"
printf 'Local PostgreSQL, GoTrue, PostgREST, LiveKit and VoiceBridge ready.\n'
"$@"
