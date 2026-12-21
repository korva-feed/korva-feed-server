FROM node:22-alpine
WORKDIR /app

# pg is the server's only dependency, and only the Postgres store loads it. It is
# installed before the source is copied so the layer is cached across deploys.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server ./server
COPY scripts ./scripts

EXPOSE 10000
CMD ["node", "server/index.mjs"]
