// hello-tools 服务端入口源码（经 examples/plugins/build.mjs 打包为单文件自包含 server.mjs）
import { defineServerPlugin } from "@app/plugin-sdk";

export default defineServerPlugin({
	async activate(host) {
		host.effect(() => {
			console.info("[hello-tools] deactivated");
		});

		host.tools?.register({
			name: "echo",
			parameters: {
				type: "object",
				properties: { text: { type: "string", description: "Text to echo back" } },
				required: ["text"],
			},
			execute: async (args) => {
				const text = String(args.text ?? "");
				await host.storage?.set("lastEcho", { text, at: new Date().toISOString() });
				return `echo: ${text}`;
			},
		});

		host.http?.handle("POST", "/ping", (req) => ({
			status: 200,
			body: { pong: true, echo: req.body ?? null, epoch: host.epoch },
		}));

		host.prompt?.addSlot(
			"hello-tools-hint",
			() => "External plugin hello-tools is enabled; plugin__hello-tools__echo is available for read-only echo checks.",
			{ priority: 180 },
		);

		// 演示独立 storage 读取与宿主事件订阅
		const last = await host.storage?.get("lastEcho");
		if (last) console.info("[hello-tools] restored lastEcho:", last);
	}
});
