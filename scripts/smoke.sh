#!/usr/bin/env bash
set -euo pipefail

IMAGE="${1:-}"
if [[ -z "$IMAGE" ]]; then
  echo "Usage: DATABASE_URL=... $0 <docker-image>" >&2
  exit 1
fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL environment variable is required." >&2
  exit 1
fi

CONTAINER_NAME="e2e-monitor-smoke-$$"
COOKIE_JAR="$(mktemp)"
FAILED=1

cleanup() {
  local exit_code=$?
  if [[ "$FAILED" -ne 0 || "$exit_code" -ne 0 ]]; then
    echo "--- Container logs (${CONTAINER_NAME}) ---" >&2
    docker logs "$CONTAINER_NAME" >&2 || true
    echo "--- End container logs ---" >&2
  fi
  docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  rm -f "$COOKIE_JAR"
}
trap cleanup EXIT

OS="$(uname -s)"
HOST_PORT="${SMOKE_PORT:-3000}"
DOCKER_NET_ARGS=()
if [[ "$OS" == "Linux" ]]; then
  DOCKER_NET_ARGS=(--network host)
  BASE_URL="http://127.0.0.1:3000"
else
  DOCKER_NET_ARGS=(-p "${HOST_PORT}:3000")
  BASE_URL="http://127.0.0.1:${HOST_PORT}"
fi

echo "Starting container ${CONTAINER_NAME} from ${IMAGE}..."
docker run -d \
  --name "$CONTAINER_NAME" \
  "${DOCKER_NET_ARGS[@]}" \
  -e "DATABASE_URL=${DATABASE_URL}" \
  -e "ADMIN_PASSWORD=smoke" \
  -e "PORT=3000" \
  -e "DATA_DIR=/data" \
  "$IMAGE" >/dev/null

# 1. Wait up to 60s for GET /health -> 200 with ok: true and non-empty e2eVersion
echo "Waiting for ${BASE_URL}/health..."
HEALTH_OK=0
for _ in $(seq 1 60); do
  if ! docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null | grep -qx true; then
    echo "ERROR: Container exited before becoming healthy." >&2
    exit 1
  fi
  BODY="$(curl -sS --max-time 2 -w '\n%{http_code}' "${BASE_URL}/health" 2>/dev/null || true)"
  HTTP_CODE="$(printf '%s' "$BODY" | tail -n1)"
  JSON_BODY="$(printf '%s' "$BODY" | sed '$d')"
  if [[ "$HTTP_CODE" == "200" ]]; then
    if node -e '
      const d = JSON.parse(process.argv[1]);
      if (d.ok !== true || typeof d.e2eVersion !== "string" || d.e2eVersion.length === 0) process.exit(1);
    ' "$JSON_BODY" 2>/dev/null; then
      echo "Health OK: ${JSON_BODY}"
      HEALTH_OK=1
      break
    fi
  fi
  sleep 1
done

if [[ "$HEALTH_OK" -ne 1 ]]; then
  echo "ERROR: Timed out waiting 60s for ${BASE_URL}/health." >&2
  exit 1
fi

# 2. Log in via POST /login and capture e2em_session cookie
echo "Logging in..."
LOGIN_RESP="$(curl -sS -c "$COOKIE_JAR" -w '\n%{http_code}' \
  -H 'Content-Type: application/json' \
  -d '{"password":"smoke"}' \
  "${BASE_URL}/login")"
LOGIN_CODE="$(printf '%s' "$LOGIN_RESP" | tail -n1)"
if [[ "$LOGIN_CODE" != "200" ]]; then
  echo "ERROR: POST /login returned HTTP ${LOGIN_CODE}: $(printf '%s' "$LOGIN_RESP" | sed '$d')" >&2
  exit 1
fi
if ! grep -q 'e2em_session' "$COOKIE_JAR"; then
  echo "ERROR: Login did not set e2em_session cookie." >&2
  exit 1
fi

