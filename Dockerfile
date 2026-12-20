# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --prefer-offline --no-audit --no-fund
FROM deps AS build
COPY tsconfig*.json vite.config.mjs ./
COPY src ./src
COPY tests ./tests
COPY web ./web
RUN npm run check && npm test && npm run build
FROM ${NODE_IMAGE} AS production
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --prefer-offline --no-audit --no-fund
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ENV TZ=Asia/Shanghai NODE_ENV=production
COPY --from=production /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json LICENSE ./
USER 23766:23766
EXPOSE 8787
HEALTHCHECK --interval=20s --timeout=6s --start-period=12s --retries=3 CMD ["node","-e","require('https').get({hostname:'127.0.0.1',port:8787,path:'/health',ca:require('fs').readFileSync('secrets/tls.crt')},r=>process.exit(r.statusCode===204?0:1)).on('error',()=>process.exit(1))"]
CMD ["flock","-n","-F","data/server.lock","node","dist/index.js"]
