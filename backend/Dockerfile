# syntax=docker/dockerfile:1
# AegisOps API — multi-stage, non-root, slim runtime.
# Build:  docker build -t aegisops-api backend/
# Run:    docker run --rm -p 8000:8000 aegisops-api

# ---- builder: install dependencies into an isolated venv -------------------
FROM python:3.15-slim AS builder
ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /build
COPY requirements.txt .
RUN python -m venv /opt/venv \
 && /opt/venv/bin/pip install --upgrade pip \
 && /opt/venv/bin/pip install -r requirements.txt

# ---- runtime: no build tools, no pip cache, non-root user ------------------
FROM python:3.15-slim AS runtime
ENV PATH="/opt/venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PORT=8000

# Dedicated unprivileged user (uid 10001 matches the Helm chart's runAsUser).
RUN groupadd --gid 10001 aegisops \
 && useradd --uid 10001 --gid aegisops --no-create-home --shell /usr/sbin/nologin aegisops

WORKDIR /app
COPY --from=builder /opt/venv /opt/venv
COPY --chown=aegisops:aegisops main.py ./

USER 10001
EXPOSE 8000

# Liveness only: the process answering /healthz. Readiness is the
# orchestrator's job (Kubernetes readinessProbe -> /readyz).
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD python -c "import urllib.request,os; urllib.request.urlopen(f'http://127.0.0.1:{os.getenv(\"PORT\",\"8000\")}/healthz', timeout=2)" || exit 1

CMD ["sh", "-c", "exec uvicorn main:app --host 0.0.0.0 --port ${PORT:-8000} --workers 2"]
