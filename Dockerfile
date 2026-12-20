FROM node:22-alpine
WORKDIR /app
COPY server ./server
ENV PORT=7860
EXPOSE 7860
CMD ["node", "server/index.mjs"]
