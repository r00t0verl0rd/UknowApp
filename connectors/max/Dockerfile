# Same pinned media source for Core and MAX (linux/amd64, linux/arm64).
FROM mwader/static-ffmpeg:8.1.2@sha256:33f770f812cbfc3de96c547157fc9faf8bd95a36481753439ffa761045167585 AS media

FROM python:3.11-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTHONPATH=/app
WORKDIR /app
COPY connectors/max/requirements.txt /app/requirements.txt
RUN --mount=type=cache,target=/root/.cache/pip pip install --disable-pip-version-check -r /app/requirements.txt \
    && groupadd --system bot && useradd --system --gid bot --home-dir /app bot \
    && mkdir -p /app/state && chown bot:bot /app/state
# Independent layers let BuildKit fetch media in parallel with package installation.
COPY --link --from=media /ffmpeg /usr/local/bin/ffmpeg

COPY --chown=bot:bot connectors/__init__.py /app/connectors/__init__.py
COPY --chown=bot:bot connectors/common/*.py /app/connectors/common/
COPY --chown=bot:bot connectors/max/*.py /app/connectors/max/
COPY --chmod=0644 connectors/max/max-ca.pem /app/certs/max-ca.pem
USER bot
CMD ["python", "-m", "connectors.max"]
