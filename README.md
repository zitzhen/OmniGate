# OmniGate

轻量、自托管在 **Cloudflare Workers** 上的 OpenAI 兼容反向代理网关，同时支持：

- **通用 OpenAI 兼容上游转发**（OpenAI / DeepSeek / OpenRouter / 任意 `/v1` 端点）
- **WorkBuddy 私有协议反向代理**（国内版 `wb-cn` + 国际版 `wb-ai`），协议细节参考移植自 [dsh-hyperworkbuddy](https://github.com/ChaYeWuu/dsh-hyperworkbuddy)（MIT）
- **Durable Objects（SQLite）多账号池**：会话亲和（保住 prompt cache）、失败自动换号、指数退避冷却、瞬时风控原地重试、Token 自动续期、模型目录缓存
- **完整流式与非流式兼容**：`stream: true` SSE 透传；`stream: false` 自动将上游 SSE 聚合为标准 `chat.completion` JSON
- **D1 加密对话记录**：使用 `SECRET`（AES-256-GCM）加密存储对话，支持 30 天自动清理开关、自定义保留天数、以及管理员手动单条/全量删除
- **单管理员精简面板**：`ADMIN_KEY` 保护的管理 API + 无构建单页控制台（账号链接登录/Token 导入、API Key、通用上游、对话查看）

> [!WARNING]
> WorkBuddy 私有接口为非官方协议，存在上游规则漂移及账号风控封禁风险；Cloudflare Workers 出口为数据中心 IP，比本地家宽更易触发拦截。请仅使用自己的测试账号并遵守上游服务条款。

## 快速部署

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
1. 在 **WorkBuddy 账号** 页点击「链接登录」或手动导入 Token（也可在 **通用上游** 页添加任意 OpenAI 兼容上游）。
2. 在 **API 密钥** 页创建一把 `sk-og-...` 密钥（可选绑定默认上游，如 `wb-cn`、`wb-ai` 或自定义 alias）。

## 路由规则

| `model` 写法 | 路由去向 |
| --- | --- |
| `wb-cn/<model>` | WorkBuddy 国内版账号池 |
| `wb-ai/<model>` | WorkBuddy 国际版账号池 |
| `<alias>/<model>` | 对应 `alias` 的通用 OpenAI 上游（若 `alias` 不存在则按原模型名透传） |
| `<model>` | API Key 绑定的默认上游 → 全局默认通用上游 |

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
npm run db:migrate:local
npm run dev
npm run typecheck
npm test
```

## 许可证

[AGPL-3.0-or-later](LICENSE)。WorkBuddy 协议适配部分参考自 `dsh-hyperworkbuddy`（MIT）。
