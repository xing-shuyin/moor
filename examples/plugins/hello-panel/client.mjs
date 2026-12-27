// packages/plugin-sdk/src/index.ts
function defineClientPlugin(def) {
  return typeof def === "function" ? { activate: def } : def;
}

// examples/plugins/hello-panel/src/client.ts
var client_default = defineClientPlugin({
  activate(host) {
    host.ui?.notify(`Hello Panel \u5DF2\u6FC0\u6D3B\uFF08epoch ${host.epoch}\uFF09`, "info");
    host.ui?.injectStyle(`
			.hello-panel-badge {
				font-size: 11px;
				padding: 2px 7px;
				border-radius: 999px;
				background: var(--accent-soft, rgba(52, 211, 153, 0.15));
				color: var(--accent, #34d399);
				cursor: pointer;
				user-select: none;
			}
		`);
    host.slots?.mount({
      slot: "bottombar",
      id: "hello-badge",
      align: "end",
      order: 50,
      title: "Hello Panel",
      mount(el) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "hello-panel-badge";
        btn.textContent = "Hello Plugin";
        btn.title = "\u70B9\u51FB\u67E5\u770B\u63D2\u4EF6\u4E8B\u4EF6\u65E5\u5FD7\uFF08\u6765\u81EA\u5BBF\u4E3B bottombar \u63D2\u69FD\uFF09";
        let count = 0;
        const unsub = host.events?.on("tick", () => {
          count += 1;
          btn.textContent = `Hello Plugin (${count})`;
        });
        btn.addEventListener("click", () => {
          host.ui?.notify("Hello from Hello Panel slot!", "info");
        });
        el.appendChild(btn);
        return () => {
          unsub?.();
          btn.remove();
        };
      }
    });
    host.commands?.registerSlash({
      name: "panel-ping",
      description: "Ping the Hello Panel example plugin",
      hint: "[text]",
      run({ args }) {
        return `panel-pong: ${args || "hello"}`;
      }
    });
  }
});
export {
  client_default as default
};