# 3. Create a script-mode check targeting the container's own /login page
echo "Creating script-mode smoke check..."
CREATE_PAYLOAD="$(node -e '
  const script = [
    "import { test } from '\''@e2e-dev/web'\'';",
    "import { expect } from '\''e2e'\'';",
    "",
    "test('\''smoke login page'\'', async ({ app, screen }) => {",
    "  await app.open('\''/login'\'');",
    "  await expect(screen.getByRole('\''heading'\'', '\''Sign in'\'')).toBeVisible();",
    "});",
    "",
  ].join("\n");
  console.log(JSON.stringify({
    name: "Smoke login check",
    targetUrl: "http://127.0.0.1:3000",
    mode: "script",
    cron: "0 0 1 1 *",
    enabled: false,
    script,
  }));
')"

CREATE_RESP="$(curl -sS -b "$COOKIE_JAR" -w '\n%{http_code}' \
  -H 'Content-Type: application/json' \
  -d "$CREATE_PAYLOAD" \
  "${BASE_URL}/api/checks")"
CREATE_CODE="$(printf '%s' "$CREATE_RESP" | tail -n1)"
CREATE_BODY="$(printf '%s' "$CREATE_RESP" | sed '$d')"
if [[ "$CREATE_CODE" != "201" ]]; then
  echo "ERROR: POST /api/checks returned HTTP ${CREATE_CODE}: ${CREATE_BODY}" >&2
  exit 1
fi
CHECK_ID="$(node -e 'const d = JSON.parse(process.argv[1]); if (!d.id) process.exit(1); console.log(d.id);' "$CREATE_BODY")"
echo "Created check ${CHECK_ID}"

# 4. Trigger the check via POST /api/checks/:id/run -> 202
echo "Triggering check run..."
RUN_RESP="$(curl -sS -b "$COOKIE_JAR" -w '\n%{http_code}' \
  -X POST \
  -H 'Content-Type: application/json' \
  -d '{}' \
  "${BASE_URL}/api/checks/${CHECK_ID}/run")"
RUN_CODE="$(printf '%s' "$RUN_RESP" | tail -n1)"
RUN_BODY="$(printf '%s' "$RUN_RESP" | sed '$d')"
if [[ "$RUN_CODE" != "202" ]]; then
  echo "ERROR: POST /api/checks/${CHECK_ID}/run returned HTTP ${RUN_CODE}: ${RUN_BODY}" >&2
  exit 1
fi
RUN_ID="$(node -e 'const d = JSON.parse(process.argv[1]); if (!d.runId) process.exit(1); console.log(d.runId);' "$RUN_BODY")"
echo "Started run ${RUN_ID}, polling up to 120s..."

# 5. Poll GET /api/runs/:runId up to 120s until status === "passed"
LAST_STATUS="unknown"
for _ in $(seq 1 120); do
  POLL_RESP="$(curl -sS -b "$COOKIE_JAR" -w '\n%{http_code}' "${BASE_URL}/api/runs/${RUN_ID}")"
  POLL_CODE="$(printf '%s' "$POLL_RESP" | tail -n1)"
  POLL_BODY="$(printf '%s' "$POLL_RESP" | sed '$d')"
  if [[ "$POLL_CODE" != "200" ]]; then
    echo "ERROR: GET /api/runs/${RUN_ID} returned HTTP ${POLL_CODE}: ${POLL_BODY}" >&2
    exit 1
  fi

  LAST_STATUS="$(node -e 'console.log(JSON.parse(process.argv[1]).status ?? "")' "$POLL_BODY")"
  if [[ "$LAST_STATUS" == "passed" ]]; then
    FAILED=0
    echo "SMOKE OK"
    exit 0
  fi

  if [[ "$LAST_STATUS" == "failed" || "$LAST_STATUS" == "timeout" || "$LAST_STATUS" == "skipped" ]]; then
    ERR_MSG="$(node -e 'console.log(JSON.parse(process.argv[1]).errorMessage ?? "(none)")' "$POLL_BODY")"
    echo "ERROR: Smoke run ${RUN_ID} ended with status=${LAST_STATUS}: ${ERR_MSG}" >&2
    exit 1
  fi

  sleep 1
done

echo "ERROR: Timed out after 120s waiting for run ${RUN_ID} (last status=${LAST_STATUS})." >&2
exit 1
