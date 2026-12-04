# syntax=docker/dockerfile:1
# No npm dependencies: the image is Node plus the app files.
#
# Two images from this file:
#   docker build -t shardscope .                     the dashboard (default target)
#   docker build --target demo -t shardscope:demo .  the same on the bundled demo data,
#                                                    no cluster needed
FROM node:22-alpine AS app

LABEL org.opencontainers.image.title="shardscope" \
      org.opencontainers.image.description="Read-only Elasticsearch and OpenSearch cluster dashboard that goes down to the shard" \
      org.opencontainers.image.source="https://github.com/dimuskin/shardscope" \
      org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /app
COPY package.json ./
COPY src/ ./src/
COPY public/ ./public/

ENV NODE_ENV=production \
    PORT=8080
EXPOSE 8080

# Built-in non-root "node" user (uid 1000) from the official image.
USER node
CMD ["node", "src/server.js"]

# Demo: an anonymized snapshot of a 9-node hot/warm cluster. Counters move
# forward with time, so rates and charts look live.
FROM app AS demo
COPY mock/ ./mock/
ENV ES_MOCK_DIR=/app/mock

# The default target is the real dashboard.
FROM app
