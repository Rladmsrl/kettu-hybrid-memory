FROM node:24-slim
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY package.json LICENSE ./
COPY server/src/optimization.mjs server/src/connections.mjs server/src/ai-schema.mjs server/src/models.mjs server/src/intelligence.mjs server/src/judgment.mjs server/src/config.mjs server/src/db.mjs server/src/embeddings.mjs server/src/http.mjs server/src/index.mjs server/src/rules.mjs server/src/organize.mjs server/src/search.mjs server/src/service.mjs server/src/similar.mjs ./server/src/
COPY server/web/usage.js server/web/controls.js server/web/intelligence.js server/web/index.html server/web/app.css server/web/app.js ./server/web/
COPY scripts/reindex.mjs scripts/snapshot.mjs ./scripts/
ENV NODE_ENV=production HOST=0.0.0.0 ALLOW_PROXY_HTTP=true PORT=8787 DB_PATH=/data/memory.db
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=20s --timeout=4s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "server/src/index.mjs"]
