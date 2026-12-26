# Node.js 24.12.0 on Debian Bookworm. Firebase transitive packages in the
# lockfile declare engines.node >= 24.12.0. Do not use the official Playwright
# image: this service stays on a standard Node base and installs Chromium itself.
FROM node:24.12.0-bookworm

ENV NODE_ENV=production
# Explicit browser cache so the non-root runtime user can find Chromium.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV HOME=/home/fitly

WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.33.0 --activate \
    && groupadd --gid 10001 fitly \
    && useradd --uid 10001 --gid fitly --create-home --home-dir /home/fitly --shell /usr/sbin/nologin fitly \
    && mkdir -p /ms-playwright

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

# Install Chromium 1.63.0 and Debian browser dependencies during image build.
# Chromium is not downloaded at request time.
RUN pnpm exec playwright install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*

COPY . .

# Runtime user owns the app, browser cache, and home directory.
# Keep chrome-sandbox root-owned if Playwright installed the setuid helper.
RUN chown -R fitly:fitly /app /ms-playwright /home/fitly \
    && find /ms-playwright -name chrome-sandbox -type f -exec chown root:root {} \; \
    && find /ms-playwright -name chrome-sandbox -type f -exec chmod 4755 {} \;

USER fitly

# Railway injects PORT at runtime. The app already reads process.env.PORT.
CMD ["node", "src/server.js"]
