# API Key 配额、限流与积分计费说明

本文档说明 OmniGate 中 API Key 的各项限制（并发、总 Token、每日 Token、积分/余额）的生效规则、统计口径与计费公式，帮助管理员避免常见误解和错误配置。

---

## 1. 四项限制一览

创建或编辑 API Key 时，可以独立配置以下限制（留空 / `null` 表示不限制，显示为 `∞`）：

| 字段 | 面板显示 | 统计/约束对象 | 触发超限时的响应 |
| --- | --- | --- | --- |
| 并发上限 (`max_concurrency`) | `当前 / 上限` | 同一密钥同时在途（in-flight）的请求数 | `HTTP 429` (`concurrency_limit_exceeded`) |
| 总 Token 上限 (`token_limit`) | `已用 / 上限` | 累计**原始总 Token**（输入 + 输出，不打折） | `HTTP 429` (`token_limit_exceeded`) |
| 每日 Token 上限 (`daily_token_limit`) | `今日 已用 / 上限` | 当日（**UTC 00:00 重置**）**原始总 Token** | `HTTP 429` (`daily_token_limit_exceeded`) |
| 积分 / 余额上限 (`credit_limit`) | `已用 / 上限` | 累计**折算后积分**（含缓存折扣与模型倍率） | `HTTP 402` (`credit_limit_exceeded`) |
| 基准单价 (`credit_per_million_tokens`) | `X/1M` | 每 100 万有效 Token 的基准积分单价（默认 `1`） | 仅参与积分计算 |

> [!IMPORTANT]
> 四项限制相互独立、**各自检查**。如果你只设置了「积分/余额上限」，而把「总 Token 上限」「每日 Token 上限」「并发上限」留空（`∞`），系统**只会**在 `已用积分 >= 积分上限` 时拦截请求，不会按原始 Token 数量拦截。

---

## 2. 最常见的误区：为什么“设了 1 积分（1/1M），却用了 50M+ Token”？

**核心原因：`Token 统计` 与 `积分扣费` 采用的是两套不同口径。**

### 2.1 Token 统计口径（`tokens_used` / `daily_tokens_used`）

每次请求结束后，直接累加**原始全量 Token**：

```text
total_tokens = prompt_tokens + completion_tokens
```

- **包含**缓存命中的输入 Token（`cached_tokens`）
- **包含** WorkBuddy 免费模型消耗的 Token
- **包含**低倍率模型消耗的 Token，不做任何折扣

### 2.2 积分计费口径（`credits_used`）

积分按以下公式计算（结果保留 6 位小数）：

```text
cached           = min(prompt_tokens, cached_tokens)
uncached         = prompt_tokens - cached
effective_tokens = uncached + cached * 0.1 + completion_tokens
credits          = (effective_tokens / 1_000_000) * credit_per_million_tokens * model_multiplier
```

其中两个关键折算因子会大幅拉低积分消耗：

1. **WorkBuddy 免费模型（`model_multiplier = 0`）**
   - WorkBuddy 上游（`wb-cn` / `wb-ai`）会读取模型目录中的 `credits` 字段。
   - 若上游目录标记该模型为免费（如 `0`、`0.0`、`x0`、`0 credits`），OmniGate 会将其倍率解析为 **`0`**，因此**积分扣 `0`**；但请求消耗的原始 Token **依然会完整计入 `tokens_used` 和 `daily_tokens_used`**。
   - 若未设置 Token 上限，用户调用免费模型可消耗数千万 Token 而积分几乎不变。
2. **WorkBuddy 模型倍率 × Prompt 缓存 1 折（`0.1x`）**
   - 缓存命中的输入 Token 统一按 **0.1 倍（1 折）** 折算进 `effective_tokens`。
   - Coding Agent（如 Claude Code、Codex、Cline 等）多轮对话的 Prompt 缓存命中率通常高达 **90%–99%**。
   - 若同时使用的是 WorkBuddy 低倍率模型（例如目录返回 `x0.05`、`x0.1`），折扣叠加后每 1M 原始 Token 仅消耗约 `0.005 ~ 0.02` 积分。

### 2.3 数值对比示例（假设 `credit_limit = 1`，单价 `1/1M`）

| 使用场景 | 模型倍率 | 缓存命中率 | 消耗 50M 原始 Token 对应积分 | 1 积分大约可跑多少原始 Token |
| --- | --- | --- | --- | --- |
| 通用上游 / 无缓存 | `1.0` | `0%` | `50.0000` | `1.0M` |
| 1x 模型 + 高缓存命中 | `1.0` | `95%` | `~7.2500` | `~6.9M` |
| 低倍率模型 + 高缓存命中 | `0.05` | `95%` | `~0.3625` | `~138M` |
| WorkBuddy 免费模型 | `0` | 任意 | **`0.0000`** | **无上限**（除非设了 Token 上限） |

