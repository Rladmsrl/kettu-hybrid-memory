FROM node:24-slim AS deps
WORKDIR /app
# Built-in semantic models baked into the image so basic mode works offline with zero config.
# Override with --build-arg LOCAL_MODELS="" to fetch on first start instead (into /data/models).
ARG LOCAL_MODELS="jina-v2-base-zh bge-small-zh-v1.5"
ARG LOCAL_MODEL_MIRROR=""
COPY package.json package-lock.json ./
# Native binaries are bundled in the package. Skip install scripts and keep only this platform.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && arch="$(node -p process.arch)" \
  && for d in node_modules/onnxruntime-node/bin/napi-v*/*/*; do \
       case "$d" in */linux/"$arch") ;; *) rm -rf "$d" ;; esac; \
     done \
  && npm cache clean --force
COPY server/src/local-semantic.mjs server/src/embeddings.mjs ./server/src/
COPY scripts/fetch-model.mjs ./scripts/
RUN mkdir -p models && for m in $LOCAL_MODELS; do \
      LOCAL_MODEL_MIRROR="$LOCAL_MODEL_MIRROR" node scripts/fetch-model.mjs "$m" || exit 1; \
    done

FROM node:24-slim
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY package.json LICENSE THIRD_PARTY_NOTICES.md ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/models ./models
COPY server/src/optimization.mjs server/src/connections.mjs server/src/ai-schema.mjs server/src/models.mjs server/src/intelligence.mjs server/src/judgment.mjs server/src/config.mjs server/src/db.mjs server/src/embeddings.mjs server/src/http.mjs server/src/index.mjs server/src/rules.mjs server/src/organize.mjs server/src/search.mjs server/src/service.mjs server/src/similar.mjs server/src/local-semantic.mjs ./server/src/
COPY server/web/usage.js server/web/controls.js server/web/intelligence.js server/web/index.html server/web/app.css server/web/app.js ./server/web/
COPY scripts/reindex.mjs scripts/snapshot.mjs scripts/fetch-model.mjs ./scripts/
ENV NODE_ENV=production HOST=0.0.0.0 ALLOW_PROXY_HTTP=true PORT=8787 DB_PATH=/data/memory.db ORT_DISABLE_TELEMETRY=1
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=20s --timeout=4s --start-period=5s \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "server/src/index.mjs"]
