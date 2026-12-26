# Aegis live services — one image per service via build arg.
# Build context is the repo root:
#   docker build -f services/Dockerfile --build-arg SERVICE=gateway -t aegisops/gateway:1.0.0 .
# Zero npm dependencies (Node built-ins only): no install step, tiny
# attack surface, reproducible builds.
FROM node:26-alpine AS runtime
ARG SERVICE
ENV NODE_ENV=production \
    SERVICE=${SERVICE}
WORKDIR /app
COPY services/shared ./services/shared
COPY services/${SERVICE} ./services/${SERVICE}
# Controller also needs its policy module (inside services/controller).
# Gateway serves the live dashboard.
COPY live.html ./live.html
RUN addgroup -S -g 10001 aegis && adduser -S -u 10001 -G aegis aegis && chown -R aegis:aegis /app
USER 10001
# Ports: gateway 8080, orders 8081, payments 8082, inventory 8083, controller 8084
EXPOSE 8080 8081 8082 8083 8084
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "-c", "exec node services/${SERVICE}/server.js"]
