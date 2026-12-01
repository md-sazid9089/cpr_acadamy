FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static
COPY --from=build --chown=node:node /app/src ./src
COPY --from=build --chown=node:node /app/scripts ./scripts
COPY --from=build --chown=node:node /app/migrations ./migrations
RUN mkdir -p /app/public/uploads && chown -R node:node /app/public
USER node
ENV HOSTNAME=0.0.0.0 PORT=3001
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "fetch('http://127.0.0.1:3001/api/ready').then(async response=>process.exit(response.ok&&(await response.json()).worker==='ok'?0:1)).catch(()=>process.exit(1))"
# Web service. With WORKER_MODE=external, run a second service from this same image with:
#   node scripts/worker.js
CMD ["sh", "scripts/docker-start.sh"]
