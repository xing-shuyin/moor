// Pure JavaScript QQ plugin client entry — plain browser ESM, NO build step required.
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

/* 底栏徽标：与参考插件一致的胶囊图标按钮 */
.qq-badge { display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 18px; line-height: 18px; margin: 0; padding: 0 5px; border: 0; border-radius: 4px; background: transparent; color: inherit; cursor: pointer; font: inherit; font-size: inherit; vertical-align: middle; box-sizing: border-box; transition: background .12s ease, color .12s ease; }
.qq-badge:hover { background: var(--qq-bg-sunken); color: var(--text, var(--qq-text)); }
.qq-badge.on { color: var(--green, var(--qq-accent)); }
.qq-badge svg { width: 13px; height: 13px; display: block; flex: none; }
.qq-badge .qq-dot { width: 5px; height: 5px; box-shadow: none; }
.qq-badge .qq-dot.ok { background: var(--green, var(--qq-accent)); }
.qq-badge .qq-dot.warn { background: var(--amber, #fbbf24); }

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

.qq-connection-strip { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-top: 14px; padding: 11px 14px; border-radius: 10px; background: var(--qq-accent-soft); }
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

/* 最近会话卡片列表 */
.qq-recent-list { display: flex; flex-direction: column; gap: 8px; }
.qq-recent-card { padding: 12px 14px; border-radius: 12px; background: var(--qq-bg-sunken); border: 1px solid transparent; cursor: pointer; transition: background .15s ease, border-color .15s ease; }
.qq-recent-card:hover { background: var(--qq-bg-surface); border-color: var(--qq-border-subtle); }
.qq-recent-card-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.qq-recent-card-title { font-size: 13px; font-weight: 600; color: var(--qq-text); display: flex; align-items: center; gap: 7px; min-width: 0; }
.qq-tag { display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 999px; font-size: 10px; font-weight: 500; background: var(--qq-accent-soft); color: var(--qq-accent); }
.qq-tag.muted { background: var(--qq-bg-sunken); color: var(--qq-text-muted); }
.qq-tag.blue { background: rgba(96,165,250,.14); color: var(--info-blue, #60a5fa); }
.qq-recent-time { font-size: 11px; color: var(--qq-text-faint); flex-shrink: 0; }
.qq-recent-msg { margin-top: 6px; font-size: 12px; color: var(--qq-text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.qq-recent-msg .who { color: var(--qq-text-faint); margin-right: 6px; }
.qq-empty { padding: 32px 16px; text-align: center; border-radius: 12px; background: var(--qq-bg-sunken); color: var(--qq-text-muted); font-size: 12px; line-height: 1.8; }

/* 会话详情 */
.qq-detail-box { border-radius: 12px; background: var(--qq-bg-sunken); padding: 14px; margin-top: 14px; display: flex; flex-direction: column; gap: 10px; }
.qq-kv { display: grid; grid-template-columns: 96px 1fr; gap: 8px 12px; font-size: 12px; }
.qq-kv .k { color: var(--qq-text-faint); }
.qq-kv .v { color: var(--qq-text); word-break: break-all; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; }
.qq-bubble { border-radius: 10px; background: var(--qq-bg-surface); padding: 10px 12px; font-size: 12px; line-height: 1.6; color: var(--qq-text); white-space: pre-wrap; word-break: break-word; }

/* 底部设置抽屉（参考原版 sheet：底部滑入、内部独立滚动） */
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
.qq-divider { height: 1px; background: var(--qq-border-subtle); margin: 10px 0 6px; }
.qq-note { border-radius: 10px; background: var(--qq-accent-soft); color: var(--qq-text-muted); padding: 11px 13px; font-size: 12px; line-height: 1.6; margin-top: 12px; }
.qq-link-row { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 8px; }
.qq-link-row a { color: var(--qq-accent); text-decoration: none; font-size: 12px; }
.qq-link-row a:hover { text-decoration: underline; }
.qq-toast { position: fixed; bottom: 54px; left: 50%; transform: translateX(-50%); z-index: 10020; padding: 9px 16px; border-radius: 999px; background: var(--bg-elev2, #242830); color: var(--qq-text); font-size: 12px; box-shadow: 0 8px 24px rgba(0,0,0,.35), 0 0 0 1px var(--qq-border-subtle); }
.qq-toast.err { color: var(--qq-red); }

@media (max-width: 640px) {
  .qq-workbench-head, .qq-workbench-body, .qq-workbench-footer { padding-left: 16px; padding-right: 16px; }
  .qq-stat-value { font-size: 16px; }
  .qq-kv { grid-template-columns: 80px 1fr; }
}
`;
var QQ_ICON_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3c-3.9 0-6.6 2.7-6.6 6.7 0 1.9.6 3.6 1.5 4.9L5 19.5c-.3.7.2 1.4.9 1.2l2.8-.9c1 .4 2.1.6 3.3.6s2.3-.2 3.3-.6l2.8.9c.7.2 1.2-.5.9-1.2l-1.9-4.9c.9-1.3 1.5-3 1.5-4.9C18.6 5.7 15.9 3 12 3Z"/><circle cx="9.5" cy="10.5" r=".7" fill="currentColor"/><circle cx="14.5" cy="10.5" r=".7" fill="currentColor"/></svg>`;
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

export default {
  activate(host) {
    const styleDispose = host.ui?.injectStyle(CSS);
    host.effect(() => {
      styleDispose?.();
    });
    let workbenchOpen = false;
    let sheetOpen = false;
    function toast(msg, isErr = false) {
      const node = el("div", { class: `qq-toast${isErr ? " err" : ""}`, text: msg });
      document.body.appendChild(node);
      setTimeout(() => node.remove(), 2600);
    }
    function openWorkbench() {
      if (workbenchOpen) return;
      workbenchOpen = true;
      let sheetClose = null;
      const backdrop = el("div", { class: "qq-workbench-backdrop qq-root" });
      const panel = el("div", { class: "qq-workbench", role: "dialog", "aria-modal": "true" });
      backdrop.appendChild(panel);
      const subtitle = el("p", { class: "qq-workbench-subtitle", text: "QQ 机器人已连接 Keel 会话 · 群聊 / 私聊收发桥接" });
      const closeBtn = el("button", { class: "qq-workbench-close", type: "button", title: "关闭 (Esc)", text: "×" });
      const head = el(
        "div",
        { class: "qq-workbench-head" },
        el(
          "div",
          {},
          el("h2", { class: "qq-workbench-title", text: "QQ 机器人工作台" }),
          subtitle
        ),
        closeBtn
      );
      const body = el("div", { class: "qq-workbench-body" });
      const footerStatus = el("span", { class: "qq-muted", text: "" });
      const settingsBtn = el("button", { class: "qq-btn", type: "button", text: "⚙ 设置" });
      const footerActions = el(
        "div",
        { class: "qq-workbench-footer-actions" },
        el("button", { class: "qq-btn small", type: "button", text: "刷新", onclick: () => void refresh() }),
        settingsBtn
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
      };
      closeBtn.addEventListener("click", close);
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) close();
      });
      window.addEventListener("keydown", onKey);
      document.body.appendChild(backdrop);
      let selectedScope = null;
      async function refresh() {
        if (!workbenchOpen) return;
        try {
          const data = await api("GET", "/status");
          renderWorkbench(data);
        } catch (err) {
          footerStatus.textContent = `状态获取失败：${err.message}`;
        }
      }
      function renderWorkbench(data) {
        const g = data.gateway || {};
        const st = data.stats || {};
        const c = data.config || {};
        const recent = Array.isArray(data.recentChats) ? data.recentChats : [];
        const mappings = data.bridge?.mappings || {};
        footerStatus.textContent = g.bot?.username ? `当前机器人：${g.bot.username}` : "未连接机器人";
        if (selectedScope) {
          renderDetail(selectedScope, data);
          return;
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
            el("span", { class: "qq-conn-meta", text: `累计回复 ${st.sentCount || 0} · 接收 ${st.recvCount || 0}` })
          ),
          el(
            "div",
            { class: "qq-inline-actions" },
            g.running ? el("button", { class: "qq-btn small", type: "button", text: "断开", onclick: async () => {
              await run(() => api("POST", "/disconnect"), "已断开连接");
            } }) : el("button", { class: "qq-btn small primary", type: "button", text: "连接机器人", onclick: async () => {
              await run(() => api("POST", "/connect", {}), "已发起连接");
            } }),
            el("button", { class: "qq-btn small", type: "button", text: "重连", onclick: async () => {
              await run(() => api("POST", "/reconnect"), "正在重连");
            } }),
            el("button", { class: "qq-btn small", type: "button", text: "设置", onclick: openSettingsSheet })
          )
        );
        const statRow = el(
          "div",
          { class: "qq-stat-row" },
          el(
            "div",
            { class: "qq-stat-cell" },
            el("span", { class: "qq-stat-value", text: String(Object.keys(mappings).length) }),
            el("span", { class: "qq-stat-label", text: "绑定会话" })
          ),
          el(
            "div",
            { class: "qq-stat-cell" },
            el("span", { class: "qq-stat-value", text: String(st.sentCount || 0) }),
            el("span", { class: "qq-stat-label", text: "累计回复" })
          ),
          el(
            "div",
            { class: "qq-stat-cell" },
            el("span", { class: `qq-stat-value ${g.ready ? "qq-status-online" : "qq-status-offline"}`, text: g.ready ? "在线" : "离线" }),
            el("span", { class: "qq-stat-label", text: "网关状态" })
          )
        );
        const items = [];
        if (!recent.length) {
          const mapKeys = Object.keys(mappings);
          if (mapKeys.length) {
            for (const k of mapKeys) {
              items.push(buildRecentCard({
                scopeKey: k,
                authorLabel: k.startsWith("c2c:") ? "QQ 单聊" : "QQ 群聊",
                lastUserText: `已绑定 Keel 会话 ${shortId(mappings[k])}`,
                lastAssistantText: "",
                updatedAt: 0
              }));
            }
          } else {
            items.push(el(
              "div",
              { class: "qq-empty" },
              el("div", { text: "暂无最近对话" }),
              el("div", { class: "qq-muted", text: "去 QQ 给机器人发条私聊消息，或在群里 @ 它，对话就会出现在这里" })
            ));
          }
        } else {
          for (const item of recent) items.push(buildRecentCard(item));
        }
        mountChildren(
          body,
          connStrip,
          g.lastError ? el("div", { class: "qq-note", text: `最近错误：${g.lastError}`, style: "color: var(--qq-red)" }) : null,
          statRow,
          el(
            "div",
            { class: "qq-section-head" },
            el("h3", { text: "最近对话" }),
            el("span", { class: "qq-muted", text: `${recent.length} 个对话 · 点击查看详情` })
          ),
          el("div", { class: "qq-recent-list" }, ...items),
          el(
            "div",
            { class: "qq-note" },
            el("div", { text: `运行环境：${c.sandbox ? "沙箱" : "正式"} · 会话映射：${c.sessionScope || "chat"} · 群策略：${c.groupPolicy || "open"} · 私聊策略：${c.dmPolicy || "open"}` }),
            el(
              "div",
              { class: "qq-link-row" },
              el("a", { href: "https://q.qq.com/#/apps", target: "_blank", rel: "noreferrer", text: "QQ 开放平台后台 ↗" }),
              el("a", { href: "https://q.qq.com/qqbot/openclaw/login.html", target: "_blank", rel: "noreferrer", text: "官方一键创建/绑定 ↗" })
            )
          )
        );
      }
      function buildRecentCard(item) {
        const tagText = item.scopeKey.startsWith("c2c:") || item.authorLabel?.includes("单聊") ? "私聊" : "群聊";
        return el(
          "div",
          {
            class: "qq-recent-card",
            role: "button",
            tabindex: "0",
            onclick: () => {
              selectedScope = item.scopeKey;
              void refresh();
            },
            onkeydown: (e) => {
              if (e.key === "Enter") {
                selectedScope = item.scopeKey;
                void refresh();
              }
            }
          },
          el(
            "div",
            { class: "qq-recent-card-top" },
            el(
              "div",
              { class: "qq-recent-card-title" },
              el("span", { class: `qq-tag${tagText === "私聊" ? "" : " blue"}`, text: tagText }),
              el("span", { text: item.authorLabel || "QQ 对话" })
            ),
            el("span", { class: "qq-recent-time", text: item.updatedAt ? fmtTime(item.updatedAt) : "" })
          ),
          el(
            "div",
            { class: "qq-recent-msg" },
            el("span", { class: "who", text: "对方：" }),
            item.lastUserText || "（附件）"
          ),
          item.lastAssistantText ? el(
            "div",
            { class: "qq-recent-msg" },
            el("span", { class: "who", text: "机器人：" }),
            item.lastAssistantText
          ) : null
        );
      }
      function renderDetail(scopeKey, data) {
        const recent = Array.isArray(data.recentChats) ? data.recentChats : [];
        const item = recent.find((r) => r.scopeKey === scopeKey);
        const mappings = data.bridge?.mappings || {};
        const convId = mappings[scopeKey] || item?.conversationId || "尚未创建";
        const copyBtn = el("button", {
          class: "qq-btn small",
          type: "button",
          text: "复制会话 ID",
          onclick: () => {
            if (convId === "尚未创建") {
              toast("该对话尚未创建 Keel 会话", true);
              return;
            }
            void navigator.clipboard?.writeText(convId).then(() => toast("已复制 Keel 会话 ID"));
          }
        });
        const resetBtn = el("button", {
          class: "qq-btn small danger",
          type: "button",
          text: "解除会话绑定",
          onclick: async () => {
            try {
              const target = item && item.scopeKey;
              void target;
              showInlineError("");
              toast("可在 QQ 对话中发送 /new 重置会话，或点击左侧会话 ID 手动处理");
            } catch (e) {
              toast(e.message, true);
            }
          }
        });
        const errBox = el("div", { class: "qq-note", text: "" });
        errBox.style.display = "none";
        function showInlineError(text) {
          errBox.textContent = text;
          errBox.style.display = text ? "" : "none";
        }
        const testIn = el("input", { type: "text", value: "", placeholder: "输入要向该 QQ 对话主动发送的消息…" });
        const sendBtn = el("button", {
          class: "qq-btn small primary",
          type: "button",
          text: "发送到 QQ",
          onclick: async () => {
            try {
              const [kind, openid] = scopeKey.split(":");
              const target = kind === "group" ? { groupOpenid: openid } : kind === "c2c" ? { userOpenid: openid } : { channelId: openid };
              await api("POST", "/send", { target, text: testIn.value.trim() || "测试消息来自 Keel QQ 工作台" });
              showInlineError("");
              toast("测试消息已发送到 QQ");
              testIn.value = "";
            } catch (e) {
              showInlineError(e.message);
            }
          }
        });
        mountChildren(
          body,
          el(
            "div",
            { class: "qq-section-head", style: "margin-top:0" },
            el("button", { class: "qq-btn small", type: "button", text: "← 返回列表", onclick: () => {
              selectedScope = null;
              void refresh();
            } }),
            el("span", { class: "qq-muted", text: item?.authorLabel || scopeKey })
          ),
          el(
            "div",
            { class: "qq-detail-box" },
            el(
              "div",
              { class: "qq-kv" },
              el("span", { class: "k", text: "对话标识" }),
              el("span", { class: "v", text: scopeKey }),
              el("span", { class: "k", text: "Keel 会话" }),
              el("span", { class: "v", text: convId }),
              el("span", { class: "k", text: "最近活跃" }),
              el("span", { class: "v", text: item?.updatedAt ? fmtTime(item.updatedAt) : "-" })
            ),
            copyBtn
          ),
          item?.lastUserText ? el(
            "div",
            { style: "margin-top:14px" },
            el("div", { class: "qq-muted", text: "最近一条对方消息" }),
            el("div", { class: "qq-bubble", text: item.lastUserText, style: "margin-top:6px" })
          ) : null,
          item?.lastAssistantText ? el(
            "div",
            { style: "margin-top:12px" },
            el("div", { class: "qq-muted", text: "机器人最近回复" }),
            el("div", { class: "qq-bubble", text: item.lastAssistantText, style: "margin-top:6px" })
          ) : null,
          el("div", { class: "qq-section-head" }, el("h3", { text: "主动发送测试消息" }), null),
          el("div", { class: "qq-field" }, testIn),
          el("div", { class: "qq-inline-actions" }, sendBtn, resetBtn),
          errBox
        );
      }
      async function run(fn, okMsg) {
        try {
          await fn();
          toast(okMsg);
          await refresh();
        } catch (e) {
          toast(e.message, true);
        }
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
            el("h2", { class: "qq-workbench-title", text: "机器人设置" }),
            el("p", { class: "qq-workbench-subtitle", text: "凭证、连接与消息路由配置；保存后按提示重连生效" })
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
        const mkToggle = (title, desc, initial) => {
          let value = initial;
          const btn = el("button", { class: "qq-switch", type: "button", role: "switch", "aria-checked": String(value) });
          btn.addEventListener("click", () => {
            value = !value;
            btn.setAttribute("aria-checked", String(value));
          });
          return { get: () => value, wrap: el("div", { class: "qq-toggle-row" }, el("div", { class: "qq-toggle-copy" }, el("div", { class: "qq-toggle-title", text: title }), el("div", { class: "qq-toggle-desc", text: desc })), btn) };
        };
        const appIdF = mkInput("AppID", "text", "QQ 开放平台机器人的 AppID");
        const appSecretF = mkInput("AppSecret", "password", "留空表示保持原 Secret 不变");
        const sandboxF = mkSelect("运行环境", [["false", "正式环境（api.sgroup.qq.com）"], ["true", "沙箱环境（sandbox.api.sgroup.qq.com）"]]);
        const groupPolicyF = mkSelect("群聊接收策略", [
          ["open", "open — 响应所有已加入的群"],
          ["allowlist", "allowlist — 仅响应白名单群"],
          ["denylist", "denylist — 响应黑名单以外的群"],
          ["disabled", "disabled — 禁用群聊"]
        ]);
        const groupListF = mkInput("群名单（group_openid）", "text", "多个用逗号分隔，配合 allowlist / denylist 使用");
        const dmPolicyF = mkSelect("私聊接收策略", [
          ["open", "open — 开放私聊"],
          ["allowlist", "allowlist — 仅白名单用户"],
          ["disabled", "disabled — 禁用私聊"]
        ]);
        const dmListF = mkInput("私聊白名单（user_openid）", "text", "多个用逗号分隔，仅在私聊策略为 allowlist 时生效");
        const scopeF = mkSelect("会话映射方式", [
          ["chat", "chat — 按 QQ 会话隔离 Keel 会话（推荐）"],
          ["sender", "sender — 按发言者隔离"],
          ["channel", "channel — 整个群/频道共享一个 Keel 会话"]
        ]);
        const prefixF = mkInput("非 @ 群消息触发前缀", "text", "默认 !（仅群非 @ 全量消息需要）");
        const ackF = mkInput("收到消息即时回复提示", "text", "可选，例如「收到，思考中…」；留空则不发送");
        const wsPathF = mkInput("Keel 工作区路径", "text", "可选，默认取 Keel 第一个工作区");
        const keelBaseF = mkInput("Keel 服务地址", "text", `默认取当前页面地址（${window.location.origin}）`);
        const enabledF = mkToggle("启用 QQ 桥接", "关闭后断开网关并停止自动重连", true);
        const ackHintEnabledF = mkToggle("收到消息提示开关", "与「收到消息即时回复提示」配合使用", true);
        const section = (title, ...nodes) => {
          form.appendChild(el("div", { class: "qq-section-head" }, el("h3", { text: title }), null));
          for (const n of nodes) form.appendChild(n);
        };
        section("连接凭证", appIdF.wrap, appSecretF.wrap, sandboxF.wrap, enabledF.wrap);
        section("接收策略", groupPolicyF.wrap, groupListF.wrap, dmPolicyF.wrap, dmListF.wrap);
        section("会话与提示", scopeF.wrap, prefixF.wrap, ackF.wrap, ackHintEnabledF.wrap, wsPathF.wrap, keelBaseF.wrap);
        form.appendChild(el("div", { class: "qq-note", text: "提示：修改 AppID / AppSecret / Intents 后请点击「保存并重连」使其生效。切换环境（沙箱/正式）也建议重连。" }));
        let initialLoaded = false;
        const populate = async () => {
          const data = await api("GET", "/status");
          const c = data.config || {};
          if (initialLoaded) return;
          initialLoaded = true;
          appIdF.input.value = c.appId || "";
          appSecretF.input.placeholder = c.appSecretSet ? `已配置（${c.appSecretPreview}）` : "AppSecret";
          sandboxF.select.value = String(Boolean(c.sandbox));
          groupPolicyF.select.value = c.groupPolicy || "open";
          groupListF.input.value = (c.groupAllowlist || []).join(", ");
          dmPolicyF.select.value = c.dmPolicy || "open";
          dmListF.input.value = (c.dmAllowlist || []).join(", ");
          scopeF.select.value = c.sessionScope || "chat";
          prefixF.input.value = c.commandPrefix || "!";
          ackF.input.value = c.ackMessage || "";
          wsPathF.input.value = c.workspacePath || "";
          keelBaseF.input.value = c.httpBaseUrl || window.location.origin;
          if (!c.ackMessage) ackHintEnabledF.wrap.style.display = "none";
        };
        const collect = () => {
          const appSecret = appSecretF.input.value.trim();
          const ackOn = ackHintEnabledF.get();
          return {
            appId: appIdF.input.value.trim(),
            ...appSecret ? { appSecret } : {},
            sandbox: sandboxF.select.value === "true",
            enabled: enabledF.get(),
            groupPolicy: groupPolicyF.select.value,
            groupAllowlist: groupListF.input.value.split(/[,，\s]+/).filter(Boolean),
            groupDenylist: groupListF.input.value.split(/[,，\s]+/).filter(Boolean),
            dmPolicy: dmPolicyF.select.value,
            dmAllowlist: dmListF.input.value.split(/[,，\s]+/).filter(Boolean),
            sessionScope: scopeF.select.value,
            commandPrefix: prefixF.input.value,
            ackMessage: ackOn ? ackF.input.value.trim() : "",
            workspacePath: wsPathF.input.value.trim(),
            httpBaseUrl: keelBaseF.input.value.trim() || window.location.origin
          };
        };
        const saveOnly = async () => {
          await api("PUT", "/config", collect());
          appSecretF.input.value = "";
          toast("配置已保存");
        };
        const saveAndReconnect = async () => {
          const payload = collect();
          await api("PUT", "/config", payload);
          appSecretF.input.value = "";
          await api("POST", payload.enabled ? "/reconnect" : "/disconnect", payload.enabled ? {} : {});
          toast(payload.enabled ? "已保存并重连" : "已保存并断开");
          closeSheet();
          await refresh();
        };
        const sf = el(
          "div",
          { class: "qq-workbench-footer" },
          el(
            "div",
            { class: "qq-inline-actions" },
            el("button", { class: "qq-btn", type: "button", text: "仅保存", onclick: async () => {
              try {
                await saveOnly();
              } catch (e) {
                toast(e.message, true);
              }
            } }),
            el("button", { class: "qq-btn primary", type: "button", text: "保存并重连", onclick: async () => {
              try {
                await saveAndReconnect();
              } catch (e) {
                toast(e.message, true);
              }
            } })
          ),
          el("button", { class: "qq-btn", type: "button", text: "完成", onclick: closeSheet })
        );
        sheet.append(sh, sb, sf);
        sheetBackdrop.appendChild(sheet);
        document.body.appendChild(sheetBackdrop);
        populate().catch((e) => toast(`读取配置失败：${e.message}`, true));
      }
      settingsBtn.addEventListener("click", openSettingsSheet);
      void refresh();
      const timer = setInterval(refresh, 2500);
    }
    host.slots?.mount({
      slot: "bottombar",
      id: "qq-status-badge",
      align: "end",
      order: 40,
      title: "QQ 机器人",
      mount(elHost) {
        const badge = document.createElement("button");
        badge.type = "button";
        badge.className = "qq-badge";
        badge.title = "QQ 机器人工作台";
        badge.setAttribute("aria-label", "打开 QQ 机器人工作台");
        badge.innerHTML = QQ_ICON_SVG;
        const dot = el("span", { class: "qq-dot" });
        badge.appendChild(dot);
        elHost.appendChild(badge);
        let disposed = false;
        const update = async () => {
          try {
            const data = await api("GET", "/status");
            if (disposed) return;
            const g = data.gateway || {};
            badge.classList.toggle("on", Boolean(g.ready));
            dot.className = `qq-dot ${g.ready ? "ok" : g.running ? "warn" : ""}`;
            badge.title = g.ready ? `QQ 机器人 ${g.bot?.username || ""} 在线（点击打开工作台）` : "QQ 机器人未连接（点击打开工作台）";
          } catch {
          }
        };
        void update();
        const timer = setInterval(update, 6e3);
        const unsub = host.events?.on("status", (st) => {
          if (disposed || !st) return;
          badge.classList.toggle("on", Boolean(st.ready));
          dot.className = `qq-dot ${st.ready ? "ok" : st.running ? "warn" : ""}`;
        });
        const onClick = () => openWorkbench();
        badge.addEventListener("click", onClick);
        return () => {
          disposed = true;
          clearInterval(timer);
          unsub?.();
          badge.removeEventListener("click", onClick);
          badge.remove();
        };
      }
    });
    host.commands?.registerSlash({
      name: "qq-send",
      description: "通过 QQ 插件发送消息（示例：/qq-send group:xxx 文本）",
      hint: "<group:openid|c2c:openid> <文本>",
      run({ args }) {
        const m = args.match(/^(\S+)\s+([\s\S]+)$/);
        if (!m) return "用法：/qq-send group:<group_openid> 文本（或 c2c:<user_openid>）";
        const [, to, text] = m;
        const target = to.startsWith("c2c:") ? { userOpenid: to.slice(4) } : { groupOpenid: to.replace(/^group:/, "") };
        api("POST", "/send", { target, text }).then(() => host.ui?.notify("QQ 消息已发送", "info")).catch((err) => host.ui?.notify(`QQ 发送失败：${err.message}`, "error"));
        return `已向 ${to} 投递 QQ 消息…`;
      }
    });
  }
};
