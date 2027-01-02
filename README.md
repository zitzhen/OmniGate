# OmniGate

轻量、支持 **Cloudflare Workers** 与 **Docker 自部署** 的 OpenAI / Anthropic 兼容反向代理网关，同时支持：

- **通用 OpenAI 兼容上游转发**（OpenAI / DeepSeek / OpenRouter / 任意 `/v1` 端点）
- **WorkBuddy 私有协议反向代理**（国内版 `wb-cn` + 国际版 `wb-ai`），协议细节参考移植自 [dsh-hyperworkbuddy](https://github.com/ChaYeWuu/dsh-hyperworkbuddy)（MIT）
- **Trae CN 私有协议反向代理**（`trae-cn`），协议细节与 `tc` 凭据解密参考移植自 [dsh-trae-api](https://github.com/Wang-JQ77/dsh-trae-api)（MIT），支持融合模型目录、思考等级映射、提示词工具调用与 OAuth `ExchangeToken` 自动续期
- **多账号池（Cloudflare Durable Objects SQLite / Docker 本地 SQLite）**：会话亲和（保住 prompt cache）、失败自动换号、指数退避冷却、瞬时风控原地重试、Token 自动续期、模型目录缓存
- **完整流式与非流式兼容**：`stream: true` SSE 透传；`stream: false` 自动将上游 SSE 聚合为标准 `chat.completion` JSON
- **加密对话记录（D1 / SQLite）**：使用 `SECRET`（AES-256-GCM）加密存储对话，支持 30 天自动清理开关、自定义保留天数、Aperture 图形化阅读与导出、以及管理员手动单条/全量删除
- **单管理员精简面板**：`ADMIN_KEY` 保护的管理 API + 无构建单页控制台（账号链接登录/Token 导入、[API Key 配额/并发/积分控制](docs/quota-and-billing.md)、通用上游、对话查看）

> [!WARNING]
> WorkBuddy 与 Trae CN 私有接口均为非官方协议，存在上游规则漂移及账号风控封禁风险；Cloudflare Workers 出口为数据中心 IP，比本地家宽更易触发拦截。如对出口 IP 敏感，推荐采用下方 **Docker 自部署** 并结合本地网络或代理使用。请仅使用自己的测试账号并遵守上游服务条款。

## 快速部署（方式一：Docker 自部署）

基于 **Node.js 24 LTS**（内置 `node:sqlite` 与原生 `HTTP_PROXY`/`HTTPS_PROXY` 支持），适合单容器自托管。

### 1. 配置环境变量与数据目录

```bash
cp .env.example .env
mkdir -p data
```

编辑 `.env`，设置 `ADMIN_KEY` 与 `SECRET`（建议用 `openssl rand -hex 32` 生成）。如需经代理访问上游，取消注释并配置 `HTTP_PROXY` / `HTTPS_PROXY`。若宿主机当前用户 UID 不是 `1000`，可执行 `chown -R 1000:1000 data` 以匹配容器内 `node` 用户权限。

### 2. 构建并启动

```bash
docker compose up -d --build
```

也可以直接拉取发版工作流构建好的多架构镜像（`linux/amd64` / `linux/arm64`），或在 GitHub Releases 页面下载离线镜像包（`.tar.gz`）：

```bash
# GitHub Container Registry
docker pull ghcr.io/zitzhen/omnigate:latest

# Docker Hub（替换为你的 Docker Hub 仓库）
docker pull <dockerhub-username>/omnigate:latest

# 或使用 GitHub Release 中的离线镜像包
docker load -i omnigate-v1.4.0-linux-amd64.tar.gz
```

启动后会自动在 `./data` 目录初始化并迁移 WAL 模式 SQLite 数据库：
- `./data/omnigate.db`：API Key、通用上游、加密对话记录与设置
- `./data/pool-cn.db`：WorkBuddy 国内版账号池与会话亲和
- `./data/pool-global.db`：WorkBuddy 国际版账号池与会话亲和
- `./data/trae-pool-cn.db`：Trae 国内版账号池与会话亲和（导入账号后创建）

访问 `http://localhost:8787` 输入 `ADMIN_KEY` 登录管理面板；备份数据只需备份 `./data` 目录和 `.env` 中的 `SECRET`。

> [!NOTE]
> Docker 自部署版本基于本地 SQLite 与内存并发租约，适用于单容器单实例部署。

### 自动发版（GitHub Actions）

推送 `v*` 标签（如 `git tag v1.4.0 && git push origin v1.4.0`）或在 Actions 页面手动触发 `Release` 工作流，会自动完成校验、构建多架构镜像并推送至 **GHCR** 与 **Docker Hub**，同时生成包含离线镜像包（`amd64`/`arm64` `.tar.gz`）和 `SHA256SUMS.txt` 的 **GitHub 草稿发行版（Draft Release）**。

在仓库 `Settings → Secrets and variables → Actions` 中配置：
- `DOCKERHUB_USERNAME`（Secret，必填）：Docker Hub 用户名
- `DOCKERHUB_TOKEN`（Secret，必填）：Docker Hub Access Token
- `DOCKERHUB_REPO`（Variable，可选）：自定义 Docker Hub 仓库名（默认 `<DOCKERHUB_USERNAME>/omnigate`）
- GHCR 使用内置 `GITHUB_TOKEN` 自动鉴权，无需额外配置。

## 快速部署（方式二：Cloudflare Workers）

### 1. 安装依赖

```bash
npm install
```

### 2. 创建 D1 数据库并配置 `wrangler.jsonc`

```bash
npx wrangler d1 create omnigate-db
```

将输出的 `database_id` 填入 `wrangler.jsonc` 的 `d1_databases[0].database_id`，然后执行远程迁移：

```bash
npm run db:migrate:remote
```

### 3. 设置必需的 Secrets

```bash
npx wrangler secret put ADMIN_KEY   # 管理员面板与管理 API 密钥
npx wrangler secret put SECRET      # 用于 AES-256-GCM 加密上游密钥、WorkBuddy Token 与对话记录
```

### 4. 部署

```bash
npm run deploy
```

打开部署后的域名，输入 `ADMIN_KEY` 登录管理面板：
1. 在 **WorkBuddy 账号** 页点击「链接登录」或手动导入 Token，或在 **Trae 账号** 页粘贴本机 Trae CN `globalStorage/storage.json` 中 `iCubeAuthInfo://icube.cloudide` 的原始值（支持 `tc` 加密密文、解密后 JSON 或纯 JWT 自动识别），也可在 **通用上游** 页添加任意 OpenAI 兼容上游。
2. 在 **API 密钥** 页创建一把 `sk-og-...` 密钥（可选绑定默认上游，如 `wb-cn`、`wb-ai`、`trae-cn` 或自定义 alias）。

> [!TIP]
> 配置 API Key 限额前，建议阅读 [API Key 配额、限流与积分计费说明](docs/quota-and-billing.md)，了解原始 Token 统计与积分折算（免费模型 0 倍率、Prompt 缓存 0.1 折、后置扣费与并发上限等）的差异，避免误配置。

## 路由规则

| `model` 写法 | 路由去向 |
| --- | --- |
| `wb-cn/<model>` | WorkBuddy 国内版账号池 |
| `wb-ai/<model>` | WorkBuddy 国际版账号池 |
| `trae-cn/<model>` | Trae 国内版账号池（`llm_utils_chat` 融合协议） |
| `<alias>/<model>` | 对应 `alias` 的通用 OpenAI 上游（若 `alias` 不存在则按原模型名透传） |
| `<model>` | API Key 绑定的默认上游 → 全局默认通用上游（绑定 `trae-cn` 且未命中目录名时回退到默认模型） |

```bash
# OpenAI 兼容接口
curl https://your-worker.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer sk-og-..." \
  -H "Content-Type: application/json" \
  -d '{"model":"wb-cn/deepseek-v4.1-flash","messages":[{"role":"user","content":"Hello"}]}'

# Anthropic 兼容接口（支持 Claude Code / @anthropic-ai/sdk）
curl https://your-worker.workers.dev/v1/messages \
  -H "x-api-key: sk-og-..." \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{"model":"wb-cn/deepseek-v4.1-flash","max_tokens":1024,"messages":[{"role":"user","content":"Hello"}]}'
```

## 本地开发与测试

```bash
# Cloudflare Workers 本地开发与测试
npm run db:migrate:local
npm run dev
npm test

# Node.js 24 本地构建、运行与测试
npm run build:node
SECRET=dev-secret ADMIN_KEY=dev-admin npm run start:node
npm run test:node

# 全量类型检查与双目标测试
npm run typecheck
npm run test:all
```

## 许可证

[AGPL-3.0-or-later](LICENSE)。WorkBuddy 协议适配部分参考自 `dsh-hyperworkbuddy`（MIT），Trae CN 协议与 `tc` 解密部分参考自 `dsh-trae-api`（MIT）。
