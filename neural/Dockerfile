# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim
WORKDIR /app
COPY --chmod=0444 package.json package-lock.json ./
RUN --mount=type=secret,id=node_ca,mode=0444 \
    if [ -f /run/secrets/node_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/node_ca; fi; \
    npm ci --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY --chmod=0444 server.mjs worker-compat.mjs ./
ENV NEURAL_HOST=0.0.0.0 NEURAL_PORT=8771
EXPOSE 8771
USER node
CMD ["node", "--import", "./worker-compat.mjs", "./server.mjs"]
