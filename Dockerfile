# 24/7 runner image:  docker build -t kalshi-bot .   then see docker-compose.yml
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY js ./js
COPY cli ./cli
RUN mkdir -p /data && chown node:node /data
USER node
ENV KQE_STATE_FILE=/data/kqe-state.json KQE_STATUS_PORT=8787
EXPOSE 8787
HEALTHCHECK --interval=60s --timeout=5s --start-period=60s CMD wget -qO- http://127.0.0.1:8787/healthz || exit 1
CMD ["node", "cli/run.mjs"]
