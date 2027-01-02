#!/usr/bin/env bash
# Smoke-tests a built Broam container image: non-root UID, version, minimal config startup,
# /healthz + built-in healthcheck, store persistence across clean SIGTERM restart, and lock refusal.
set -euo pipefail

IMAGE_REF="${1:?image reference is required}"
EXPECTED_VERSION="${2:?expected version is required}"

uid="$(docker run --rm --entrypoint id "${IMAGE_REF}" -u)"
if [[ "${uid}" != "10001" ]]; then
  echo "Expected non-root UID 10001, got ${uid}." >&2
  exit 1
fi

actual_version="$(docker run --rm --network none "${IMAGE_REF}" --version)"
if [[ "${actual_version}" != "${EXPECTED_VERSION}" ]]; then
  echo "Expected version '${EXPECTED_VERSION}', got '${actual_version}'." >&2
  exit 1
fi

kynes_version="$(docker run --rm --network none --entrypoint kynes "${IMAGE_REF}" --version)"
if [[ "${kynes_version}" != kynes\ * ]]; then
  echo "Expected kynes binary in container image, got '${kynes_version}'." >&2
  exit 1
fi

suffix="${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}-$$"
c1="broam-smoke-1-${suffix}"
c2="broam-smoke-2-${suffix}"
c3="broam-smoke-3-${suffix}"
vol="broam-smoke-vol-${suffix}"
tmp_dir="$(mktemp -d)"

cleanup() {
  docker rm -f "${c1}" "${c2}" "${c3}" >/dev/null 2>&1 || true
  docker volume rm -f "${vol}" >/dev/null 2>&1 || true
  rm -rf "${tmp_dir}"
}
trap cleanup EXIT

cp docs/user/examples/config-minimal.yml "${tmp_dir}/config.yml"
printf 'xol_smoke_example_key\n' > "${tmp_dir}/xolotl-key"
chmod 644 "${tmp_dir}/config.yml" "${tmp_dir}/xolotl-key"
docker volume create "${vol}" >/dev/null

docker run -d --name "${c1}" \
  -p 127.0.0.1::8420 \
  -v "${tmp_dir}/config.yml:/etc/broam/config.yml:ro" \
  -v "${tmp_dir}/xolotl-key:/run/secrets/xolotl-key:ro" \
  -v "${vol}:/data" \
  "${IMAGE_REF}" >/dev/null

wait_healthy() {
  local port
  port="$(docker port "${c1}" 8420/tcp | head -n 1 | awk -F: '{print $NF}')"
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:${port}/healthz" 2>/dev/null | grep -qx "ok"; then
      return 0
    fi
    sleep 0.5
  done
  docker logs "${c1}" || true
  echo "Container did not answer ok on /healthz." >&2
  return 1
}

wait_healthy
docker exec "${c1}" node /app/scripts/healthcheck.mjs

set +e
second_out="$(docker run --rm --name "${c2}" \
  -v "${tmp_dir}/config.yml:/etc/broam/config.yml:ro" \
  -v "${tmp_dir}/xolotl-key:/run/secrets/xolotl-key:ro" \
  -v "${vol}:/data" \
  "${IMAGE_REF}" 2>&1)"
second_code=$?
set -e
if [[ "${second_code}" -eq 0 ]]; then
  echo "Expected second Broam on the same /data volume to be refused." >&2
  exit 1
fi
if [[ "${second_out}" != *"another Broam uses /data"* ]]; then
  echo "Unexpected refusal output from second Broam: ${second_out}" >&2
  exit 1
fi

before_inode="$(docker exec "${c1}" stat -c '%i' /data/broam.db)"
docker stop -t 10 "${c1}" >/dev/null
exit_code="$(docker inspect --format '{{.State.ExitCode}}' "${c1}")"
if [[ "${exit_code}" != "0" ]]; then
  echo "Expected clean SIGTERM exit code 0, got ${exit_code}." >&2
  exit 1
fi

docker start "${c1}" >/dev/null
wait_healthy
after_inode="$(docker exec "${c1}" stat -c '%i' /data/broam.db)"
if [[ "${before_inode}" != "${after_inode}" ]]; then
  echo "Expected /data/broam.db to persist across restart (${before_inode} != ${after_inode})." >&2
  exit 1
fi

# Verify config.yml wins over defaults for listen-address and state-dir, and healthcheck follows it.
cat > "${tmp_dir}/config-custom.yml" <<'EOF'
xolotl:
  url: https://xolotl.example.com
  key:
    file: /run/secrets/xolotl-key
kiroshi:
  url: https://kiroshi.example.com
listen-address: 127.0.0.1:9557
state-dir: /tmp/broam-custom-state
EOF
chmod 644 "${tmp_dir}/config-custom.yml"

docker run -d --name "${c3}" \
  -v "${tmp_dir}/config-custom.yml:/etc/broam/config.yml:ro" \
  -v "${tmp_dir}/xolotl-key:/run/secrets/xolotl-key:ro" \
  "${IMAGE_REF}" >/dev/null

custom_ok=0
for _ in $(seq 1 30); do
  if docker exec "${c3}" node /app/scripts/healthcheck.mjs 2>/dev/null; then
    custom_ok=1
    break
  fi
  sleep 0.5
done
if [[ "${custom_ok}" -ne 1 ]]; then
  docker logs "${c3}" || true
  echo "Custom config.yml healthcheck on 127.0.0.1:9557 failed." >&2
  exit 1
fi
docker exec "${c3}" test -f /tmp/broam-custom-state/broam.db
if docker exec "${c3}" test -e /data/broam.db; then
  echo "Expected /data/broam.db to be absent when state-dir is overridden in config.yml." >&2
  exit 1
fi
if docker exec "${c3}" node -e 'fetch("http://127.0.0.1:8420/healthz").then(() => process.exit(0), () => process.exit(1))' 2>/dev/null; then
  echo "Expected port 8420 not to listen when listen-address is 127.0.0.1:9557 in config.yml." >&2
  exit 1
fi

echo "PASS smoke-container ${IMAGE_REF} (${EXPECTED_VERSION})"
