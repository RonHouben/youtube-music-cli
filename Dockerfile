FROM node:24-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates chromium \
 && arch="$(dpkg --print-architecture)" \
 && case "$arch" in \
      amd64) ttyd_arch=x86_64 ;; \
      arm64) ttyd_arch=aarch64 ;; \
      *) echo "unsupported arch: $arch" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/tsl0922/ttyd/releases/download/1.7.7/ttyd.${ttyd_arch}" -o /usr/local/bin/ttyd \
 && chmod +x /usr/local/bin/ttyd \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build \
 && printf '#!/bin/sh\nexec node /app/dist/cli.js "$@"\n' > /usr/local/bin/ytm \
 && chmod +x /usr/local/bin/ytm

RUN printf '%s\n' \
  'echo "ytm web-terminal demo - the real CLI, no signed-in Chrome here."' \
  'echo "Try: ytm --help  |  ytm doctor  |  ytm browser status"' \
  'echo "Playback and search need a signed-in YouTube Music Chrome profile, so they report unavailable."' \
  'echo' \
  > /etc/profile.d/ytm-demo.sh

ENV YTM_CHROME=/usr/bin/chromium
ENV YTM_CHROME_ARGS="--no-sandbox --disable-gpu"
EXPOSE 7681
CMD ["ttyd", "--port", "7681", "--writable", "--interface", "0.0.0.0", "bash", "-l"]
