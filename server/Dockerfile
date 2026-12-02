FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js ./
ENV DATA_DIR=/app/data PORT=8787
VOLUME /app/data
EXPOSE 8787
CMD ["node", "server.js"]
