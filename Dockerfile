# syntax=docker/dockerfile:1

###############################################################################
# 阶段 1：构建 adapter/runtime/shared 的 TypeScript 产物
###############################################################################
ARG NODE_IMAGE=node:26-bookworm
ARG NODE_RUNTIME_IMAGE=node:26-bookworm-slim

FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build

ARG PNPM_VERSION=12.21.0
ARG NPM_REGISTRY=https://registry.npmmirror.com

WORKDIR /src/deepseek-harness-adapter

# 在复制源码之前装好 pnpm，后续改插件源码时不必重跑这步（构建期网络慢）。
RUN npm config set registry "${NPM_REGISTRY}" \
 && npm install -g pnpm@${PNPM_VERSION} --allow-scripts=pnpm \
 && pnpm config set registry "${NPM_REGISTRY}"

# 先只放依赖清单，命中构建缓存
COPY deepseek-harness-adapter/package.json \
     deepseek-harness-adapter/pnpm-workspace.yaml \
     deepseek-harness-adapter/pnpm-lock.yaml \
     deepseek-harness-adapter/tsconfig.base.json \
     deepseek-harness-adapter/tsconfig.check.json ./

COPY deepseek-harness-adapter/shared   shared
COPY deepseek-harness-adapter/adapter  adapter
COPY deepseek-harness-adapter/runtime  runtime
COPY deepseek-harness-adapter/plugins  plugins
COPY deepseek-harness-adapter/profile  profile

RUN pnpm install --frozen-lockfile \
 && pnpm -r run build

# Normalize the container entrypoint on the build host (native arch) so a
# Windows CRLF checkout cannot produce a `sh\r` shebang in the arm64 image.
COPY entrypoint.sh /src/entrypoint.sh
RUN sed -i 's/\r$//' /src/entrypoint.sh && chmod +x /src/entrypoint.sh

###############################################################################
# 阶段 2：运行时（内置 DSH CLI + pnpm + 运行时依赖）
###############################################################################
FROM ${NODE_RUNTIME_IMAGE} AS runtime

ARG PNPM_VERSION=12.21.0
ARG DSH_VERSION=0.2.2-rc.3
ARG NPM_REGISTRY=https://registry.npmmirror.com

# This image targets AgentArts runtimes reached through an authenticated gateway.
ENV NODE_ENV=production \
    AGENT_SERVER_HOST=0.0.0.0 \
    AGENT_SERVER_PORT=18092 \
    AGENTARTS_PROTOCOL_AUTH_MODE=trusted_gateway

WORKDIR /app/deepseek-harness-adapter

# apt 走中科大源（避免 deb.debian.org 卡顿）
RUN sed -i 's/deb\.debian\.org/mirrors.ustc.edu.cn/g; s/security\.debian\.org/mirrors.ustc.edu.cn/g' /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*

# pnpm（供安装运行时依赖 + 启动时生成 acp profile）
RUN npm config set registry "${NPM_REGISTRY}" \
 && npm install -g pnpm@${PNPM_VERSION} --allow-scripts=pnpm \
 && pnpm config set registry "${NPM_REGISTRY}"

# DSH CLI。Node 24/26 镜像自带的 npm 默认不执行依赖的 install scripts；这 4 个
# 包里包含 node-pty 的 spawn-helper 权限、koffi 的原生绑定和 protobufjs
# 的生成步骤，跳过会让内置工具在运行时缺能力。
# DSH 0.2.2-rc.3 的插件精确依赖 zod 4.6.6。把它装在 CLI 的共同依赖根，
# 避免 npm 先为 SDK 选择其他版本，再为每个插件各装一份。其他版本由 npm 解析。
COPY deepseek-harness-adapter/profile/dsh-cli.package.json /opt/dsh-cli/package.json
RUN cd /opt/dsh-cli \
 && if [ "$DSH_VERSION" = "0.2.2-rc.3" ]; then set -- zod@4.6.6; else set --; fi \
 && npm install --save-exact --prefer-dedupe "@deepseek-ai/dsh@${DSH_VERSION}" "$@" \
 && ln -s /opt/dsh-cli/node_modules/.bin/dsh /usr/local/bin/dsh

# 复制构建产物（保留相对层级，patch.ts 依赖 ../../profile、../../plugins）
COPY --from=build /src/deepseek-harness-adapter/package.json ./
COPY --from=build /src/deepseek-harness-adapter/pnpm-workspace.yaml ./
COPY --from=build /src/deepseek-harness-adapter/pnpm-lock.yaml ./
COPY --from=build /src/deepseek-harness-adapter/shared   shared
COPY --from=build /src/deepseek-harness-adapter/adapter  adapter
COPY --from=build /src/deepseek-harness-adapter/runtime  runtime
COPY --from=build /src/deepseek-harness-adapter/plugins  plugins
COPY --from=build /src/deepseek-harness-adapter/profile  profile

# 关键修复：安装运行时依赖（yaml、@huaweicloud/agentarts-sdk 等 + workspace 链接）
RUN pnpm install --frozen-lockfile --prod

# 把 ACP profile 及其 node_modules 一起烤进镜像。运行时首次启动只做
# materializeProfile 的快速配置渲染；依赖指纹一致时不访问公网 registry。
# 这是为了缩短 AgentArts 沙箱冷启动，避免每个新沙箱重新下载 DSH 插件依赖。
RUN mkdir -p /opt/dsh-home /opt/agentrun /workspace \
 && DSH_HOME=/opt/dsh-home DSH_AGENT_CWD=/workspace \
    node --input-type=module -e "\
      import { loadAdapterConfig } from './adapter/dist/config.js'; \
      import { materializeProfile } from './adapter/dist/patch.js'; \
      const config = loadAdapterConfig(); \
      materializeProfile(config); \
    "

COPY --from=build --chmod=0755 /src/entrypoint.sh /usr/local/bin/entrypoint.sh

VOLUME ["/opt/dsh-home", "/opt/agentrun", "/workspace"]

EXPOSE 18092
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
