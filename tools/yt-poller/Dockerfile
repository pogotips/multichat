# node:24-alpine (v24.22.3), pinned 2026-11-28. Node 20 is past end of life.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
COPY package.json package-lock.json ./
COPY patches ./patches
RUN npm ci --omit=dev
COPY poller.mjs normalize.mjs recovery.mjs retry-queue.mjs capture.mjs yt-counts.mjs rediscovery.mjs watchdog.mjs redirect.mjs ./
# YouTube's /live page sends about 18 KB of response headers (2026-12-02). Node's 16 KB
# default fails discovery with HPE_HEADER_OVERFLOW and the poller reports none_live.
ENV NODE_OPTIONS=--max-http-header-size=65536
CMD ["node", "poller.mjs"]
