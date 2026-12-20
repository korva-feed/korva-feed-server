FROM node:22-alpine
WORKDIR /app
COPY server ./server
EXPOSE 10000
CMD ["node", "server/index.mjs"]
