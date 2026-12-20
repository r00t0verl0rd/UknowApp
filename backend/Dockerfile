# Same pinned media source for Core and MAX (linux/amd64, linux/arm64).
FROM mwader/static-ffmpeg:8.1.2@sha256:33f770f812cbfc3de96c547157fc9faf8bd95a36481753439ffa761045167585 AS media

FROM python:3.11-slim
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app/backend \
    FORWARDED_ALLOW_IPS=172.31.255.2

WORKDIR /app

# PDF previews only.
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils \
    && rm -rf /var/lib/apt/lists/*

COPY backend/requirements.txt /app/backend/requirements.txt
RUN --mount=type=cache,target=/root/.cache/pip pip install -r /app/backend/requirements.txt

RUN groupadd --system app \
    && useradd --system --gid app --home-dir /app app \
    && mkdir -p /app/data \
    && chown app:app /app /app/data

# Independent layers let BuildKit fetch media in parallel with package installation.
COPY --link --from=media /ffmpeg /usr/local/bin/ffmpeg
COPY --link --from=media /ffprobe /usr/local/bin/ffprobe

COPY --chown=app:app backend/app /app/backend/app

USER app

EXPOSE 8000

# Доверяем прокси-заголовкам только от Caddy.
# Один worker: единый реестр коннекторов, SSE и очередь доставки.
CMD ["python", "-m", "uvicorn", "app.main:app", "--app-dir", "/app/backend", "--host", "0.0.0.0", "--port", "8000", "--workers", "1", "--timeout-graceful-shutdown", "20", "--proxy-headers"]
