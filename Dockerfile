# syntax=docker/dockerfile:1
FROM python:3.12-slim-bookworm
RUN --mount=type=secret,id=apt_ca,mode=0444 \
    set -eu; \
    sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources; \
    if [ -f /run/secrets/apt_ca ]; then \
      export APT_CONFIG=/tmp/voicebridge-apt.conf; \
      printf 'Acquire::https::CaInfo "/run/secrets/apt_ca";\n' > "$APT_CONFIG"; \
    fi; \
    apt-get -o APT::Update::Error-Mode=any update; \
    apt-get install -y --no-install-recommends apertium apertium-eng-spa; \
    rm -rf /var/lib/apt/lists/* /tmp/voicebridge-apt.conf
WORKDIR /app
COPY --chmod=0444 translator/server.py ./server.py
ENV TRANSLATOR_HOST=0.0.0.0 TRANSLATOR_PORT=8766 PYTHONUNBUFFERED=1
EXPOSE 8766
USER 65532:65532
CMD ["python3", "server.py"]
