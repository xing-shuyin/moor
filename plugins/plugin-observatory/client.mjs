export default {
  activate(host) {
    host.slots.mount({
      slot: "settings.panel",
      id: "plugin-observatory-panel",
      title: "Plugin Observatory",
      mount(el) {
        el.innerHTML = "";
        const box = document.createElement("div");
        box.style.cssText = "padding:12px;color:var(--text,#ddd);font-size:13px";
        box.innerHTML = `<div style="display:flex;gap:8px;margin-bottom:10px"><button type="button" class="btn small primary" data-act="refresh">刷新观测快照</button><a class="btn small" href="/api/plugins/runtime/diagnostics" download>导出诊断包 (.json)</a></div><pre data-pre style="white-space:pre-wrap;background:var(--bg-elev,#18181d);border:1px solid var(--border,#333);padding:12px;border-radius:8px;max-height:480px;overflow:auto">加载中…</pre>`;
        const pre = box.querySelector("pre");
        const load = async () => {
          try {
            const [self, global, ownHealth] = await Promise.all([
              host.http.fetch("/overview"),
              fetch("/api/plugins/runtime/introspect").then((r) => r.json()),
              fetch("/api/plugins/plugin-observatory/health").then((r) => r.json()),
            ]);
            pre.textContent = JSON.stringify({ globalRuntime: global.telemetry ?? {}, capabilities: global.capabilities ?? [], globalJobs: global.jobs ?? [], selfHealth: ownHealth.health ?? [], self }, null, 2);
          } catch (err) {
            pre.textContent = "加载失败：" + (err instanceof Error ? err.message : String(err));
          }
        };
        box.querySelector("button").onclick = () => void load();
        el.appendChild(box);
        void load();
        return () => { el.innerHTML = ""; };
      },
    });
  },
};
