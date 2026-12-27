// hello-panel 前端入口源码（经 examples/plugins/build.mjs 打包为单文件自包含 client.mjs）
import { defineClientPlugin } from "@app/plugin-sdk";

export default defineClientPlugin({
	activate(host) {
		host.ui?.notify(`Hello Panel 已激活（epoch ${host.epoch}）`, "info");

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
				btn.title = "点击查看插件事件日志（来自宿主 bottombar 插槽）";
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
			},
		});

		host.commands?.registerSlash({
			name: "panel-ping",
			description: "Ping the Hello Panel example plugin",
			hint: "[text]",
			run({ args }) {
				return `panel-pong: ${args || "hello"}`;
			},
		});
	},
});
