#!/usr/bin/env bash
# Regenerates the social images and the published copies. Needs agent-svgtools and ImageMagick.
set -euo pipefail
cd "$(dirname "$0")"

# GitHub asks for 1280x640. wyrd.foo requires 1200x630, which is the same picture with less at the sides.
render() { agent-svgtools render broam-social.svg "$1" --width "$2" --height "$3" >/dev/null; }
render broam-social.png 1280 640
render ../docs/user/assets/social.png 1260 630
magick ../docs/user/assets/social.png -gravity center -crop 1200x630+0+0 +repage ../docs/user/assets/social.png
magick mogrify -strip -depth 8 broam-social.png ../docs/user/assets/social.png

./published-copies.sh write
