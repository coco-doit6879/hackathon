FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY public ./public
COPY tracks ./tracks
COPY scripts ./scripts
COPY test ./test
# organiser data: our labeled copy of the stream + the Users / Films workbooks
COPY datasets/official ./datasets/official
COPY datasets/btc ./datasets/btc
VOLUME /app/data
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s CMD wget -qO- http://localhost:3000/api/health >/dev/null || exit 1
# Bảng 1 Social Intelligence dashboard + API (the Track 3 reply server is `node src/server.js`)
CMD ["node", "src/intel-server.js"]
