FROM python:3.12-slim-trixie AS models
ARG WHISPER_MODEL=tiny
COPY speech/setup_models.py /tmp/setup_models.py
RUN python /tmp/setup_models.py /models --whisper "$WHISPER_MODEL"

FROM python:3.12-slim-trixie
ARG WHISPER_MODEL=tiny
RUN apt-get update \
    && apt-get install -y --no-install-recommends espeak-ng libstdc++6 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY speech/requirements.txt ./
RUN pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY speech/engines.py speech/server.py ./
COPY --from=models --chown=10001:10001 /models /models
ENV SPEECH_HOST=0.0.0.0 SPEECH_MODEL_DIR=/models SPEECH_WHISPER_MODEL=$WHISPER_MODEL \
    PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 MALLOC_ARENA_MAX=2 MALLOC_TRIM_THRESHOLD_=65536
USER 10001
EXPOSE 8777
CMD ["python", "server.py"]
