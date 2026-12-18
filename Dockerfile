FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=5600 DATA_FILE=/data/sandbox.json
COPY package.json ./
COPY src ./src
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 5600
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:5600/health || exit 1
CMD ["node", "src/server.mjs"]
