#!/usr/bin/env bash
# Regenerates the rasters of the logo and the published copies. Needs agent-svgtools and ImageMagick.
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

agent-svgtools render broam-logo-dark.svg "$tmp/logo.png" --width 440 --height 440 >/dev/null

# The dark logo on the night colour. GitHub asks for 1280x640, and wyrd.foo requires 1200x630.
card() { magick -size "$1" xc:'#0b0e1a' "$tmp/logo.png" -gravity center -composite -strip -depth 8 "$2"; }
card 1280x640 broam-social.png
card 1200x630 ../docs/user/assets/social.png

./published-copies.sh write
