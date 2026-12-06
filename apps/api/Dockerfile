FROM mirror.gcr.io/library/node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
LABEL org.malm.control-protocol="1"
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=http
COPY --chown=node:node dist ./dist
COPY --chown=node:node migrations-next ./migrations-next
USER node
CMD ["node", "dist/main.js"]
