# syntax=docker/dockerfile:1
FROM python:3.12-slim-trixie AS models
ARG WHISPER_MODEL=base
COPY --chmod=0444 speech/setup_models.py /tmp/setup_models.py
RUN --mount=type=secret,id=build_ca,mode=0444 \
    if [ -f /run/secrets/build_ca ]; then export SSL_CERT_FILE=/run/secrets/build_ca; fi; \
    python /tmp/setup_models.py /models --whisper "$WHISPER_MODEL"

FROM python:3.12-slim-trixie
ARG WHISPER_MODEL=base
RUN --mount=type=secret,id=build_ca,mode=0444 \
    set -eu; \
    sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources; \
    if [ -f /run/secrets/build_ca ]; then \
      export APT_CONFIG=/tmp/voicebridge-apt.conf; \
      printf 'Acquire::https::CaInfo "/run/secrets/build_ca";\n' > "$APT_CONFIG"; \
    fi; \
    apt-get -o APT::Update::Error-Mode=any update; \
    apt-get install -y --no-install-recommends espeak-ng libstdc++6; \
    rm -rf /var/lib/apt/lists/* /tmp/voicebridge-apt.conf
WORKDIR /app
COPY --chmod=0444 speech/requirements.txt ./
RUN --mount=type=secret,id=build_ca,mode=0444 \
    if [ -f /run/secrets/build_ca ]; then export PIP_CERT=/run/secrets/build_ca; fi; \
    pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY --chmod=0444 speech/engines.py speech/server.py ./
COPY --from=models --chown=10001:10001 /models /models
ENV SPEECH_HOST=0.0.0.0 SPEECH_MODEL_DIR=/models SPEECH_WHISPER_MODEL=$WHISPER_MODEL \
    PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 MALLOC_ARENA_MAX=2 MALLOC_TRIM_THRESHOLD_=65536
USER 10001
EXPOSE 8777
CMD ["python", "server.py"]
