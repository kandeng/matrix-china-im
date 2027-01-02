#!/usr/bin/env bash
# Dependency check (design.md I.4): FFmpeg is required by BOTH the TS and Rust
# media-transcode paths. Fail loudly if missing.
set -uo pipefail
missing=0
for bin in ffmpeg ffprobe; do
  if command -v "$bin" >/dev/null 2>&1; then
    echo "[check-deps] $bin: $(command -v "$bin") ($("$bin" -version 2>/dev/null | head -1))"
  else
    echo "[check-deps] MISSING: $bin (install: sudo apt-get install -y ffmpeg)"
    missing=1
  fi
done
exit "$missing"
