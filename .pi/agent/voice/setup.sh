#!/usr/bin/env bash
# One-time setup for pi voice mode (extensions/voice.ts):
#   - Python venv with faster-whisper + pip-provided CUDA 12 libs (no CUDA toolkit needed)
#   - x11-keywatch: tiny X11 helper for exact Space-release detection
# Needs: uv, gcc, libx11-dev, pipewire (pw-record) or alsa-utils (arecord).
# The Whisper model downloads on first server start: large-v3-turbo (~1.6 GB), or a smaller
# one on GPUs under 6 GB / CPU (override with PI_VOICE_MODEL).
set -euo pipefail
DIR="$HOME/.pi/agent/voice"
SRC="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
mkdir -p "$DIR"
cd "$DIR"
[ -d .venv ] || uv venv -q --python 3.12 .venv
VIRTUAL_ENV=.venv uv pip install -q faster-whisper nvidia-cublas-cu12 "nvidia-cudnn-cu12==9.*"
gcc -O2 -o x11-keywatch "$SRC/x11-keywatch.c" -lX11
echo "voice mode ready — start pi and hold Space (or /voice start)"
