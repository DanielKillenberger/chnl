#!/usr/bin/env bash
# Requires agent-browser (headless Chromium), ImageMagick, Adwaita Sans and Liberation Mono.
set -eu
cd "$(dirname "$0")"
export AGENT_BROWSER_SESSION="chnl-card-$$"
trap 'agent-browser close' EXIT
agent-browser --allow-file-access open "file://$PWD/card.html"
agent-browser set viewport 1200 630
out="$PWD/../src/ui/og.png"
agent-browser screenshot "$out"
magick "$out" +dither -colors 256 -strip PNG8:"$out"