> [!NOTE]
> **通用 OpenAI 兼容上游**目前没有独立的分模型倍率表，`model_multiplier` 恒为 **`1`**，但仍会应用 Prompt 缓存 `0.1x` 折扣。

---

## 3. 其他容易踩坑的机制细节

### 3.1 后置扣费与并发穿透
- 配额检查（`assertKeyQuota`）发生在**请求进入时**，而 Token 与积分扣减（`recordKeyUsage`）发生在**上游响应（或流式 SSE）结束后**异步写入。
- 如果**未设置并发上限（`max_concurrency = ∞`）**，用户在额度即将耗尽时同时并发发送大量长上下文请求，这些在途请求都会通过前置检查并在完成后统一记账，导致最终用量超出设定上限。
- 并发租约默认带有 10 分钟 TTL，客户端异常断连或进程崩溃后会自动回收，不会永久占用并发槽位。

### 3.2 每日 Token 上限按 UTC 重置
- `daily_token_limit` 使用 **UTC 自然日**（`YYYY-MM-DD`）判定重置，即**北京时间每天 08:00** 清零，而非本地 00:00。

### 3.3 修改单价与“充值”按钮的行为
- **修改单价（`credit_per_million_tokens`）**：只对**修改之后的请求**生效，不会重算历史已用积分。若单价被设为 `0`，积分消耗将恒为 `0`。
- **充值（`addCredits`）**：本质上是**调高 `credit_limit`**（在原上限基础上累加）。如果原密钥未设置积分上限（`∞`），点击充值 `10` 会将其积分上限设为 `10`（从“不限”变为“上限 10”）。
- **清零**：管理面板中的「清零」会**同时**把该密钥的总 Token、今日 Token 和已用积分归零。
- **吊销（Revoke）**：会立即拒绝后续新请求（`HTTP 401`），但已在流式传输中的请求会自然结束。

### 3.4 不计费 / 记为 0 的边界情况
- `/v1/models` 与 `/v1/messages/count_tokens` 仅校验 API Key 有效性与是否吊销，不检查配额也不扣费。
- 上游返回错误（4xx / 5xx）或网络失败的请求不会扣减 Token 和积分。
- **通用上游的 `stream_usage` 开关**：部分第三方 OpenAI 兼容上游在流式请求中默认不返回 `usage` 字段。请保持上游的 `stream_usage` 开启（默认开启，自动注入 `stream_options.include_usage: true`）；如果上游仍不返回 `usage`，OmniGate 无法统计该次请求的 Token 与积分（记为 `0`）。

---

## 4. 推荐配置方案

### 场景 A：分发试用 / 共享密钥，严格控制资源消耗（最推荐）
不要只填积分上限，建议**四项同时配置**：
- **并发上限**：`2` ~ `5`（防止并发穿透上限，也避免刷爆上游账号限流）
- **总 Token 上限** / **每日 Token 上限**：按你能承受的最大**原始 Token**（含缓存和免费模型）设置硬上限，例如每日 `5000000`（5M）
- **积分 / 余额上限**：按预算设置，例如 `1` ~ `10`
- **基准单价**：默认 `1`（按需调整）

### 场景 B：只限制付费模型成本，允许免费模型自由使用
- 设置 **积分 / 余额上限**（例如 `5`）
- 设置 **并发上限**（例如 `3`）
- 仍建议设置一个较宽松的 **每日 Token 上限**（例如 `50000000`），避免免费模型被脚本死循环刷爆上游风控。

### 场景 C：对接高缓存工具（Claude Code / Codex 等）
- 预估额度时请记住：**在 95% 缓存命中下，1 积分（1/1M）对应的原始 Token 远大于 1M**（1x 模型约 7M，低倍率模型可达数十上百 M）。
- 如果想按“原始 Token 吞吐”控制，请以 `token_limit` / `daily_token_limit` 为主。

---

## 5. 如何排查某个密钥的用量明细

如果发现某个 API Key 的 Token 与积分比例不符合预期，可以按以下方式快速核实：

1. **管理面板查看**：进入「**对话记录**」页，在顶部筛选框中选择对应的 **API 密钥**，检查实际调用的模型名称与每条记录的缓存命中率。
2. **数据库聚合查询**（适用于 Docker 本地 SQLite `./data/omnigate.db` 或 Cloudflare D1）：

```sql
SELECT
  model,
  upstream,
  COUNT(*) AS requests,
  SUM(prompt_tokens) AS prompt_tokens,
  SUM(completion_tokens) AS completion_tokens,
  SUM(prompt_tokens + completion_tokens) AS total_tokens,
  SUM(cached_tokens) AS cached_tokens,
  ROUND(100.0 * SUM(cached_tokens) / NULLIF(SUM(prompt_tokens), 0), 1) AS cache_hit_pct
FROM conversations
WHERE api_key_id = '<替换为该密钥的 ID>'
GROUP BY model, upstream
ORDER BY total_tokens DESC;
```

通过结果即可确认主要消耗来自哪些模型（是否为免费/低倍率模型）以及缓存命中率。
