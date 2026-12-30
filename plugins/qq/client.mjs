// Pure JavaScript QQ plugin client entry — plain browser ESM, NO build step required.
// 定位：QQ 消息转发服务工作台（连接状态、Webhook 转发目标管理、最近收到的消息与快捷回复、发送与连接设置）。
var HOOKS = "/api/plugins/qq/hooks";
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === void 0) continue;
    if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (typeof v !== "string") continue;
    else if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "value") node.value = v;
    else node.setAttribute(k, v);
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}
function mountChildren(parent, ...children) {
  parent.replaceChildren();
  for (const child of children) {
    if (child == null || child === false) continue;
    parent.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
}
async function api(method, path, body) {
  const res = await fetch(`${HOOKS}${path}`, {
    method,
    headers: body !== void 0 ? { "content-type": "application/json" } : void 0,
    body: body !== void 0 ? JSON.stringify(body) : void 0
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) {
    const rawErr = data?.error;
    throw new Error(typeof rawErr === "string" ? rawErr : rawErr?.message || `HTTP ${res.status}`);
  }
  return data;
}
var CSS = `
:root {
  --qq-bg-surface: var(--bg-elev, #1d2027);
  --qq-bg-elevated: var(--bg-elev2, #242830);
  --qq-bg-sunken: rgba(0, 0, 0, 0.22);
  --qq-bg-surface-translucent: rgba(29, 32, 39, 0.92);
  --qq-text: var(--text, #f3f4f6);
  --qq-text-muted: var(--text-dim, #b6bdc8);
  --qq-text-faint: var(--text-faint, #9ba3b0);
  --qq-accent: var(--accent, #34d399);
  --qq-accent-soft: var(--accent-soft, rgba(52, 211, 153, 0.14));
  --qq-accent-contrast: var(--accent-contrast, #06281e);
  --qq-border-subtle: var(--border, rgba(255, 255, 255, 0.08));
  --qq-red: var(--red-text, #f87171);
  --qq-red-soft: var(--red-soft, rgba(248, 113, 113, 0.14));
  --qq-amber: var(--amber-text, #fbbf24);
  --qq-amber-soft: var(--amber-soft, rgba(251, 191, 36, 0.12));
}
:root[data-theme="silk-light"] {
  --qq-bg-surface-translucent: rgba(255, 255, 255, 0.94);
  --qq-bg-sunken: rgba(15, 23, 42, 0.045);
}
.qq-root { font-family: inherit; color: var(--qq-text); }

/* 顶栏「更多」菜单里的一行（复用宿主的 .dropdown-item 布局） */
.qq-menu-row { width: 100%; }
.qq-menu-main { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.qq-menu-row svg { width: 14px; height: 14px; display: block; flex: none; }
.qq-menu-row .qq-dot { width: 6px; height: 6px; box-shadow: none; }
.qq-menu-row .qq-dot.ok { background: var(--green, var(--qq-accent)); }
.qq-menu-row .qq-dot.warn { background: var(--amber, #fbbf24); }

/* 工作台遮罩与主面板 */
.qq-workbench-backdrop { position: fixed; inset: 0; z-index: 10000; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, 0.58); backdrop-filter: blur(3px); -webkit-backdrop-filter: blur(3px); }
.qq-workbench-backdrop.qq-sheet-backdrop { background: rgba(0, 0, 0, 0.42); z-index: 10010; }
.qq-workbench { --qq-workbench-width: 780px; position: relative; display: flex; flex-direction: column; width: min(var(--qq-workbench-width), calc(100vw - 32px)); max-height: min(86vh, 860px); overflow: hidden; border-radius: 16px; background: var(--qq-bg-surface-translucent); color: var(--qq-text); box-shadow: 0 24px 64px rgba(0, 0, 0, 0.5), 0 0 0 1px var(--qq-border-subtle); backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px); }
.qq-workbench-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 20px 24px 16px; border-bottom: 1px solid var(--qq-border-subtle); }
.qq-workbench-title { margin: 0; font-size: 17px; font-weight: 650; letter-spacing: .01em; color: var(--qq-text); }
.qq-workbench-subtitle { margin: 5px 0 0; font-size: 12px; color: var(--qq-text-muted); line-height: 1.5; }
.qq-workbench-close { border: 0; background: transparent; color: var(--qq-text-muted); font-size: 22px; line-height: 1; padding: 4px 8px; border-radius: 8px; cursor: pointer; }
.qq-workbench-close:hover { background: var(--qq-bg-sunken); color: var(--qq-text); }
.qq-workbench-body { flex: 1; min-height: 0; overflow-y: auto; padding: 20px 24px; }
.qq-workbench-footer { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 14px 24px; border-top: 1px solid var(--qq-border-subtle); font-size: 11px; color: var(--qq-text-faint); }
.qq-workbench-footer-actions { display: flex; gap: 8px; }

/* 状态总览行 */
.qq-stat-row { display: grid; grid-template-columns: repeat(3, 1fr); border-radius: 12px; background: var(--qq-bg-sunken); padding: 12px 8px; margin-top: 16px; }
.qq-stat-row:empty { display: none; }
.qq-stat-cell { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; padding: 4px 8px; border-right: 1px solid var(--qq-border-subtle); text-align: center; min-width: 0; }
.qq-stat-cell:last-child { border-right: none; }
.qq-stat-value { font-size: 20px; font-weight: 650; color: var(--qq-text); font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.qq-stat-value.qq-status-online { color: var(--qq-accent); font-size: 15px; }
.qq-stat-value.qq-status-offline { color: var(--qq-text-muted); font-size: 15px; }
.qq-stat-label { font-size: 11px; color: var(--qq-text-faint); }

.qq-connection-strip { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-top: 0; padding: 11px 14px; border-radius: 10px; background: var(--qq-accent-soft); }
.qq-connection-main { display: flex; align-items: center; gap: 10px; min-width: 0; flex-wrap: wrap; }
.qq-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--qq-text-faint); flex-shrink: 0; }
.qq-dot.ok { background: var(--qq-accent); box-shadow: 0 0 0 4px rgba(52,211,153,.12); }
.qq-dot.warn { background: var(--qq-amber); }
.qq-conn-title { font-weight: 600; font-size: 13px; color: var(--qq-text); }
.qq-conn-meta { font-size: 11px; color: var(--qq-text-muted); }
.qq-inline-actions { display: flex; gap: 6px; flex-wrap: wrap; }

/* 区块标题与按钮 */
.qq-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin: 20px 0 10px; }
.qq-section-head h3 { margin: 0; font-size: 14px; font-weight: 600; color: var(--qq-text); }
.qq-section-head .qq-muted { font-size: 11px; }
.qq-muted { color: var(--qq-text-faint); font-size: 12px; line-height: 1.6; }
.qq-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 6px 12px; border-radius: 8px; border: 0; background: var(--qq-bg-sunken); color: var(--qq-text); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; transition: background .15s ease, opacity .15s ease; white-space: nowrap; }
.qq-btn:hover:not(:disabled) { background: rgba(52,211,153,.16); }
.qq-btn.primary { background: var(--qq-accent); color: var(--qq-accent-contrast); font-weight: 600; }
.qq-btn.primary:hover:not(:disabled) { background: var(--qq-accent); filter: brightness(1.06); }
.qq-btn.danger { color: var(--qq-red); }
.qq-btn.danger:hover:not(:disabled) { background: var(--qq-red-soft); }
.qq-btn.small { padding: 4px 9px; font-size: 11px; }
.qq-btn:disabled { opacity: .45; cursor: default; }

/* 卡片列表（Webhook 与消息共用） */
.qq-recent-list { display: flex; flex-direction: column; gap: 8px; }
.qq-recent-card { padding: 12px 14px; border-radius: 12px; background: var(--qq-bg-sunken); border: 1px solid transparent; transition: background .15s ease, border-color .15s ease; }
.qq-recent-card[role="button"] { cursor: pointer; }
.qq-recent-card[role="button"]:hover { background: var(--qq-bg-surface); border-color: var(--qq-border-subtle); }
.qq-recent-card-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.qq-recent-card-title { font-size: 13px; font-weight: 600; color: var(--qq-text); display: flex; align-items: center; gap: 7px; min-width: 0; }
.qq-card-url { font-size: 12px; font-weight: 500; color: var(--qq-text); word-break: break-all; }
.qq-tag { display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 999px; font-size: 10px; font-weight: 500; background: var(--qq-accent-soft); color: var(--qq-accent); flex-shrink: 0; }
.qq-tag.muted { background: var(--qq-bg-sunken); color: var(--qq-text-muted); }
.qq-tag.blue { background: rgba(96,165,250,.14); color: var(--info-blue, #60a5fa); }
.qq-recent-time { font-size: 11px; color: var(--qq-text-faint); flex-shrink: 0; }
.qq-recent-msg { margin-top: 6px; font-size: 12px; color: var(--qq-text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.qq-recent-msg .who { color: var(--qq-text-faint); margin-right: 6px; }
.qq-empty { padding: 26px 16px; text-align: center; border-radius: 12px; background: var(--qq-bg-sunken); color: var(--qq-text-muted); font-size: 12px; line-height: 1.8; }

/* 详情 */
.qq-detail-box { border-radius: 12px; background: var(--qq-bg-sunken); padding: 14px; margin-top: 12px; display: flex; flex-direction: column; gap: 10px; }
.qq-kv { display: grid; grid-template-columns: 96px 1fr; gap: 8px 12px; font-size: 12px; }
.qq-kv .k { color: var(--qq-text-faint); }
.qq-kv .v { color: var(--qq-text); word-break: break-all; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; }
.qq-bubble { border-radius: 10px; background: var(--qq-bg-surface); padding: 10px 12px; font-size: 12px; line-height: 1.6; color: var(--qq-text); white-space: pre-wrap; word-break: break-word; }

/* 底部设置抽屉 */
.qq-sheet { width: min(680px, calc(100vw - 24px)); max-height: min(86vh, 780px); border-radius: 18px 18px 0 0; align-self: flex-end; margin-bottom: 0; }
.qq-sheet-form { display: flex; flex-direction: column; gap: 4px; }
.qq-field { display: flex; flex-direction: column; gap: 6px; padding: 10px 0; }
.qq-field label, .qq-field-label { font-size: 12px; font-weight: 500; color: var(--qq-text-muted); }
.qq-field input[type="text"], .qq-field input[type="password"], .qq-field select { width: 100%; box-sizing: border-box; padding: 9px 12px; border-radius: 9px; border: 1px solid var(--qq-border-subtle); background: var(--qq-bg-sunken); color: var(--qq-text); font: inherit; font-size: 12.5px; outline: none; }
.qq-field input:focus, .qq-field select:focus { border-color: var(--qq-accent); box-shadow: 0 0 0 3px rgba(52,211,153,.12); }
.qq-field select option { background: var(--bg-elev, #1d2027); color: var(--qq-text); }
.qq-toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 11px 0; }
.qq-toggle-copy { display: flex; flex-direction: column; gap: 3px; }
.qq-toggle-title { font-size: 12.5px; font-weight: 500; color: var(--qq-text); }
.qq-toggle-desc { font-size: 11px; color: var(--qq-text-faint); }
.qq-switch { position: relative; width: 38px; height: 22px; border-radius: 999px; border: 0; background: rgba(156,163,175,.28); cursor: pointer; flex-shrink: 0; transition: background .15s ease; padding: 0; }
.qq-switch::after { content: ""; position: absolute; top: 3px; left: 3px; width: 16px; height: 16px; border-radius: 50%; background: #fff; transition: transform .15s ease; }
.qq-switch[aria-checked="true"] { background: var(--qq-accent); }
.qq-switch[aria-checked="true"]::after { transform: translateX(16px); }
.qq-note { border-radius: 10px; background: var(--qq-accent-soft); color: var(--qq-text-muted); padding: 11px 13px; font-size: 12px; line-height: 1.6; margin-top: 12px; }
.qq-link-row { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 8px; }
.qq-link-row a { color: var(--qq-accent); text-decoration: none; font-size: 12px; }
.qq-link-row a:hover { text-decoration: underline; }
.qq-toast { position: fixed; bottom: 54px; left: 50%; transform: translateX(-50%); z-index: 10020; padding: 9px 16px; border-radius: 999px; background: var(--bg-elev2, #242830); color: var(--qq-text); font-size: 12px; box-shadow: 0 8px 24px rgba(0,0,0,.35), 0 0 0 1px var(--qq-border-subtle); }
.qq-toast.err { color: var(--qq-red); }

/* 顶栏直显入口（仅移动端 ≤820px；桌面端插件入口在 ⋯ 菜单里） */
.qq-topbar-btn { position: relative; }
.qq-topbar-btn.on { color: var(--qq-accent); }
.qq-topbar-btn svg { width: 15px; height: 15px; display: block; flex: none; }
.qq-topbar-dot { position: absolute; top: 3px; right: 3px; width: 6px; height: 6px; border-radius: 50%; background: var(--qq-text-faint); }
.qq-topbar-dot.ok { background: var(--qq-accent); }
.qq-topbar-dot.warn { background: var(--qq-amber); }
@media (min-width: 821px) {
  .qq-topbar-btn { display: none !important; }
}
@media (max-width: 820px) {
  .qq-menu-row { display: none !important; }
}

@media (max-width: 640px) {
  .qq-workbench-head, .qq-workbench-body, .qq-workbench-footer { padding-left: 16px; padding-right: 16px; }
  .qq-stat-value { font-size: 16px; }
  .qq-kv { grid-template-columns: 80px 1fr; }
}
`;
var QQ_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3c-3.9 0-6.6 2.7-6.6 6.7 0 1.9.6 3.6 1.5 4.9L5 19.5c-.3.7.2 1.4.9 1.2l2.8-.9c1 .4 2.1.6 3.3.6s2.3-.2 3.3-.6l2.8.9c.7.2 1.2-.5.9-1.2l-1.9-4.9c.9-1.3 1.5-3 1.5-4.9C18.6 5.7 15.9 3 12 3Z"/><circle cx="9.5" cy="10.5" r=".7" fill="currentColor"/><circle cx="14.5" cy="10.5" r=".7" fill="currentColor"/></svg>`;
var KIND_LABELS = { group: "群聊", c2c: "私聊", channel: "频道", "dm-guild": "频道私信" };
function fmtTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const today = /* @__PURE__ */ new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { month: "2-digit", day: "2-digit" }) + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
function shortId(s) {
  if (!s) return "-";
  return s.length > 14 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}
function kindsLabel(kinds) {
  if (!Array.isArray(kinds) || !kinds.length) return "全部消息";
  return kinds.map((k) => KIND_LABELS[k] || k).join("、");
}
function mkToggle(title, desc, initial) {
  let value = Boolean(initial);
  const btn = el("button", { class: "qq-switch", type: "button", role: "switch", "aria-checked": String(value) });
  btn.addEventListener("click", () => {
    value = !value;
    btn.setAttribute("aria-checked", String(value));
  });
  return {
    get: () => value,
    set: (v) => {
      value = Boolean(v);
      btn.setAttribute("aria-checked", String(value));
    },
    wrap: el("div", { class: "qq-toggle-row" }, el("div", { class: "qq-toggle-copy" }, el("div", { class: "qq-toggle-title", text: title }), el("div", { class: "qq-toggle-desc", text: desc })), btn)
  };
}

export default {
  activate(host) {
    const styleDispose = host.ui?.injectStyle(CSS);
    let workbenchOpen = false;
    let sheetOpen = false;
    let closeWorkbench = null;
    host.effect(() => {
      styleDispose?.();
      closeWorkbench?.();
    });
    function toast(msg, isErr = false) {
      const node = el("div", { class: `qq-toast${isErr ? " err" : ""}`, text: msg });
      document.body.appendChild(node);
      setTimeout(() => node.remove(), 2600);
    }
    function openWorkbench() {
      if (workbenchOpen) return;
      workbenchOpen = true;
      let sheetClose = null;
      let selectedMessageId = null;
      let addingWebhook = false;
      const backdrop = el("div", { class: "qq-workbench-backdrop qq-root" });
      const panel = el("div", { class: "qq-workbench", role: "dialog", "aria-modal": "true" });
      backdrop.appendChild(panel);
      const subtitle = el("p", { class: "qq-workbench-subtitle", text: "QQ 消息服务 · 接收全部消息并转发到 Webhook · 其他程序可经 HTTP 接口收发" });
      const closeBtn = el("button", { class: "qq-workbench-close", type: "button", title: "关闭 (Esc)", text: "×" });
      const head = el(
        "div",
        { class: "qq-workbench-head" },
        el("div", {}, el("h2", { class: "qq-workbench-title", text: "QQ 消息服务" }), subtitle),
        closeBtn
      );
      const body = el("div", { class: "qq-workbench-body" });
      const footerStatus = el("span", { class: "qq-muted", text: "" });
      const footerActions = el(
        "div",
        { class: "qq-workbench-footer-actions" },
        el("button", { class: "qq-btn small", type: "button", text: "刷新", onclick: () => void refresh(true) }),
        el("button", { class: "qq-btn", type: "button", text: "⚙ 设置", onclick: () => openSettingsSheet() })
      );
      const footer = el("div", { class: "qq-workbench-footer" }, footerStatus, footerActions);
      panel.append(head, body, footer);
      const onKey = (e) => {
        if (e.key === "Escape") {
          if (sheetOpen) sheetClose?.();
          else close();
        }
      };
      const close = () => {
        workbenchOpen = false;
        clearInterval(timer);
        sheetClose?.();
        window.removeEventListener("keydown", onKey);
        backdrop.remove();
        if (closeWorkbench === close) closeWorkbench = null;
      };
      closeWorkbench = close;
      closeBtn.addEventListener("click", close);
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) close();
      });
      window.addEventListener("keydown", onKey);
      document.body.appendChild(backdrop);

      async function refresh(force = false) {
        if (!workbenchOpen) return;
        // 轮询刷新时不要打断正在输入的表单
        if (!force && panel.querySelector("input:focus, select:focus, textarea:focus")) return;
        try {
          const data = await api("GET", "/status");
          render(data);
        } catch (err) {
          footerStatus.textContent = `状态获取失败：${err.message}`;
        }
      }
      async function run(fn, okMsg) {
        try {
          await fn();
          if (okMsg) toast(okMsg);
          await refresh(true);
        } catch (e) {
          toast(e.message, true);
        }
      }
      function render(data) {
        const g = data.gateway || {};
        const st = data.stats || {};
        const c = data.config || {};
        const wh = st.webhooks || {};
        const webhooks = Array.isArray(data.webhooks) ? data.webhooks : [];
        const recent = Array.isArray(data.recentMessages) ? data.recentMessages : [];
        footerStatus.textContent = g.bot?.username ? `机器人：${g.bot.username}` : g.running ? "正在连接网关…" : "未连接机器人";
        if (selectedMessageId) {
          const message = recent.find((m) => m.id === selectedMessageId);
          if (message) {
            renderMessageDetail(message);
            return;
          }
          selectedMessageId = null;
        }
        const connTitle = g.ready ? `已连接 · ${g.bot?.username || "QQ 机器人"}` : g.running ? "正在连接网关…" : "未连接";
        const connStrip = el(
          "div",
          { class: "qq-connection-strip" },
          el(
            "div",
            { class: "qq-connection-main" },
            el("span", { class: `qq-dot ${g.ready ? "ok" : g.running ? "warn" : ""}` }),
            el("span", { class: "qq-conn-title", text: connTitle }),
            el("span", { class: "qq-conn-meta", text: `接收 ${st.receivedCount || 0} · 转发成功 ${wh.delivered || 0} · 失败 ${wh.failed || 0}` })
          ),
          el(
            "div",
            { class: "qq-inline-actions" },
            g.running ? el("button", { class: "qq-btn small", type: "button", text: "断开", onclick: () => run(() => api("POST", "/disconnect"), "已断开连接") })
              : el("button", { class: "qq-btn small primary", type: "button", text: "连接机器人", onclick: () => run(() => api("POST", "/connect", {}), "已发起连接") }),
            el("button", { class: "qq-btn small", type: "button", text: "重连", onclick: () => run(() => api("POST", "/reconnect"), "正在重连") }),
            el("button", { class: "qq-btn small", type: "button", text: "设置", onclick: () => openSettingsSheet() })
          )
        );
        const statRow = el(
          "div",
          { class: "qq-stat-row" },
          el(
            "div",
            { class: "qq-stat-cell" },
            el("span", { class: "qq-stat-value", text: String(st.receivedCount || 0) }),
            el("span", { class: "qq-stat-label", text: "累计接收消息" })
          ),
          el(
            "div",
            { class: "qq-stat-cell" },
            el("span", { class: "qq-stat-value", text: `${wh.enabled || 0}/${wh.total || 0}` }),
            el("span", { class: "qq-stat-label", text: "启用 Webhook" })
          ),
          el(
            "div",
            { class: "qq-stat-cell" },
            el("span", { class: `qq-stat-value ${g.ready ? "qq-status-online" : "qq-status-offline"}`, text: g.ready ? "在线" : "离线" }),
            el("span", { class: "qq-stat-label", text: "网关状态" })
          )
        );

        const whNodes = [];
        if (addingWebhook) whNodes.push(buildWebhookForm());
        if (!webhooks.length) {
          whNodes.push(el(
            "div",
            { class: "qq-empty" },
            el("div", { text: "尚未配置 Webhook 转发目标" }),
            el("div", { class: "qq-muted", text: "点右上角「新增 Webhook」填入接收地址；QQ 收到任何消息后会 POST JSON 到该地址" })
          ));
        } else {
          for (const w of webhooks) whNodes.push(buildWebhookCard(w));
        }

        const msgNodes = [];
        if (!recent.length) {
          msgNodes.push(el(
            "div",
            { class: "qq-empty" },
            el("div", { text: "还没有收到 QQ 消息" }),
            el("div", { class: "qq-muted", text: "在 QQ 给机器人发私聊或在群里 @ 它，消息会出现在这里并转发给 Webhook" })
          ));
        } else {
          for (const m of recent.slice().reverse()) msgNodes.push(buildMessageCard(m));
        }

        mountChildren(
          body,
          connStrip,
          g.lastError ? el("div", { class: "qq-note", text: `最近错误：${g.lastError}`, style: "color: var(--qq-red)" }) : null,
          statRow,
          el(
            "div",
            { class: "qq-section-head" },
            el("h3", { text: "Webhook 转发" }),
            el("button", { class: "qq-btn small primary", type: "button", text: addingWebhook ? "收起" : "＋ 新增 Webhook", onclick: () => { addingWebhook = !addingWebhook; void refresh(true); } })
          ),
          el("div", { class: "qq-recent-list" }, ...whNodes),
          el(
            "div",
            { class: "qq-section-head" },
            el("h3", { text: "最近收到的消息" }),
            el("span", { class: "qq-muted", text: `最近 ${recent.length} 条 · 收件箱容量 ${c.maxInbox || 200} · 点击看详情/回复` })
          ),
          el("div", { class: "qq-recent-list" }, ...msgNodes),
          el(
            "div",
            { class: "qq-note" },
            el("div", { text: `运行环境：${c.sandbox ? "沙箱" : "正式"} · 转发超时 ${Math.round((c.webhookTimeoutMs || 10000) / 1000)}s · 重试 ${c.webhookRetries || 0} 次` }),
            el("div", { class: "qq-muted", text: "对外接口：POST /api/plugins/qq/hooks/send（text + targetKey/target 发送）、POST /api/plugins/qq/hooks/send-media（富媒体）、GET /api/plugins/qq/hooks/webhooks（转发目标列表）" }),
            el(
              "div",
              { class: "qq-link-row" },
              el("a", { href: "https://q.qq.com/#/apps", target: "_blank", rel: "noreferrer", text: "QQ 开放平台后台 ↗" }),
              el("a", { href: "https://q.qq.com/qqbot/openclaw/login.html", target: "_blank", rel: "noreferrer", text: "官方一键创建/绑定 ↗" })
            )
          )
        );
      }
      function buildWebhookForm() {
        const urlInput = el("input", { type: "text", placeholder: "https://example.com/qq-webhook" });
        const secretInput = el("input", { type: "password", placeholder: "可选：签名密钥，用于 X-QQ-Signature（HMAC-SHA256）" });
        const kindsSelect = el(
          "select",
          {},
          el("option", { value: "", text: "全部消息类型" }),
          el("option", { value: "group", text: "仅群聊" }),
          el("option", { value: "c2c", text: "仅私聊（C2C）" }),
          el("option", { value: "channel", text: "仅频道" }),
          el("option", { value: "dm-guild", text: "仅频道私信" })
        );
        const includeRawF = mkToggle("载荷包含 QQ 原始事件 raw", "打开后转发体里的 message.raw 携带 QQ 网关原始 dispatch 数据", false);
        const saveBtn = el("button", {
          class: "qq-btn small primary",
          type: "button",
          text: "保存 Webhook",
          onclick: async () => {
            try {
              const url = urlInput.value.trim();
              if (!url) {
                toast("请填写 Webhook 地址", true);
                return;
              }
              const kinds = kindsSelect.value ? [kindsSelect.value] : [];
              const secret = secretInput.value.trim();
              await api("POST", "/webhooks", {
                url,
                kinds,
                includeRaw: includeRawF.get(),
                ...secret ? { secret } : {}
              });
              addingWebhook = false;
              toast("Webhook 已保存");
              await refresh(true);
            } catch (e) {
              toast(e.message, true);
            }
          }
        });
        return el(
          "div",
          { class: "qq-recent-card" },
          el("div", { class: "qq-field" }, el("label", { text: "Webhook 地址（收到 QQ 消息时 POST JSON）" }), urlInput),
          el("div", { class: "qq-field" }, el("label", { text: "签名密钥（可选）" }), secretInput),
          el("div", { class: "qq-field" }, el("label", { text: "转发范围" }), kindsSelect),
          includeRawF.wrap,
          el("div", { class: "qq-inline-actions" }, saveBtn)
        );
      }
      function buildWebhookCard(w) {
        const stats = w.stats || {};
        return el(
          "div",
          { class: "qq-recent-card" },
          el(
            "div",
            { class: "qq-recent-card-top" },
            el(
              "div",
              { class: "qq-recent-card-title" },
              el("span", { class: `qq-tag${w.enabled ? "" : " muted"}`, text: w.enabled ? "启用" : "停用" }),
              el("span", { class: "qq-card-url", text: w.url })
            ),
            el("span", { class: "qq-recent-time", text: w.hasSecret ? "已签名" : "无签名" })
          ),
          el("div", { class: "qq-recent-msg" }, el("span", { class: "who", text: "范围：" }), `${kindsLabel(w.kinds)}${w.includeRaw ? " · 含 raw" : ""}`),
          el(
            "div",
            { class: "qq-recent-msg" },
            el("span", { class: "who", text: "投递：" }),
            `成功 ${stats.delivered || 0} · 失败 ${stats.failed || 0}${stats.lastDeliveryAt ? ` · 最近 ${fmtTime(stats.lastDeliveryAt)}` : ""}`
          ),
          stats.lastError ? el("div", { class: "qq-recent-msg", style: "color: var(--qq-red)", text: `最近错误：${stats.lastError}` }) : null,
          el(
            "div",
            { class: "qq-inline-actions", style: "margin-top:8px" },
            el("button", {
              class: "qq-btn small",
              type: "button",
              text: "发测试",
              onclick: async () => {
                try {
                  const res = await api("POST", "/webhook/test", { id: w.id });
                  if (res.delivered) toast(`测试已送达（HTTP ${res.httpStatus || 200}）`);
                  else toast(`测试投递失败：${res.error || "未知错误"}`, true);
                  await refresh(true);
                } catch (e) {
                  toast(e.message, true);
                }
              }
            }),
            el("button", {
              class: "qq-btn small",
              type: "button",
              text: w.enabled ? "停用" : "启用",
              onclick: () => run(() => api("POST", "/webhooks", { id: w.id, enabled: !w.enabled }), w.enabled ? "已停用" : "已启用")
            }),
            el("button", {
              class: "qq-btn small danger",
              type: "button",
              text: "删除",
              onclick: () => run(() => api("POST", "/webhooks/remove", { id: w.id }), "Webhook 已删除")
            })
          )
        );
      }
      function buildMessageCard(m) {
        const kindLabel = KIND_LABELS[m.kind] || m.kind || "消息";
        const open = () => {
          selectedMessageId = m.id;
          void refresh(true);
        };
        return el(
          "div",
          {
            class: "qq-recent-card",
            role: "button",
            tabindex: "0",
            onclick: open,
            onkeydown: (e) => {
              if (e.key === "Enter") open();
            }
          },
          el(
            "div",
            { class: "qq-recent-card-top" },
            el(
              "div",
              { class: "qq-recent-card-title" },
              el("span", { class: `qq-tag${m.kind === "c2c" ? "" : " blue"}`, text: kindLabel }),
              el("span", { text: m.author?.userOpenid ? shortId(m.author.userOpenid) : m.target?.targetKey || "QQ" })
            ),
            el("span", { class: "qq-recent-time", text: fmtTime(m.at) })
          ),
          el("div", { class: "qq-recent-msg" }, el("span", { class: "who", text: "内容：" }), m.text || (m.attachments?.length ? "（附件）" : "（空消息）"))
        );
      }
      function renderMessageDetail(m) {
        const replyInput = el("input", { type: "text", placeholder: "输入要回复到该 QQ 会话的文本…" });
        const targetKey = m.target?.targetKey || "";
        const canReply = Boolean(targetKey);
        const replyBtn = el("button", {
          class: "qq-btn small primary",
          type: "button",
          text: canReply ? "回复到 QQ" : "无法回复（缺少 targetKey）",
          onclick: async () => {
            try {
              const text = replyInput.value.trim();
              if (!text) {
                toast("回复内容不能为空", true);
                return;
              }
              const fresh = Date.now() - (m.at || 0) < 4 * 6e4;
              const payload = { targetKey, text, ...fresh && m.target?.msgId ? { msgId: m.target.msgId } : {} };
              await api("POST", "/send", payload);
              replyInput.value = "";
              toast("已发送到 QQ");
              await refresh(true);
            } catch (e) {
              toast(e.message, true);
            }
          }
        });
        if (!canReply) replyBtn.disabled = true;
        const copyBtn = el("button", {
          class: "qq-btn small",
          type: "button",
          text: "复制 targetKey",
          onclick: () => {
            if (!targetKey) {
              toast("该消息没有 targetKey", true);
              return;
            }
            void navigator.clipboard?.writeText(targetKey).then(() => toast("已复制 targetKey"));
          }
        });
        mountChildren(
          body,
          el(
            "div",
            { class: "qq-section-head", style: "margin-top:0" },
            el("button", { class: "qq-btn small", type: "button", text: "← 返回消息列表", onclick: () => { selectedMessageId = null; void refresh(true); } }),
            el("span", { class: "qq-muted", text: `消息 #${m.seq}` })
          ),
          el(
            "div",
            { class: "qq-detail-box" },
            el(
              "div",
              { class: "qq-kv" },
              el("span", { class: "k", text: "targetKey" }),
              el("span", { class: "v", text: targetKey || "-" }),
              el("span", { class: "k", text: "消息 ID" }),
              el("span", { class: "v", text: m.id || "-" }),
              el("span", { class: "k", text: "事件类型" }),
              el("span", { class: "v", text: m.type || "-" }),
              el("span", { class: "k", text: "发送者 openid" }),
              el("span", { class: "v", text: m.author?.userOpenid || "-" }),
              el("span", { class: "k", text: "时间" }),
              el("span", { class: "v", text: m.at ? new Date(m.at).toLocaleString() : "-" })
            ),
            copyBtn
          ),
          el(
            "div",
            { style: "margin-top:12px" },
            el("div", { class: "qq-muted", text: "消息正文" }),
            el("div", { class: "qq-bubble", text: m.text || "（空消息）", style: "margin-top:6px" })
          ),
          m.attachments?.length ? el("div", { class: "qq-muted", style: "margin-top:8px", text: `附件 ${m.attachments.length} 个（详见转发载荷 / raw）` }) : null,
          el("div", { class: "qq-section-head" }, el("h3", { text: "快捷回复" }), null),
          el("div", { class: "qq-field" }, replyInput),
          el("div", { class: "qq-inline-actions" }, replyBtn)
        );
      }
      function openSettingsSheet() {
        if (sheetOpen) return;
        sheetOpen = true;
        const sheetBackdrop = el("div", { class: "qq-workbench-backdrop qq-sheet-backdrop qq-root" });
        const sheet = el("div", { class: "qq-workbench qq-sheet", role: "dialog", "aria-modal": "true" });
        const closeSheet = () => {
          sheetOpen = false;
          sheetBackdrop.remove();
          if (sheetClose === closeSheet) sheetClose = null;
        };
        sheetClose = closeSheet;
        sheetBackdrop.addEventListener("click", (e) => {
          if (e.target === sheetBackdrop) closeSheet();
        });
        const sh = el(
          "div",
          { class: "qq-workbench-head" },
          el(
            "div",
            {},
            el("h2", { class: "qq-workbench-title", text: "服务设置" }),
            el("p", { class: "qq-workbench-subtitle", text: "凭证、连接与转发参数；保存后按提示重连生效" })
          ),
          el("button", { class: "qq-workbench-close", type: "button", text: "×", onclick: closeSheet })
        );
        const sb = el("div", { class: "qq-workbench-body" });
        const form = el("div", { class: "qq-sheet-form" });
        sb.appendChild(form);
        const mkInput = (label, type = "text", placeholder = "") => {
          const input = el("input", { type, placeholder });
          return { input, wrap: el("div", { class: "qq-field" }, el("label", { text: label }), input) };
        };
        const mkSelect = (label, options) => {
          const select = el("select", {});
          for (const [v, t] of options) select.appendChild(el("option", { value: v, text: t }));
          return { select, wrap: el("div", { class: "qq-field" }, el("label", { text: label }), select) };
        };
        const appIdF = mkInput("AppID", "text", "QQ 开放平台机器人的 AppID");
        const appSecretF = mkInput("AppSecret", "password", "留空表示保持原 Secret 不变");
        const sandboxF = mkSelect("运行环境", [["false", "正式环境（api.sgroup.qq.com）"], ["true", "沙箱环境（sandbox.api.sgroup.qq.com）"]]);
        const intentsF = mkInput("Intents（十进制位掩码）", "text", "默认 33554432（群 @ 与 C2C）；含频道消息可加 512(GUILD_MESSAGES) + 4096(DIRECT_MESSAGE)");
        const chunkCharsF = mkInput("单条文本分块长度", "text", "默认 3800");
        const chunkMaxF = mkInput("最多分块数", "text", "默认 6");
        const whTimeoutF = mkInput("Webhook 超时（毫秒）", "text", "默认 10000");
        const whRetriesF = mkInput("Webhook 失败重试次数", "text", "默认 2（0-5）");
        const maxInboxF = mkInput("收件箱容量（最近消息条数）", "text", "默认 200（10-5000）");
        const enabledF = mkToggle("启用 QQ 网关", "关闭后断开网关并停止自动重连", true);
        const section = (title, ...nodes) => {
          form.appendChild(el("div", { class: "qq-section-head" }, el("h3", { text: title }), null));
          for (const n of nodes) form.appendChild(n);
        };
        section("连接凭证", appIdF.wrap, appSecretF.wrap, sandboxF.wrap, enabledF.wrap, intentsF.wrap);
        section("转发与分块", whTimeoutF.wrap, whRetriesF.wrap, maxInboxF.wrap, chunkCharsF.wrap, chunkMaxF.wrap);
        form.appendChild(el("div", { class: "qq-note", text: "提示：修改 AppID / AppSecret / Intents 后请点击「保存并重连」使其生效。Intents 超出平台权限时网关会被 QQ 以 4014 拒绝。" }));
        let initialLoaded = false;
        const num = (input, fallback) => {
          const n = Number(input.value.trim());
          return Number.isFinite(n) ? n : fallback;
        };
        const populate = async () => {
          const data = await api("GET", "/status");
          const c = data.config || {};
          if (initialLoaded) return;
          initialLoaded = true;
          appIdF.input.value = c.appId || "";
          appSecretF.input.placeholder = c.appSecretSet ? `已配置（${c.appSecretPreview}）` : "AppSecret";
          sandboxF.select.value = String(Boolean(c.sandbox));
          enabledF.set(c.enabled !== false);
          intentsF.input.value = String(c.intents ?? 33554432);
          chunkCharsF.input.value = String(c.maxChunkChars ?? 3800);
          chunkMaxF.input.value = String(c.maxChunks ?? 6);
          whTimeoutF.input.value = String(c.webhookTimeoutMs ?? 10000);
          whRetriesF.input.value = String(c.webhookRetries ?? 2);
          maxInboxF.input.value = String(c.maxInbox ?? 200);
        };
        const collect = () => {
          const appSecret = appSecretF.input.value.trim();
          return {
            appId: appIdF.input.value.trim(),
            ...appSecret ? { appSecret } : {},
            sandbox: sandboxF.select.value === "true",
            enabled: enabledF.get(),
            intents: num(intentsF.input, 33554432),
            maxChunkChars: num(chunkCharsF.input, 3800),
            maxChunks: num(chunkMaxF.input, 6),
            webhookTimeoutMs: num(whTimeoutF.input, 10000),
            webhookRetries: num(whRetriesF.input, 2),
            maxInbox: num(maxInboxF.input, 200)
          };
        };
        const sf = el(
          "div",
          { class: "qq-workbench-footer" },
          el(
            "div",
            { class: "qq-inline-actions" },
            el("button", {
              class: "qq-btn",
              type: "button",
              text: "仅保存",
              onclick: async () => {
                try {
                  await api("PUT", "/config", collect());
                  appSecretF.input.value = "";
                  toast("配置已保存");
                } catch (e) {
                  toast(e.message, true);
                }
              }
            }),
            el("button", {
              class: "qq-btn primary",
              type: "button",
              text: "保存并重连",
              onclick: async () => {
                try {
                  const payload = collect();
                  await api("PUT", "/config", payload);
                  appSecretF.input.value = "";
                  await api("POST", payload.enabled ? "/reconnect" : "/disconnect", {});
                  toast(payload.enabled ? "已保存并重连" : "已保存并断开");
                  closeSheet();
                  await refresh(true);
                } catch (e) {
                  toast(e.message, true);
                }
              }
            })
          ),
          el("button", { class: "qq-btn", type: "button", text: "完成", onclick: closeSheet })
        );
        sheet.append(sh, sb, sf);
        sheetBackdrop.appendChild(sheet);
        document.body.appendChild(sheetBackdrop);
        populate().catch((e) => toast(`读取配置失败：${e.message}`, true));
      }

      void refresh(true);
      const timer = setInterval(() => void refresh(), 2500);
    }
    /** 绑定顶栏入口（⋯ 菜单行 / 移动端直显按钮）的状态点、WS 状态更新与点击打开工作台。 */
    function bindEntry(button, dot, dotBase) {
      let disposed = false;
      const apply = (g) => {
        button.classList.toggle("on", Boolean(g && g.ready));
        dot.className = `${dotBase}${g && g.ready ? " ok" : g && g.running ? " warn" : ""}`;
        button.title = g && g.ready ? `QQ 机器人 ${g.bot?.username || ""} 在线（点击打开工作台）` : "QQ 未连接（点击打开工作台）";
      };
      const update = async () => {
        try {
          const data = await api("GET", "/status");
          if (!disposed) apply(data.gateway || {});
        } catch {
        }
      };
      void update();
      const timer = setInterval(update, 6e3);
      const unsub = host.events?.on("status", (st) => {
        if (disposed || !st) return;
        apply(st);
      });
      const onClick = () => openWorkbench();
      button.addEventListener("click", onClick);
      return () => {
        disposed = true;
        clearInterval(timer);
        unsub?.();
        button.removeEventListener("click", onClick);
        button.remove();
      };
    }
    host.slots?.mount({
      slot: "topbar.menu",
      id: "qq-status-badge",
      align: "end",
      order: 40,
      title: "QQ 消息服务",
      mount(elHost) {
        // 桌面端入口：顶栏「更多」菜单里的一行（宿主点击菜单内任意位置会关闭菜单）。
        const row = document.createElement("button");
        row.type = "button";
        row.className = "dropdown-item qq-menu-row";
        row.setAttribute("aria-label", "打开 QQ 消息服务工作台");
        row.innerHTML = `<span class="di-main qq-menu-main">${QQ_ICON_SVG}<span>QQ 消息服务</span></span>`;
        const dot = el("span", { class: "qq-dot" });
        row.appendChild(dot);
        elHost.appendChild(row);
        return bindEntry(row, dot, "qq-dot");
      }
    });
    host.slots?.mount({
      slot: "topbar.primary",
      id: "qq-topbar-button",
      align: "end",
      order: 6,
      title: "QQ 消息服务",
      mount(elHost) {
        // 移动端入口：顶栏直显图标按钮（桌面端由 CSS 隐藏，入口在 ⋯ 菜单里）。
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "icon-btn qq-topbar-btn";
        btn.setAttribute("aria-label", "QQ 消息服务");
        btn.innerHTML = QQ_ICON_SVG;
        const dot = el("span", { class: "qq-topbar-dot" });
        btn.appendChild(dot);
        elHost.appendChild(btn);
        return bindEntry(btn, dot, "qq-topbar-dot");
      }
    });
    host.commands?.registerSlash({
      name: "qq-send",
      description: "通过 QQ 消息服务发送消息（示例：/qq-send group:xxx 文本）",
      hint: "<group:openid|c2c:openid> <文本>",
      run({ args }) {
        const m = args.match(/^(\S+)\s+([\s\S]+)$/);
        if (!m) return "用法：/qq-send group:<group_openid> 文本（或 c2c:<user_openid>）";
        const [, to, text] = m;
        api("POST", "/send", { targetKey: to, text }).then(() => host.ui?.notify("QQ 消息已发送", "info")).catch((err) => host.ui?.notify(`QQ 发送失败：${err.message}`, "error"));
        return `已向 ${to} 投递 QQ 消息…`;
      }
    });
  }
};
