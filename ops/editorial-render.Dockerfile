FROM node:24.15.0-bookworm-slim

# 构建时安装固定的渲染依赖，运行时由工作台禁用网络。
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium ffmpeg fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/renderer
RUN printf '{"private":true}\n' > package.json \
    && corepack pnpm@10.33.0 add --save-exact playwright-core@1.64.1 three@0.183.2
COPY editorial-render.mjs /opt/renderer/editorial-render.mjs
ENV HOME=/tmp
USER node
ENTRYPOINT ["timeout", "--kill-after=5s", "115s", "node", "/opt/renderer/editorial-render.mjs"]
