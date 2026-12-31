FROM python:3.13-slim

WORKDIR /app

# Runtime system dependencies for audio processing
# espeak-ng: included defensively (may be needed by Pocket TTS for phonemization)
# curl: needed for HEALTHCHECK command
RUN apt-get update && apt-get install -y \
    libsndfile1 \
    ffmpeg \
    espeak-ng \
    curl \
    && rm -rf /var/lib/apt/lists/*

# parakeet.cpp backend artifacts — downloaded at BUILD time (never the boot
# path), sha256-verified in-layer, and placed BEFORE the Python layers so a
# requirements/constraints bump cannot re-download the ~900 MB of pinned
# artifacts. They only serve STT_BACKEND=parakeet-cpp; default nemo unchanged.
# Binary: parakeet.cpp v0.6.1 release tarball (MIT — keep the extracted LICENSE).
RUN mkdir -p /opt/parakeet \
 && curl -L --fail --retry 3 -o /tmp/parakeet.tar.gz \
      https://github.com/mudler/parakeet.cpp/releases/download/v0.6.1/parakeet-v0.6.1-bin-linux-cpu-x64.tar.gz \
 && echo "cce60d122ab72e1068cd0d164e54a21655a0b83f1b9c21befc20124f5a972c10  /tmp/parakeet.tar.gz" | sha256sum -c - \
 && tar xzf /tmp/parakeet.tar.gz -C /opt/parakeet \
 && echo "273d9a4695edb9fa930235e219bd6b254624bbf84a8062bb8d98498a615c3a0d  /opt/parakeet/parakeet-v0.6.1-bin-linux-cpu-x64/parakeet-cli" | sha256sum -c - \
 && rm /opt/parakeet/parakeet-v0.6.1-bin-linux-cpu-x64/parakeet-server \
       /opt/parakeet/parakeet-v0.6.1-bin-linux-cpu-x64/README.md \
 && rm /tmp/parakeet.tar.gz \
 && ! ldd /opt/parakeet/parakeet-v0.6.1-bin-linux-cpu-x64/parakeet-cli | grep -q 'not found'

# Model: tdt-0.6b-v3 q8_0 GGUF (CC-BY-4.0, converted from nvidia/parakeet-tdt-0.6b-v3).
# The URL pins the repo commit whose copy hashes to the sha below, so the URL
# cannot drift apart from the hash the way resolve/main can.
RUN mkdir -p /app/models \
 && curl -L --fail --retry 3 -o /app/models/tdt-0.6b-v3-q8_0.gguf \
      https://huggingface.co/mudler/parakeet-cpp-gguf/resolve/07a08a3a405d20c5434b9a1442f6e6cf571f57ad/tdt-0.6b-v3-q8_0.gguf \
 && echo "4d69a4a6683f4f2d952bad794c1357ca6eb628027695b4699c5a9ad4cd07d757  /app/models/tdt-0.6b-v3-q8_0.gguf" | sha256sum -c -

# parakeet.cpp artifact paths (inert until STT_BACKEND=parakeet-cpp is set;
# validate_config still verifies the model sha256 at startup in cpp mode).
ENV PARAKEET_CPP_BIN=/opt/parakeet/parakeet-v0.6.1-bin-linux-cpu-x64/parakeet-cli \
    PARAKEET_CPP_MODEL=/app/models/tdt-0.6b-v3-q8_0.gguf

# Install CPU-only PyTorch first (saves ~2GB vs CUDA version)
# Pre-built wheels — no build-essential needed
# Cap below 2.16.0: PyTorch 2.16.0 removed torch.jit.script, which
# nemo_toolkit 2.x still imports at module top (nemo/collections/common/parts/utils.py).
# Revisit when upgrading to nemo_toolkit>=3.0.
RUN pip install --no-cache-dir \
    "torch>=2.5.0,<2.16.0" "torchaudio>=2.5.0,<2.16.0" \
    --index-url https://download.pytorch.org/whl/cpu

# Install remaining Python dependencies
# build-essential is installed and purged in the SAME layer so the compiler
# toolchain doesn't persist in any layer of the final image (~200-300MB savings).
# Multi-stage build would be cleaner but is deferred to Phase 2.
COPY requirements.txt constraints.txt ./
RUN apt-get update && apt-get install -y build-essential \
    && pip install --no-cache-dir -c constraints.txt -r requirements.txt \
    && apt-get purge -y build-essential && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/*

# Copy application code
COPY server.py parakeet_backend.py ./

# Ensure voices directory exists for volume mount
RUN mkdir -p /app/voices

# Default port (Railway will set PORT env var)
ENV PORT=8000
# Ensure print() output appears immediately in Railway logs (no buffering)
ENV PYTHONUNBUFFERED=1
EXPOSE ${PORT}

# Health check — the 120s start-period accommodates model loading on cold boot.
# This is especially important with Railway Serverless mode, where the container
# starts from scratch each time it wakes from sleep.
# Hardcoded port 8000 rather than ${PORT} — ENV PORT=8000 above is baked at build
# time, not overridden by Railway's runtime PORT, so the variable would always
# resolve to 8000 anyway. Uses [::1] (IPv6 loopback) since the server binds to ::.
HEALTHCHECK --interval=30s --timeout=30s --start-period=120s --retries=3 \
    CMD curl -f http://[::1]:8000/health || exit 1

# Model caches live on the Railway volume (when mounted) so downloaded models
# survive redeploys: a fresh deployment reuses the cached Parakeet/Pocket
# weights instead of re-downloading multi-GB files from HuggingFace at first
# wake — HF availability from datacenter IPs is not reliable enough to sit on
# the boot path (a platform-wide anonymous-download outage froze a dev boot
# indefinitely at "Loading Parakeet").
#
# Shell-form CMD so the env expands at CONTAINER START, before Python exists —
# huggingface_hub snapshots HF_HOME at import time, and pocket_tts (imported at
# server.py module top) pulls it in, so setting HF_HOME any later is too late.
# NEMO_CACHE_DIR is read at lifespan time (NeMo is imported lazily there).
# HF_HOME covers huggingface_hub downloads (Parakeet's .nemo via NeMo's HF
# routing, Pocket TTS weights); NEMO_CACHE_DIR covers NeMo's extraction cache
# (honored by nemo_toolkit 2.x; harmlessly ignored if a future version drops
# it — extraction would then redo per fresh container at local-disk speed).
# No volume mounted (local docker runs) → library-default caches, old behavior.
# `exec` keeps python as PID 1 for signal handling.
CMD if [ -n "$RAILWAY_VOLUME_MOUNT_PATH" ]; then \
      export HF_HOME="$RAILWAY_VOLUME_MOUNT_PATH/model-cache/huggingface" \
             NEMO_CACHE_DIR="$RAILWAY_VOLUME_MOUNT_PATH/model-cache/nemo"; \
    fi; \
    exec python server.py
