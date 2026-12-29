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

suffix="${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}-$$"
c1="broam-smoke-1-${suffix}"
c2="broam-smoke-2-${suffix}"
vol="broam-smoke-vol-${suffix}"
tmp_dir="$(mktemp -d)"

cleanup() {
  docker rm -f "${c1}" "${c2}" >/dev/null 2>&1 || true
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
docker exec "${c1}" node /app/healthcheck.mjs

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

echo "PASS smoke-container ${IMAGE_REF} (${EXPECTED_VERSION})"
