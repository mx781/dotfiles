#!/usr/bin/env bash
# Launches the faster-whisper daemon with the pip-provided CUDA libs on the loader path.
DIR="$(cd "$(dirname "$0")" && pwd)"
SP="$("$DIR/.venv/bin/python" -c 'import site; print(site.getsitepackages()[0])')"
for d in "$SP"/nvidia/*/lib; do LD_LIBRARY_PATH="$d:${LD_LIBRARY_PATH}"; done
export LD_LIBRARY_PATH
exec "$DIR/.venv/bin/python" "$DIR/stt-server.py" "$@"
