export default {
  activate(host) {
    host.ui.injectStyle(`
      .pg-panel { font-family: inherit; padding: 12px; color: var(--text, #ddd); max-width: 860px; }
      .pg-card { border: 1px solid var(--border, #333); border-radius: 10px; padding: 12px; margin-bottom: 12px; background: var(--bg-elev, #1c1c22); }
      .pg-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin: 6px 0; }
      .pg-pre { white-space: pre-wrap; font-size: 12px; max-height: 220px; overflow: auto; background: var(--bg, #121216); padding: 8px; border-radius: 6px; }
      .pg-badge { padding: 2px 8px; border-radius: 99px; font-size: 11px; border: 1px solid var(--border, #444); }
    `);

    const mountView = (el) => {
      el.innerHTML = "";
      const root = document.createElement("div");
      root.className = "pg-panel";
      root.innerHTML = `<div class="pg-card"><strong>Policy Guardian · 策略审批与审计</strong><div class="pg-row" style="margin-top:8px"><button type="button" class="btn small primary" data-act="refresh">刷新状态与日志</button><button type="button" class="btn small" data-act="test">测试脱敏</button></div><div data-box="content" class="pg-pre">加载中…</div></div>`;
      const box = root.querySelector('[data-box="content"]');
      const load = async () => {
        try {
          const state = await host.http.fetch("/state");
          const lines = state.audit.map((a) => `[${new Date(a.createdAt).toLocaleTimeString()}] ${a.kind} — ${a.summary}`);
          box.textContent = `规则 ${state.rules.length} 条：\n` + state.rules.map((r) => `  - [${r.effect}] ${(r.tools || ["*"]).join(",")} ${JSON.stringify(r.argsMatch || {})} (${r.reason || ""})`).join("\n") + `\n\n最近审计（${state.audit.length}）：\n` + (lines.join("\n") || "  暂无记录");
        } catch (err) {
          box.textContent = "加载失败：" + (err instanceof Error ? err.message : String(err));
        }
      };
      root.addEventListener("click", async (ev) => {
        const btn = ev.target.closest("button");
        if (!btn) return;
        if (btn.dataset.act === "refresh") void load();
        if (btn.dataset.act === "test") {
          const r = await host.http.fetch("/test-redact", { method: "POST", body: { text: "Authorization: Bearer sk-1234567890abcdefghijklmn password=hello" } });
          host.ui.notify("脱敏结果：" + r.redacted, "info");
        }
      });
      el.appendChild(root);
      void load();
      return () => { el.innerHTML = ""; };
    };

    host.slots.mount({ slot: "settings.panel", id: "policy-guardian-panel", title: "Policy Guardian", mount: mountView });
    host.slots.mount({
      slot: "topbar.menu", id: "policy-guardian-menu", align: "end", title: "Policy Guardian",
      mount(el) {
        const b = document.createElement("button");
        b.className = "btn small";
        b.textContent = "Policy";
        b.title = "查看策略与审计日志";
        b.onclick = () => host.ui.modal({ title: "Policy Guardian 审计", body: (() => {
          const wrap = document.createElement("div");
          mountView(wrap);
          return wrap;
        })() });
        el.appendChild(b);
        return () => b.remove();
      },
    });
  },
};
