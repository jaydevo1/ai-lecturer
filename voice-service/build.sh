#!/usr/bin/env bash
# Runs once when Render builds the service: downloads the two small voice files (about 60 MB each) from GitHub.
set -e
mkdir -p models
BASE=https://github.com/rhasspy/piper/releases/download/v0.0.2
for v in en-us-ryan-medium en-us-lessac-medium; do
  if [ ! -f "models/$v.onnx" ]; then
    echo "Downloading voice $v ..."
    curl -fsSL "$BASE/voice-$v.tar.gz" -o "/tmp/$v.tar.gz"
    tar xzf "/tmp/$v.tar.gz" -C models
    rm -f "/tmp/$v.tar.gz"
  fi
done
ls -la models
