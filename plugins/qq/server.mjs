// Pure JavaScript QQ plugin server entry — NO build step required.
// Submodules live in ./lib/*.mjs and are dynamically imported with ?e=<epoch>
// so plugin hot-reload always executes fresh code instead of cached ESM modules.
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export default {
  async activate(host) {
    const tag = "?e=" + host.epoch;
    const libDir = resolve(dirname(fileURLToPath(import.meta.url)), "lib");
    const { normalizeConfig, publicConfig, isGroupAllowed, isDmAllowed, DEFAULT_QQ_INTENTS } = await import(pathToFileURL(resolve(libDir, "config.mjs")).href + tag);
    const { createQqApiClient, QqGateway } = await import(pathToFileURL(resolve(libDir, "gateway.mjs")).href + tag);
    const { QqSender } = await import(pathToFileURL(resolve(libDir, "reply.mjs")).href + tag);
    const { KeelBridge } = await import(pathToFileURL(resolve(libDir, "keel-bridge.mjs")).href + tag);
    const { acquireInstanceLock } = await import(pathToFileURL(resolve(libDir, "instance-lock.mjs")).href + tag);
    const { mimeOfPath } = await import(pathToFileURL(resolve(libDir, "media.mjs")).href + tag);
    const logs = [];
    const log = (level, message) => {
      logs.push({ ts: Date.now(), level, message: String(message) });
      if (logs.length > 120) logs.splice(0, logs.length - 120);
      try {
        console.info(`[qq-plugin:${level}] ${message}`);
      } catch {
      }
    };
    let config = normalizeConfig(await host.storage?.get("config") || {});
    await host.storage?.set("config", config);
    const lockDir = resolve(
      process.env.DATA_DIR ? process.env.DATA_DIR : resolve(process.cwd(), "data"),
      "plugin-data",
      "qq-locks"
    );
    let lockHandle = null;
    let connecting = false;
    const liveClient = {
      api: (method, path, body, opts) => liveClientInstance().api(method, path, body, opts),
      getAccessToken: () => liveClientInstance().getAccessToken()
    };
    let innerClient = null;
    let innerKey = "";
    function liveClientInstance() {
      const key = `${config.appId}|${config.appSecret}|${config.sandbox}`;
      if (!innerClient || innerKey !== key) {
        innerClient = createQqApiClient({ appId: config.appId, appSecret: config.appSecret, sandbox: config.sandbox });
        innerKey = key;
      }
      return innerClient;
    }
    const sender = new QqSender({ client: liveClient, log });
    const bridge = new KeelBridge({ getConfig: () => config, storage: host.storage, log });
    await bridge.init();
    const gateway = new QqGateway({
      client: liveClient,
      getConfig: () => config,
      log,
      onStatus: (st) => {
        try {
          host.events?.emit("status", st);
        } catch {
        }
      },
      onMessage: async (event) => {
        const t = event.target;
        if (!t || event.author?.isBot) return;
        if (t.kind === "group" && !isGroupAllowed(config, t.groupOpenid)) return;
        if ((t.kind === "c2c" || t.kind === "dm-guild") && !isDmAllowed(config, t.userOpenid)) return;
        const text = String(event.text || event.content || "").trim();
        const prefix = config.commandPrefix;
        const isGroupAllMsg = event.type === "GROUP_MESSAGE_CREATE";
        const hasPrefix = Boolean(prefix && text.startsWith(prefix));
        if (isGroupAllMsg && !hasPrefix) return;
        const bare = hasPrefix ? text.slice(prefix.length).trim() : text;
        const cmd = bare.split(/s+/)[0]?.toLowerCase();
        if (cmd === "/new" || cmd === "new" || cmd === "重置会话") {
          await bridge.resetConversation(bridge.scopeKeyFor(event));
          await sender.sendText(t, "已重置此对话与 Keel 会话的绑定，下条消息将开启新会话。", config);
          return;
        }
        if (cmd === "status" || cmd === "状态") {
          await sender.sendText(t, `QQ 网关：${gateway.status().ready ? "在线" : "未就绪"}；Keel 会话：${bridge.listMappings()[bridge.scopeKeyFor(event)] || "尚未创建"}`, config);
          return;
        }
        if (cmd === "help" || cmd === "帮助") {
          await sender.sendText(t, `QQ 机器人指令：
• 直接发送消息：投递到 Keel Agent 并回传回复
• ${prefix}new：重置当前会话绑定
• ${prefix}status：查看连接状态
• ${prefix}help：显示帮助`, config);
          return;
        }
        if (!text && !event.attachments.length) {
          await sender.sendText(t, "收到空消息。发送文字或附件后我会交给 Keel Agent 处理。", config);
          return;
        }
        if (config.ackMessage) {
          try {
            await sender.sendText(t, config.ackMessage, config);
          } catch (err) {
            log("warn", `发送 ack 失败：${err.message}`);
          }
        }
        const kindLabel = t.kind === "group" ? "QQ 群聊" : t.kind === "c2c" ? "QQ 单聊（C2C）" : "QQ 频道";
        const originContext = `[来源：${kindLabel}${t.groupOpenid ? ` group_openid=${t.groupOpenid}` : ""}${t.userOpenid ? ` user_openid=${t.userOpenid}` : ""}，你的回复会通过 QQ 机器人发回给对方。]`;
        const prompt = text || "（用户发送了附件，请查看附件说明并处理）";
        log("info", `收到 QQ 消息 ${event.type} → 投递 Keel：${text.slice(0, 60)}`);
        try {
          const result = await bridge.dispatch(event, prompt, originContext);
          const reply = result?.finalText?.trim() || (result?.error ? `（处理未完成：${result.error}）` : "（Keel 未返回文本内容，请在 Keel 会话中查看）");
          await sender.sendText(t, reply, config);
        } catch (err) {
          const msg = err?.message || String(err);
          log("error", `投递 Keel 或回传失败：${msg}`);
          try {
            await sender.sendText(t, `抱歉，Keel 处理失败：${msg}`, config);
          } catch {
          }
        }
      }
    });
    async function ensureLock() {
      if (lockHandle) return true;
      lockHandle = await acquireInstanceLock(lockDir, config.appId || "default");
      return Boolean(lockHandle);
    }
    async function releaseLock() {
      const h = lockHandle;
      lockHandle = null;
      if (h) await h.release().catch(() => {
      });
    }
    async function connectGateway() {
      if (!config.appId || !config.appSecret) throw new Error("请填写 QQ 机器人 AppID 和 AppSecret");
      if (gateway.running) return gateway.status();
      if (!await ensureLock()) throw new Error("另一个 Keel 实例正在运行同一 QQ 机器人（单实例锁已占用），已拒绝重复连接");
      try {
        gateway.start();
        return gateway.status();
      } catch (err) {
        await releaseLock();
        throw err;
      }
    }
    async function disconnectGateway() {
      await gateway.stop();
      await releaseLock();
    }
    if (config.enabled && config.appId && config.appSecret) {
      try {
        await connectGateway();
      } catch (err) {
        log("warn", `自动启动 QQ 网关未成功：${err.message}`);
      }
    }
    host.effect(async () => {
      await disconnectGateway();
      await bridge.dispose();
    });
    const ok = (body) => ({ status: 200, body });
    const fail = (status, err) => ({
      status,
      body: { ok: false, error: err?.message || String(err) }
    });
    host.http?.handle("GET", "/status", () => ok({
      ok: true,
      config: publicConfig(config),
      gateway: gateway.status(),
      bridge: {
        mappings: bridge.listMappings(),
        scopeKeyCount: bridge.listMappings() ? Object.keys(bridge.listMappings()).length : 0
      },
      stats: { sentCount: sender.sentCount, lastOutboundAt: sender.lastOutboundAt, connecting },
      logs: logs.slice(-40),
      defaultIntents: DEFAULT_QQ_INTENTS
    }));
    host.http?.handle("GET", "/workspaces", async () => {
      try {
        const list = await bridge.keelFetch("GET", "/api/workspaces");
        return ok({ ok: true, items: Array.isArray(list) ? list : [] });
      } catch (err) {
        return fail(500, err);
      }
    });
    host.http?.handle("PUT", "/config", async (req) => {
      try {
        const body = req.body ?? {};
        const merged = { ...config, ...body };
        if (body.appSecret === void 0 || body.appSecret === "" || body.appSecret === publicConfig(config).appSecretPreview) {
          merged.appSecret = config.appSecret;
        }
        config = normalizeConfig(merged);
        await host.storage?.set("config", config);
        if (gateway.running && !config.enabled) await disconnectGateway();
        return ok({ ok: true, config: publicConfig(config), note: "配置已保存；修改 AppID/AppSecret 或 Intents 后请点击「重连」使其生效。" });
      } catch (err) {
        return fail(400, err);
      }
    });
    host.http?.handle("POST", "/connect", async (req) => {
      try {
        const body = req.body ?? {};
        const prevId = config.appId;
        const merged = { ...config, ...body, enabled: true };
        if (body.appSecret === void 0 || body.appSecret === "" || body.appSecret === publicConfig(config).appSecretPreview) {
          merged.appSecret = config.appSecret;
        }
        config = normalizeConfig(merged);
        await host.storage?.set("config", config);
        if (gateway.running && prevId !== config.appId) await disconnectGateway();
        return ok({ ok: true, gateway: await connectGateway() });
      } catch (err) {
        return fail(400, err);
      }
    });
    host.http?.handle("POST", "/disconnect", async () => {
      await disconnectGateway();
      return ok({ ok: true, gateway: gateway.status() });
    });
    host.http?.handle("POST", "/reconnect", async () => {
      await disconnectGateway();
      return ok({ ok: true, gateway: await connectGateway() });
    });
    host.http?.handle("POST", "/test", async (req) => {
      try {
        const body = req.body ?? {};
        const appId = String(body.appId || config.appId).trim();
        const appSecret = String(body.appSecret || config.appSecret).trim();
        if (!appId || !appSecret) return fail(400, "缺少 AppID 或 AppSecret");
        const temp = createQqApiClient({ appId, appSecret, sandbox: body.sandbox !== void 0 ? Boolean(body.sandbox) : config.sandbox });
        const me = await temp.api("GET", "/users/@me", void 0, { timeoutMs: 1e4 });
        return ok({ ok: true, bot: me ? { id: me.id, username: me.username } : null });
      } catch (err) {
        return fail(400, err);
      }
    });
    host.http?.handle("POST", "/send", async (req) => {
      try {
        const body = req.body ?? {};
        const rawTarget = body.target || {};
        const target = {
          groupOpenid: String(rawTarget.groupOpenid || "").trim() || void 0,
          userOpenid: String(rawTarget.userOpenid || "").trim() || void 0,
          channelId: String(rawTarget.channelId || "").trim() || void 0,
          msgId: rawTarget.msgId ? String(rawTarget.msgId) : void 0
        };
        const text = String(body.text || "").trim();
        if (!text) return fail(400, "text 不能为空");
        const result = await sender.sendText(target, text, config);
        return ok({ ok: true, ...result });
      } catch (err) {
        return fail(400, err);
      }
    });
    host.tools?.register({
      name: "qq_status",
      readOnly: true,
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => ({
        ...gateway.status(),
        appId: config.appId,
        sandbox: config.sandbox,
        sentCount: sender.sentCount,
        conversations: bridge.listMappings()
      })
    });
    host.tools?.register({
      name: "qq_send_text",
      readOnly: false,
      parameters: {
        type: "object",
        properties: {
          groupOpenid: { type: "string", description: "QQ 群 openid（与 userOpenid / channelId 三选一）" },
          userOpenid: { type: "string", description: "QQ 用户 openid，用于 C2C 单聊" },
          channelId: { type: "string", description: "QQ 频道子频道 channel_id" },
          text: { type: "string", description: "要发送的文本内容" },
          msgId: { type: "string", description: "可选：作为被动回复的消息 id" }
        },
        required: ["text"],
        additionalProperties: false
      },
      execute: async (args) => {
        const target = {
          groupOpenid: String(args.groupOpenid || "").trim() || void 0,
          userOpenid: String(args.userOpenid || "").trim() || void 0,
          channelId: String(args.channelId || "").trim() || void 0,
          msgId: args.msgId ? String(args.msgId) : void 0
        };
        const text = String(args.text || "");
        if (!target.groupOpenid && !target.userOpenid && !target.channelId) throw new Error("必须指定 groupOpenid、userOpenid 或 channelId");
        if (!text.trim()) throw new Error("text 不能为空");
        const res = await sender.sendText(target, text, config);
        return { ok: true, chunks: res.chunks };
      }
    });
    host.tools?.register({
      name: "qq_send_media",
      readOnly: false,
      parameters: {
        type: "object",
        properties: {
          groupOpenid: { type: "string", description: "QQ 群 openid（仅支持群或 C2C）" },
          userOpenid: { type: "string", description: "QQ 用户 openid" },
          filePath: { type: "string", description: "本地文件绝对路径（与 url 二选一）" },
          url: { type: "string", description: "公网可访问的文件 URL（与 filePath 二选一）" },
          kind: { type: "string", enum: ["image", "video", "voice", "file"] },
          fileName: { type: "string" },
          content: { type: "string", description: "随媒体附带的文字说明" }
        },
        additionalProperties: false
      },
      execute: async (args) => {
        const target = {
          groupOpenid: String(args.groupOpenid || "").trim() || void 0,
          userOpenid: String(args.userOpenid || "").trim() || void 0
        };
        if (!target.groupOpenid && !target.userOpenid) throw new Error("富媒体发送必须指定 groupOpenid 或 userOpenid");
        const url = args.url ? String(args.url).trim() : "";
        const filePath = args.filePath ? String(args.filePath).trim() : "";
        if (!url && !filePath) throw new Error("必须提供 filePath 或 url");
        const fileName = String(args.fileName || (filePath ? filePath.split(/[/]/).pop() : "file") || "file");
        const kind = String(args.kind || (mimeOfPath(fileName).startsWith("image/") ? "image" : "file"));
        const source = url ? { url } : { buffer: await readFile(filePath) };
        const result = await sender.sendFile(target, {
          ...source,
          fileName,
          kind,
          content: String(args.content || "")
        });
        return { ok: true, result };
      }
    });
  
  },
};
