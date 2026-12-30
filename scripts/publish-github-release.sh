#!/usr/bin/env bash
# Makes the draft GitHub Release of a Broam version public, without the files that the build staged on it for the other jobs of the release. The release chain does the same with whatever is still a draft after its hooks. Broam's hook does it earlier, because wyrd.foo takes a version only once its GitHub Release is public.
#
# Usage: publish-github-release.sh <tag> <staged files>. The folder holds the files as the build prepared them for the draft, as <publish target>/<file>. PLAN holds the release's plan, and GH_TOKEN a token with contents write. After a failure it can run again: it removes what is still there, and leaves a release that is public as it is.
set -euo pipefail

tag="${1:?the tag of the release is required}"
files="${2:?the folder of the staged files is required}"

staged="$(cd "$files" && sha256sum -- */* | jq --raw-input --null-input --compact-output '
  [inputs | capture("^(?<sha256>[0-9a-f]{64})  (?<target>[^/]+)/(?<name>.+)$")]
  | {targets: (group_by(.target) | map({key: .[0].target, value: {files: map({name, sha256})}}) | from_entries)}
')"
STAGED="$staged" bash "$(dirname -- "${BASH_SOURCE[0]}")/../.github/actions/intentional-release/staged/publish-notes.sh" "$tag"
