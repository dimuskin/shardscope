# syntax=docker/dockerfile:1
# No npm dependencies: the image is Node plus the app files.
FROM node:22-alpine

LABEL org.opencontainers.image.title="shardscope" \
      org.opencontainers.image.description="Read-only Elasticsearch and OpenSearch cluster dashboard that goes down to the shard" \
      org.opencontainers.image.source="https://github.com/dimuskin/shardscope" \
      org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /app
COPY package.json ./
COPY src/ ./src/
COPY public/ ./public/
# Demo fixtures: run with ES_MOCK_DIR=/app/mock to try it without a cluster.
COPY mock/ ./mock/

ENV NODE_ENV=production \
    PORT=8080
EXPOSE 8080

# Built-in non-root "node" user (uid 1000) from the official image.
USER node
CMD ["node", "src/server.js"]
