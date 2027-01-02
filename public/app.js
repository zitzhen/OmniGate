(() => {
  const STORAGE_KEY = "omnigate_admin_key";
  let adminKey = sessionStorage.getItem(STORAGE_KEY) || "";
  let compactUnitsEnabled = true;
  let convOffset = 0;
  const CONV_LIMIT = 25;
  const pollTimers = { cn: null, global: null };

  const $ = (id) => document.getElementById(id);

  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    setTimeout(() => el.classList.add("hidden"), 3000);
  }

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  async function api(path, options = {}) {
    const res = await fetch(`/admin/api${path}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminKey}`,
        ...(options.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      logout();
      throw new Error("ADMIN_KEY 无效或已失效");
    }
    if (!res.ok) {
      throw new Error(data?.error?.message || data?.message || `HTTP ${res.status}`);
    }
    return data;
  }

  function logout() {
    adminKey = "";
    sessionStorage.removeItem(STORAGE_KEY);
    $("app-view").classList.add("hidden");
    $("login-view").classList.remove("hidden");
  }

  async function enterApp() {
    $("login-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");
    const origin = location.origin;
    $("quickstart-snippet").textContent =
`curl ${origin}/v1/chat/completions \\
  -H "Authorization: Bearer sk-og-..." \\
  -H "Content-Type: application/json" \\
  -d '{"model":"wb-cn/deepseek-v4.1-flash","messages":[{"role":"user","content":"Hello"}]}'`;
    await loadOverview();
  }

  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("login-error").textContent = "";
    adminKey = $("admin-key-input").value.trim();
    try {
      await api("/ping");
      sessionStorage.setItem(STORAGE_KEY, adminKey);
      $("admin-key-input").value = "";
      await enterApp();
    } catch (err) {
      adminKey = "";
      $("login-error").textContent = err.message;
    }
  });

  $("logout-btn").addEventListener("click", logout);

  // Tab navigation
  function switchTab(tab, { reload = true } = {}) {
    document.querySelectorAll("#nav-tabs .tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("hidden", p.id !== `tab-${tab}`));
    if (!reload) return;
    if (tab === "overview") loadOverview();
    if (tab === "workbuddy") loadWorkBuddy();
    if (tab === "trae") loadTrae();
    if (tab === "keys") loadKeys();
    if (tab === "upstreams") loadUpstreams();
    if (tab === "conversations") loadConversations();
  }

  $("nav-tabs").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-tab]");
    if (!btn) return;
    switchTab(btn.dataset.tab);
  });

  // -------------------------------------------------------------------------
  // Overview & Settings
  // -------------------------------------------------------------------------
  function fmtPct(rate) {
    if (typeof rate !== "number" || !Number.isFinite(rate)) return "-";
    return `${(rate * 100).toFixed(1)}%`;
  }

  function fmtNum(n) {
    const num = Number(n ?? 0);
    if (!Number.isFinite(num)) return "0";
    if (!compactUnitsEnabled) return Math.round(num).toLocaleString("en-US");
    const abs = Math.abs(num);
    const fmt = (val, suffix) => `${val.toFixed(2).replace(/\.?0+$/u, "")}${suffix}`;
    if (abs >= 1e9) return fmt(num / 1e9, "B");
    if (abs >= 1e6) return fmt(num / 1e6, "M");
    if (abs >= 1e3) return fmt(num / 1e3, "K");
    return String(Math.round(num));
  }

  async function loadOverview() {
    try {
      const data = await api("/stats");
      const s = data.stats;
      const c = data.counts;
      compactUnitsEnabled = data.settings.compactTokenUnits !== false;
      const totalCard = `<div class="stat-card stat-card-wide">
        <div class="stat-label">累计 Token 消耗</div>
        <div class="stat-val" title="${esc(Math.round(s.total.total_tokens).toLocaleString("en-US"))}">${esc(fmtNum(s.total.total_tokens))}</div>
        <div class="stat-sub">命中率 ${esc(fmtPct(s.total.cache_hit_rate))} / 非命中率 ${esc(fmtPct(s.total.cache_miss_rate))}</div>
        <div class="stat-sub">未命中 Token：${esc(fmtNum(s.total.uncached_tokens))}（入 ${esc(fmtNum(s.total.prompt_tokens))} / 出 ${esc(fmtNum(s.total.completion_tokens))}）</div>
      </div>`;

      const errorJumpLink = `<button type="button" class="link-btn" data-jump-errors="1">查看错误记录 →</button>`;
      const otherCards = [
        ["今日请求 / 错误", `${s.today.requests} / ${s.today.errors}`, s.today.errors > 0 ? errorJumpLink : ""],
        ["今日 Token 消耗", `${fmtNum(s.today.total_tokens)}`, esc(`命中 ${fmtPct(s.today.cache_hit_rate)} / 未命中 ${fmtNum(s.today.uncached_tokens)}`)],
        ["累计请求 / 错误", `${s.total.requests} / ${s.total.errors}`, s.total.errors > 0 ? errorJumpLink : ""],
        ["WorkBuddy 国内可用", `${c.cnActive} / ${c.cnAccounts}`, ""],
        ["WorkBuddy 国际可用", `${c.aiActive} / ${c.aiAccounts}`, ""],
        ["Trae 国内可用", `${c.traeActive ?? 0} / ${c.traeAccounts ?? 0}`, ""],
        ["活跃密钥 / 通用上游", `${c.apiKeys} / ${c.upstreams}`, ""],
      ]
        .map(([k, v, subHtml]) => `<div class="stat-card"><div class="stat-label">${esc(k)}</div><div class="stat-val">${esc(v)}</div>${subHtml ? `<div class="stat-sub">${subHtml}</div>` : ""}</div>`)
        .join("");

      $("stats-cards").innerHTML = totalCard + otherCards;

      $("set-log-conv").checked = !!data.settings.logConversations;
      $("set-ret-enabled").checked = !!data.settings.logRetentionEnabled;
      $("set-ret-days").value = data.settings.logRetentionDays;
      $("set-compact-units").checked = compactUnitsEnabled;
    } catch (err) {
      toast(err.message);
    }
  }

  $("stats-cards").addEventListener("click", (e) => {
    const jump = e.target.closest("[data-jump-errors]");
    if (!jump) return;
    $("conv-filter-status").value = "error";
    $("conv-filter-key").value = "";
    $("conv-filter-model").value = "";
    $("conv-filter-upstream").value = "";
    $("conv-filter-error").value = "";
    syncQuickStatusButtons("error");
    convOffset = 0;
    switchTab("conversations");
  });

  $("settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/settings", {
        method: "PATCH",
        body: JSON.stringify({
          logConversations: $("set-log-conv").checked,
          logRetentionEnabled: $("set-ret-enabled").checked,
          logRetentionDays: Number($("set-ret-days").value || 30),
          compactTokenUnits: $("set-compact-units").checked,
        }),
      });
      toast("设置已保存");
      await loadOverview();
    } catch (err) {
      toast(err.message);
    }
  });

  // -------------------------------------------------------------------------
  // WorkBuddy
  // -------------------------------------------------------------------------
  async function loadWorkBuddy() {
    for (const region of ["cn", "global"]) {
      try {
        const data = await api(`/workbuddy/${region}/accounts`);
        renderWbList(region, data.accounts || []);
      } catch (err) {
        $(`wb-list-${region}`).innerHTML = `<p class="error-text">${esc(err.message)}</p>`;
      }
    }
  }

  function renderWbList(region, accounts) {
    const el = $(`wb-list-${region}`);
    if (!accounts.length) {
      el.innerHTML = `<p class="muted">暂无账号，请点击「链接登录」或下方导入 Token。</p>`;
      return;
    }
    el.innerHTML = `<table>
      <thead><tr><th>账号</th><th>状态</th><th>积分 / 模型</th><th>操作</th></tr></thead>
      <tbody>
        ${accounts
          .map((a) => {
            const statusPill = a.disabled
              ? `<span class="pill warn">已停用</span>`
              : a.cooling
                ? `<span class="pill err">冷却 ${Math.ceil(a.cooldownRemainingMs / 1000)}s</span>`
                : `<span class="pill ok">正常</span>`;
            const credits = a.credits?.unlimited
              ? "不限量"
              : a.credits?.remaining !== undefined
                ? `余 ${a.credits.remaining}`
                : "-";
            const errLines = [a.lastError, a.creditsError ? `积分: ${a.creditsError}` : ""].filter(Boolean);
            const err = errLines.length
              ? `<div class="small-text error-text">${esc(errLines.join(" | ").slice(0, 140))}</div>`
              : "";
            return `<tr>
              <td><div>${esc(a.nickname || a.id)}</div><div class="small-text muted">${esc(a.id)}</div>${err}</td>
              <td>${statusPill}</td>
              <td>${esc(credits)} / ${a.modelCount} 模型</td>
              <td class="actions">
                <button class="btn small" data-wb-test="${region}" data-id="${esc(a.id)}">测试</button>
                <button class="btn small" data-wb-toggle="${region}" data-id="${esc(a.id)}" data-disabled="${!a.disabled}">${a.disabled ? "启用" : "停用"}</button>
                <button class="btn small danger" data-wb-del="${region}" data-id="${esc(a.id)}">删除</button>
              </td>
            </tr>`;
          })
          .join("")}
      </tbody>
    </table>`;
  }

  document.addEventListener("click", async (e) => {
    const loginBtn = e.target.closest("[data-wb-login]");
    if (loginBtn) {
      const region = loginBtn.dataset.wbLogin;
      const box = $(`wb-login-status-${region}`);
      try {
        const res = await api(`/workbuddy/${region}/login`, { method: "POST" });
        box.classList.remove("hidden");
        box.innerHTML = `请在浏览器打开授权链接完成登录：<a href="${esc(res.authUrl)}" target="_blank" rel="noopener">${esc(res.authUrl)}</a>（正在等待授权…）`;
        window.open(res.authUrl, "_blank", "noopener");
        if (pollTimers[region]) clearInterval(pollTimers[region]);
        pollTimers[region] = setInterval(async () => {
          try {
            const poll = await api(`/workbuddy/${region}/login/${encodeURIComponent(res.state)}`);
            if (poll.status === "ok") {
              clearInterval(pollTimers[region]);
              box.classList.add("hidden");
              toast(`登录成功：${poll.account.nickname || poll.account.id}`);
              loadWorkBuddy();
            } else if (poll.status === "expired" || poll.status === "error") {
              clearInterval(pollTimers[region]);
              box.textContent = `登录失败：${poll.message}`;
            }
          } catch (err) {
            clearInterval(pollTimers[region]);
            box.textContent = `轮询异常：${err.message}`;
          }
        }, 2500);
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const refreshBtn = e.target.closest("[data-wb-refresh]");
    if (refreshBtn) {
      const region = refreshBtn.dataset.wbRefresh;
      try {
        const r = await api(`/workbuddy/${region}/refresh`, { method: "POST" });
        const errHint = r.credits?.errors?.length ? `（失败：${r.credits.errors[0]}）` : "";
        toast(`刷新完成：${r.modelCount} 个模型，积分成功 ${r.credits.ok}${errHint}`);
        loadWorkBuddy();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const checkinBtn = e.target.closest("[data-wb-checkin]");
    if (checkinBtn) {
      const region = checkinBtn.dataset.wbCheckin;
      try {
        const r = await api(`/workbuddy/${region}/checkin`, { method: "POST" });
        const okCount = r.results.filter((x) => x.ok).length;
        toast(`签到完成：${okCount}/${r.results.length} 成功`);
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const testBtn = e.target.closest("[data-wb-test]");
    if (testBtn) {
      try {
        const r = await api(`/workbuddy/${testBtn.dataset.wbTest}/accounts/${encodeURIComponent(testBtn.dataset.id)}/test`, { method: "POST" });
        toast(r.ok ? `测试通过 (${r.result.model})` : `测试失败：${r.result.message}`);
        loadWorkBuddy();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const toggleBtn = e.target.closest("[data-wb-toggle]");
    if (toggleBtn) {
      try {
        await api(`/workbuddy/${toggleBtn.dataset.wbToggle}/accounts/${encodeURIComponent(toggleBtn.dataset.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ disabled: toggleBtn.dataset.disabled === "true" }),
        });
        loadWorkBuddy();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const delBtn = e.target.closest("[data-wb-del]");
    if (delBtn) {
      if (!confirm("确定删除此账号？")) return;
      try {
        await api(`/workbuddy/${delBtn.dataset.wbDel}/accounts/${encodeURIComponent(delBtn.dataset.id)}`, { method: "DELETE" });
        toast("已删除");
        loadWorkBuddy();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const traeRefreshBtn = e.target.closest("[data-trae-refresh]");
    if (traeRefreshBtn) {
      const edition = traeRefreshBtn.dataset.traeRefresh;
      try {
        const r = await api(`/trae/${edition}/refresh`, { method: "POST" });
        const errHint = r.credits?.errors?.length ? `（失败：${r.credits.errors[0]}）` : "";
        toast(`刷新完成：${r.modelCount} 个模型，积分成功 ${r.credits.ok}${errHint}`);
        loadTrae();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const traeTestBtn = e.target.closest("[data-trae-test]");
    if (traeTestBtn) {
      try {
        const r = await api(`/trae/${traeTestBtn.dataset.traeTest}/accounts/${encodeURIComponent(traeTestBtn.dataset.id)}/test`, { method: "POST" });
        toast(r.ok ? `测试通过 (${r.result.model})` : `测试失败：${r.result.message}`);
        loadTrae();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const traeToggleBtn = e.target.closest("[data-trae-toggle]");
    if (traeToggleBtn) {
      try {
        await api(`/trae/${traeToggleBtn.dataset.traeToggle}/accounts/${encodeURIComponent(traeToggleBtn.dataset.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ disabled: traeToggleBtn.dataset.disabled === "true" }),
        });
        loadTrae();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const traeDelBtn = e.target.closest("[data-trae-del]");
    if (traeDelBtn) {
      if (!confirm("确定删除此 Trae 账号？")) return;
      try {
        await api(`/trae/${traeDelBtn.dataset.traeDel}/accounts/${encodeURIComponent(traeDelBtn.dataset.id)}`, { method: "DELETE" });
        toast("已删除");
        loadTrae();
      } catch (err) {
        toast(err.message);
      }
    }
  });

  $("wb-import-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const region = $("wb-region").value;
    try {
      await api(`/workbuddy/${region}/accounts`, {
        method: "POST",
        body: JSON.stringify({
          accessToken: $("wb-token").value.trim(),
          refreshToken: $("wb-refresh").value.trim() || undefined,
          nickname: $("wb-nickname").value.trim() || undefined,
        }),
      });
      $("wb-token").value = "";
      $("wb-refresh").value = "";
      $("wb-nickname").value = "";
      toast("导入成功");
      loadWorkBuddy();
    } catch (err) {
      toast(err.message);
    }
  });

  // -------------------------------------------------------------------------
  // Trae CN
  // -------------------------------------------------------------------------
  function fmtExpiry(ms) {
    if (!ms || ms <= 0) return "-";
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return "-";
    return d.toLocaleString("zh-CN", { hour12: false });
  }

  async function loadTrae() {
    try {
      const data = await api("/trae/cn/accounts");
      renderTraeList(data.accounts || []);
    } catch (err) {
      $("trae-list-cn").innerHTML = `<p class="error-text">${esc(err.message)}</p>`;
    }
  }

  function renderTraeList(accounts) {
    const el = $("trae-list-cn");
    if (!accounts.length) {
      el.innerHTML = `<p class="muted">暂无 Trae CN 账号，请在下方粘贴凭证导入。</p>`;
      return;
    }
    el.innerHTML = `<table>
      <thead><tr><th>账号</th><th>状态</th><th>Token 过期</th><th>积分 / 模型</th><th>操作</th></tr></thead>
      <tbody>
        ${accounts
          .map((a) => {
            const statusPill = a.disabled
              ? `<span class="pill warn">已停用</span>`
              : a.cooling
                ? `<span class="pill err">冷却 ${Math.ceil(a.cooldownRemainingMs / 1000)}s</span>`
                : a.expired && !a.hasRefreshToken
                  ? `<span class="pill err">已过期</span>`
                  : `<span class="pill ok">正常</span>`;
            const credits = a.credits?.remaining !== undefined ? `余 ${a.credits.remaining}` : "-";
            const refreshTag = a.hasRefreshToken ? "自动续期" : "无续期 Token";
            const errLines = [
              a.lastError,
              a.catalogError ? `目录: ${a.catalogError}` : "",
              a.creditsError ? `积分: ${a.creditsError}` : "",
            ].filter(Boolean);
            const err = errLines.length
              ? `<div class="small-text error-text">${esc(errLines.join(" | ").slice(0, 140))}</div>`
              : "";
            return `<tr>
              <td><div>${esc(a.nickname || a.id)}</div><div class="small-text muted">${esc(a.id)}</div>${err}</td>
              <td>${statusPill}</td>
              <td><div>${esc(fmtExpiry(a.expiresAtMs))}</div><div class="small-text muted">${esc(refreshTag)}</div></td>
              <td>${esc(credits)} / ${a.modelCount} 模型</td>
              <td class="actions">
                <button class="btn small" data-trae-test="cn" data-id="${esc(a.id)}">测试</button>
                <button class="btn small" data-trae-toggle="cn" data-id="${esc(a.id)}" data-disabled="${!a.disabled}">${a.disabled ? "启用" : "停用"}</button>
                <button class="btn small danger" data-trae-del="cn" data-id="${esc(a.id)}">删除</button>
              </td>
            </tr>`;
          })
          .join("")}
      </tbody>
    </table>`;
  }

  $("trae-import-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const r = await api("/trae/cn/accounts", {
        method: "POST",
        body: JSON.stringify({
          credential: $("trae-credential").value.trim(),
          nickname: $("trae-nickname").value.trim() || undefined,
        }),
      });
      $("trae-credential").value = "";
      $("trae-nickname").value = "";
      toast(`导入成功：${r.account.nickname || r.account.id}`);
      loadTrae();
    } catch (err) {
      toast(err.message);
    }
  });

  // -------------------------------------------------------------------------
  // API Keys
  // -------------------------------------------------------------------------
  function optNum(id) {
    const raw = $(id).value.trim();
    if (raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  function fmtCredits(n) {
    const v = Number(n ?? 0);
    if (!Number.isFinite(v)) return "0";
    return Number(v.toFixed(4)).toString();
  }

  let cachedKeys = [];

  async function loadKeys() {
    try {
      const data = await api("/keys");
      const list = data.keys || [];
      cachedKeys = list;
      $("keys-list").innerHTML = !list.length
        ? `<p class="muted">暂无密钥</p>`
        : `<table>
          <thead><tr><th>名称 / 前缀</th><th>默认上游</th><th>并发</th><th>Token (总 / 今日)</th><th>积分 / 余额</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>
            ${list
              .map((k) => {
                const conc = k.max_concurrency !== null ? `${k.active_concurrency} / ${k.max_concurrency}` : `${k.active_concurrency} / ∞`;
                const tokTotal = `${fmtNum(k.tokens_used)} / ${k.token_limit !== null ? fmtNum(k.token_limit) : "∞"}`;
                const tokDaily = `今日 ${fmtNum(k.daily_tokens_used)} / ${k.daily_token_limit !== null ? fmtNum(k.daily_token_limit) : "∞"}`;
                const cred = `${fmtCredits(k.credits_used)} / ${k.credit_limit !== null ? fmtCredits(k.credit_limit) : "∞"}`;
                const rate = `${fmtCredits(k.credit_per_million_tokens)}/1M`;
                return `<tr>
                  <td><div>${esc(k.name)}</div><div class="small-text muted"><code>${esc(k.key_hint)}</code></div></td>
                  <td>${esc(k.upstream_alias || "-")}</td>
                  <td>${esc(conc)}</td>
                  <td><div>${esc(tokTotal)}</div><div class="small-text muted">${esc(tokDaily)}</div></td>
                  <td><div>${esc(cred)}</div><div class="small-text muted">${esc(rate)}</div></td>
                  <td>${k.revoked_at ? `<span class="pill err">已吊销</span>` : `<span class="pill ok">正常</span>`}</td>
                  <td class="actions">
                    <button class="btn small" data-key-edit="${esc(k.id)}">限额</button>
                    <button class="btn small" data-key-topup="${esc(k.id)}">充值</button>
                    <button class="btn small" data-key-reset="${esc(k.id)}">清零</button>
                    ${k.revoked_at ? "" : `<button class="btn small" data-key-revoke="${esc(k.id)}">吊销</button>`}
                    <button class="btn small danger" data-key-del="${esc(k.id)}">删除</button>
                  </td>
                </tr>`;
              })
              .join("")}
          </tbody>
        </table>`;
    } catch (err) {
      toast(err.message);
    }
  }

  $("key-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const rate = optNum("key-credit-rate");
      const r = await api("/keys", {
        method: "POST",
        body: JSON.stringify({
          name: $("key-name").value.trim(),
          upstream_alias: $("key-upstream").value.trim() || null,
          max_concurrency: optNum("key-max-conc"),
          token_limit: optNum("key-token-limit"),
          daily_token_limit: optNum("key-daily-limit"),
          credit_limit: optNum("key-credit-limit"),
          ...(rate !== null ? { credit_per_million_tokens: rate } : {}),
        }),
      });
      $("key-name").value = "";
      $("key-upstream").value = "";
      $("key-max-conc").value = "";
      $("key-token-limit").value = "";
      $("key-daily-limit").value = "";
      $("key-credit-limit").value = "";
      $("key-credit-rate").value = "";
      const box = $("new-key-box");
      box.classList.remove("hidden");
      box.innerHTML = `新密钥（仅显示一次，请立即复制）：<code>${esc(r.plaintext)}</code>`;
      loadKeys();
    } catch (err) {
      toast(err.message);
    }
  });

  $("keys-list").addEventListener("click", async (e) => {
    const edit = e.target.closest("[data-key-edit]");
    if (edit) {
      const current = cachedKeys.find((k) => k.id === edit.dataset.keyEdit);
      if (!current) return;
      const parsePrompt = (label, cur) => {
        const ans = prompt(`${label}（留空表示不限；取消则不修改）`, cur === null || cur === undefined ? "" : String(cur));
        if (ans === null) return undefined;
        const trimmed = ans.trim();
        return trimmed === "" ? null : Number(trimmed);
      };
      const maxConc = parsePrompt("并发上限", current.max_concurrency);
      if (maxConc === undefined) return;
      const tokLimit = parsePrompt("总 Token 上限", current.token_limit);
      if (tokLimit === undefined) return;
      const dailyLimit = parsePrompt("每日 Token 上限", current.daily_token_limit);
      if (dailyLimit === undefined) return;
      const credLimit = parsePrompt("积分/余额上限", current.credit_limit);
      if (credLimit === undefined) return;
      const rateAns = prompt("基准单价（积分/1M Token）", String(current.credit_per_million_tokens ?? 1));
      if (rateAns === null) return;
      try {
        await api(`/keys/${current.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            max_concurrency: maxConc,
            token_limit: tokLimit,
            daily_token_limit: dailyLimit,
            credit_limit: credLimit,
            credit_per_million_tokens: Number(rateAns.trim() || 1),
          }),
        });
        toast("限额已更新");
        loadKeys();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const topup = e.target.closest("[data-key-topup]");
    if (topup) {
      const ans = prompt("增加多少积分/余额上限？（如 10）", "10");
      if (ans === null || ans.trim() === "") return;
      const delta = Number(ans.trim());
      if (!Number.isFinite(delta) || delta === 0) return toast("请输入有效数字");
      try {
        await api(`/keys/${topup.dataset.keyTopup}/usage`, {
          method: "POST",
          body: JSON.stringify({ addCredits: delta }),
        });
        toast(`已充值 ${delta}`);
        loadKeys();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const reset = e.target.closest("[data-key-reset]");
    if (reset) {
      if (!confirm("确定清零该密钥的已用 Token（总/今日）和已用积分？")) return;
      try {
        await api(`/keys/${reset.dataset.keyReset}/usage`, {
          method: "POST",
          body: JSON.stringify({ resetTokens: true, resetDaily: true, resetCredits: true }),
        });
        toast("已清零用量");
        loadKeys();
      } catch (err) {
        toast(err.message);
      }
      return;
    }

    const rev = e.target.closest("[data-key-revoke]");
    if (rev) {
      await api(`/keys/${rev.dataset.keyRevoke}/revoke`, { method: "POST" });
      toast("已吊销");
      loadKeys();
      return;
    }
    const del = e.target.closest("[data-key-del]");
    if (del && confirm("确定删除此密钥？")) {
      await api(`/keys/${del.dataset.keyDel}`, { method: "DELETE" });
      toast("已删除");
      loadKeys();
    }
  });

  // -------------------------------------------------------------------------
  // Generic Upstreams
  // -------------------------------------------------------------------------
  async function loadUpstreams() {
    try {
      const data = await api("/upstreams");
      const list = data.upstreams || [];
      $("upstreams-list").innerHTML = !list.length
        ? `<p class="muted">暂无通用上游（内置 wb-cn / wb-ai / trae-cn 无需在此添加）</p>`
        : `<table>
          <thead><tr><th>Alias</th><th>Base URL</th><th>Key</th><th>状态</th><th>操作</th></tr></thead>
          <tbody>
            ${list
              .map((u) => `<tr>
                <td><code>${esc(u.alias)}</code> ${u.is_default ? `<span class="pill ok">默认</span>` : ""}</td>
                <td>${esc(u.base_url)}</td>
                <td>${u.has_api_key ? "已配置" : "无"}</td>
                <td>${u.enabled ? `<span class="pill ok">启用</span>` : `<span class="pill warn">停用</span>`}</td>
                <td class="actions">
                  ${u.is_default ? "" : `<button class="btn small" data-up-default="${esc(u.id)}">设为默认</button>`}
                  <button class="btn small" data-up-toggle="${esc(u.id)}" data-enabled="${!u.enabled}">${u.enabled ? "停用" : "启用"}</button>
                  <button class="btn small danger" data-up-del="${esc(u.id)}">删除</button>
                </td>
              </tr>`)
              .join("")}
          </tbody>
        </table>`;
    } catch (err) {
      toast(err.message);
    }
  }

  $("upstream-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/upstreams", {
        method: "POST",
        body: JSON.stringify({
          alias: $("up-alias").value.trim(),
          base_url: $("up-url").value.trim(),
          api_key: $("up-key").value.trim() || null,
          is_default: $("up-default").checked,
        }),
      });
      $("up-alias").value = "";
      $("up-url").value = "";
      $("up-key").value = "";
      $("up-default").checked = false;
      toast("已添加上游");
      loadUpstreams();
    } catch (err) {
      toast(err.message);
    }
  });

  $("upstreams-list").addEventListener("click", async (e) => {
    const def = e.target.closest("[data-up-default]");
    if (def) {
      await api(`/upstreams/${def.dataset.upDefault}`, { method: "PATCH", body: JSON.stringify({ is_default: true }) });
      loadUpstreams();
      return;
    }
    const tog = e.target.closest("[data-up-toggle]");
    if (tog) {
      await api(`/upstreams/${tog.dataset.upToggle}`, { method: "PATCH", body: JSON.stringify({ enabled: tog.dataset.enabled === "true" }) });
      loadUpstreams();
      return;
    }
    const del = e.target.closest("[data-up-del]");
    if (del && confirm("确定删除此上游？")) {
      await api(`/upstreams/${del.dataset.upDel}`, { method: "DELETE" });
      toast("已删除");
      loadUpstreams();
    }
  });

  // -------------------------------------------------------------------------
  // Conversations
  // -------------------------------------------------------------------------
  function formatApiKeyCell(c) {
    if (c.api_key_name) {
      return `<div>${esc(c.api_key_name)}</div>${c.api_key_hint ? `<div class="small-text muted"><code>${esc(c.api_key_hint)}</code></div>` : ""}`;
    }
    if (c.api_key_id) {
      return `<div class="small-text muted">已删除 (${esc(c.api_key_id.slice(0, 8))})</div>`;
    }
    return `<span class="muted">-</span>`;
  }

  function formatApiKeyText(c) {
    if (c.api_key_name) {
      return c.api_key_hint ? `${c.api_key_name} (${c.api_key_hint})` : c.api_key_name;
    }
    if (c.api_key_id) return `已删除 (${c.api_key_id.slice(0, 8)})`;
    return "-";
  }

  async function refreshConvKeyFilter() {
    try {
      const data = await api("/keys");
      const select = $("conv-filter-key");
      const current = select.value;
      const options = [`<option value="">全部 API 密钥</option>`].concat(
        (data.keys || []).map(
          (k) =>
            `<option value="${esc(k.id)}">${esc(k.name)} (${esc(k.key_hint)})${k.revoked_at ? " [已吊销]" : ""}</option>`,
        ),
      );
      select.innerHTML = options.join("");
      if (current) select.value = current;
    } catch {
      // ignore
    }
  }

  function syncQuickStatusButtons(value) {
    document.querySelectorAll("#conv-quick-status [data-conv-status]").forEach((btn) => {
      const active = btn.dataset.convStatus === value;
      btn.classList.toggle("active", active);
      btn.classList.toggle("err-active", active && (value === "error" || value === "4xx" || value === "5xx" || value === "429" || value === "502"));
    });
  }

  async function loadConversations() {
    try {
      await refreshConvKeyFilter();
      const qs = new URLSearchParams({ limit: String(CONV_LIMIT), offset: String(convOffset) });
      const status = $("conv-filter-status").value.trim();
      const keyId = $("conv-filter-key").value.trim();
      const model = $("conv-filter-model").value.trim();
      const upstream = $("conv-filter-upstream").value.trim();
      const errorQuery = $("conv-filter-error").value.trim();
      if (status) qs.set("status", status);
      if (keyId) qs.set("api_key_id", keyId);
      if (model) qs.set("model", model);
      if (upstream) qs.set("upstream", upstream);
      if (errorQuery) qs.set("error", errorQuery);

      const hasFilters = Boolean(status || keyId || model || upstream || errorQuery);
      const data = await api(`/conversations?${qs}`);
      const list = data.items || [];
      $("conv-list").innerHTML = !list.length
        ? `<p class="muted">${hasFilters ? "没有符合筛选条件的对话记录" : "暂无对话记录"}</p>`
        : `<table>
          <thead><tr><th>时间</th><th>API 密钥</th><th>上游 / 账号</th><th>模型</th><th>状态 / 错误</th><th>Token (入/出/缓存)</th><th>耗时</th><th>操作</th></tr></thead>
          <tbody>
            ${list
              .map((c) => {
                const isError = c.status >= 400 || Boolean(c.error);
                const errSnippet = c.error
                  ? `<div class="small-text error-snippet" title="${esc(c.error)}">${esc(c.error)}</div>`
                  : "";
                return `<tr class="${isError ? "conv-row-err" : ""}">
                <td class="small-text muted">${esc(c.created_at.slice(0, 19).replace("T", " "))}</td>
                <td>${formatApiKeyCell(c)}</td>
                <td><code>${esc(c.upstream)}</code>${c.account ? `<div class="small-text muted">${esc(c.account)}</div>` : ""}</td>
                <td>${esc(c.model)}</td>
                <td><div><span class="pill ${isError ? "err" : "ok"}">${c.status}</span>${c.stream ? " SSE" : ""}</div>${errSnippet}</td>
                <td title="入 ${c.prompt_tokens} / 出 ${c.completion_tokens} / 缓存 ${c.cached_tokens}">${esc(fmtNum(c.prompt_tokens))} / ${esc(fmtNum(c.completion_tokens))} / ${esc(fmtNum(c.cached_tokens))} (${fmtPct(c.cache_hit_rate)})</td>
                <td>${c.duration_ms}ms</td>
                <td class="actions">
                  <button class="btn small" data-conv-view="${esc(c.id)}">查看</button>
                  <button class="btn small danger" data-conv-del="${esc(c.id)}">删除</button>
                </td>
              </tr>`;
              })
              .join("")}
          </tbody>
        </table>`;

      const page = Math.floor(convOffset / CONV_LIMIT) + 1;
      const totalPages = Math.max(1, Math.ceil((data.total || 0) / CONV_LIMIT));
      const errSummary =
        !status && typeof data.error_count === "number" && data.error_count > 0
          ? `（含 ${data.error_count} 条错误）`
          : "";
      $("conv-pager").innerHTML = `
        <span class="muted small-text">共 ${data.total} 条${errSummary} · 第 ${page}/${totalPages} 页</span>
        <button class="btn small" id="conv-prev" ${convOffset <= 0 ? "disabled" : ""}>上一页</button>
        <button class="btn small" id="conv-next" ${convOffset + CONV_LIMIT >= data.total ? "disabled" : ""}>下一页</button>
      `;
    } catch (err) {
      toast(err.message);
    }
  }

  $("conv-quick-status").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-conv-status]");
    if (!btn) return;
    const val = btn.dataset.convStatus || "";
    $("conv-filter-status").value = val;
    syncQuickStatusButtons(val);
    convOffset = 0;
    loadConversations();
  });

  $("conv-filter-status").addEventListener("change", () => {
    syncQuickStatusButtons($("conv-filter-status").value);
    convOffset = 0;
    loadConversations();
  });

  $("conv-filter-key").addEventListener("change", () => {
    convOffset = 0;
    loadConversations();
  });

  $("conv-filter-form").addEventListener("submit", (e) => {
    e.preventDefault();
    convOffset = 0;
    loadConversations();
  });

  $("conv-reset-btn").addEventListener("click", () => {
    $("conv-filter-status").value = "";
    $("conv-filter-key").value = "";
    $("conv-filter-model").value = "";
    $("conv-filter-upstream").value = "";
    $("conv-filter-error").value = "";
    syncQuickStatusButtons("");
    convOffset = 0;
    loadConversations();
  });

  $("conv-prune-expired-btn").addEventListener("click", async () => {
    try {
      const r = await api("/conversations/prune", { method: "POST", body: "{}" });
      toast(`已清理 ${r.deleted} 条过期记录`);
      loadConversations();
    } catch (err) {
      toast(err.message);
    }
  });

  $("conv-clear-all-btn").addEventListener("click", async () => {
    if (!confirm("确定清空 D1 中的全部对话记录？此操作不可恢复！")) return;
    try {
      const r = await api("/conversations/prune", { method: "POST", body: JSON.stringify({ all: true }) });
      toast(`已清空 ${r.deleted} 条记录`);
      convOffset = 0;
      loadConversations();
    } catch (err) {
      toast(err.message);
    }
  });

  $("conv-pager").addEventListener("click", (e) => {
    if (e.target.id === "conv-prev" && convOffset >= CONV_LIMIT) {
      convOffset -= CONV_LIMIT;
      loadConversations();
    } else if (e.target.id === "conv-next") {
      convOffset += CONV_LIMIT;
      loadConversations();
    }
  });

  let activeConvId = null;
  let activeConvHtml = "";

  async function fetchApertureHtml(id) {
    const theme = $("modal-theme").value || "dark";
    const redact = $("modal-redact").checked ? "true" : "false";
    const res = await fetch(
      `/admin/api/conversations/${encodeURIComponent(id)}/render?theme=${encodeURIComponent(theme)}&redact=${redact}`,
      { headers: { Authorization: `Bearer ${adminKey}` } },
    );
    if (res.status === 401) {
      logout();
      throw new Error("ADMIN_KEY 无效或已失效");
    }
    if (!res.ok) throw new Error(`Aperture 渲染失败 (HTTP ${res.status})`);
    return res.text();
  }

  function setModalMode(mode) {
    const isAperture = mode === "aperture";
    $("modal-aperture-wrap").classList.toggle("hidden", !isAperture);
    $("modal-raw-wrap").classList.toggle("hidden", isAperture);
    $("modal-mode-aperture").classList.toggle("primary", isAperture);
    $("modal-mode-raw").classList.toggle("primary", !isAperture);
    $("modal-title").textContent = isAperture ? "对话详情（Aperture 视图）" : "对话详情（原始 JSON）";
  }

  async function refreshApertureView() {
    if (!activeConvId) return;
    try {
      activeConvHtml = await fetchApertureHtml(activeConvId);
      $("modal-aperture-frame").srcdoc = activeConvHtml;
    } catch (err) {
      toast(err.message);
    }
  }

  $("modal-mode-aperture").addEventListener("click", () => setModalMode("aperture"));
  $("modal-mode-raw").addEventListener("click", () => setModalMode("raw"));
  $("modal-theme").addEventListener("change", refreshApertureView);
  $("modal-redact").addEventListener("change", refreshApertureView);
  $("modal-export-html").addEventListener("click", async () => {
    if (!activeConvId) return;
    try {
      const html = activeConvHtml || (await fetchApertureHtml(activeConvId));
      const blob = new Blob([html], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `omnigate-${activeConvId.slice(0, 8)}.html`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast(err.message);
    }
  });

  $("conv-list").addEventListener("click", async (e) => {
    const view = e.target.closest("[data-conv-view]");
    if (view) {
      const id = view.dataset.convView;
      activeConvId = id;
      activeConvHtml = "";
      try {
        const [r, html] = await Promise.all([api(`/conversations/${id}`), fetchApertureHtml(id)]);
        const c = r.conversation;
        activeConvHtml = html;
        $("modal-meta").textContent = `${c.created_at} · Key: ${formatApiKeyText(c)} · ${c.upstream} · ${c.model} · HTTP ${c.status} · ${c.duration_ms}ms${c.truncated ? " · [已截断]" : ""}`;
        const errBanner = $("modal-error-banner");
        if (c.error) {
          errBanner.textContent = `错误信息 (HTTP ${c.status})：${c.error}`;
          errBanner.classList.remove("hidden");
        } else {
          errBanner.textContent = "";
          errBanner.classList.add("hidden");
        }
        $("modal-req").textContent = JSON.stringify(c.request, null, 2);
        $("modal-res").textContent = JSON.stringify(c.response, null, 2);
        $("modal-aperture-frame").srcdoc = html;
        setModalMode("aperture");
        $("modal-backdrop").classList.remove("hidden");
      } catch (err) {
        toast(err.message);
      }
      return;
    }
    const del = e.target.closest("[data-conv-del]");
    if (del) {
      if (!confirm("确定删除此条对话记录？")) return;
      try {
        await api(`/conversations/${del.dataset.convDel}`, { method: "DELETE" });
        toast("已删除");
        loadConversations();
      } catch (err) {
        toast(err.message);
      }
    }
  });

  function closeModal() {
    $("modal-backdrop").classList.add("hidden");
    $("modal-aperture-frame").srcdoc = "";
    $("modal-error-banner").textContent = "";
    $("modal-error-banner").classList.add("hidden");
    activeConvId = null;
    activeConvHtml = "";
  }

  $("modal-close").addEventListener("click", closeModal);
  $("modal-backdrop").addEventListener("click", (e) => {
    if (e.target === $("modal-backdrop")) closeModal();
  });

  // Boot
  if (adminKey) {
    api("/ping").then(enterApp).catch(logout);
  } else {
    $("login-view").classList.remove("hidden");
  }
})();
