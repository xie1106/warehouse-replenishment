FROM node:24-bookworm-slim
ENV NODE_ENV=production REPLENISHMENT_HOST=0.0.0.0 REPLENISHMENT_PORT=4173 REPLENISHMENT_DATA_DIR=/data
WORKDIR /app
COPY package.json server.cjs ./
COPY lib ./lib
COPY public ./public
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 4173
CMD ["node", "server.cjs"]
