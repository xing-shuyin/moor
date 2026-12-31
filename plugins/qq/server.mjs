// Pure JavaScript QQ plugin server entry — NO build step required.
// 定位：QQ 消息转发服务 —— 接收 QQ 全部消息，转发到已注册的 Webhook；对外的发送与管理走 HTTP hooks 与 Agent 工具。
// Submodules live in ./lib/*.mjs and are dynamically imported with ?e=<epoch>
// so plugin hot-reload always executes fresh code instead of cached ESM modules.
import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const trimStr = (v) => String(v ?? "").trim();
const MEDIA_KINDS = new Set(["image", "video", "voice", "file"]);

export default {
  async activate(host) {
    const tag = "?e=" + host.epoch;
    const libDir = resolve(dirname(fileURLToPath(import.meta.url)), "lib");
    const imp = (name) => import(pathToFileURL(resolve(libDir, name)).href + tag);
    const { normalizeConfig, publicConfig } = await imp("config.mjs");
    const { createQqApiClient, QqGateway } = await imp("gateway.mjs");
    const { QqSender } = await imp("reply.mjs");
    const { acquireInstanceLock } = await imp("instance-lock.mjs");
    const { mimeOfPath } = await imp("media.mjs");
    const { targetFromKey } = await imp("envelope.mjs");
    const { Inbox } = await imp("inbox.mjs");
    const { WebhookDispatcher } = await imp("webhooks.mjs");
    const { createQqTranslator } = await import(new URL("./lib/i18n.mjs", import.meta.url).href + tag);
    const { MessageService } = await imp("pipeline.mjs");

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
    const currentUiLocale = () => (typeof host.i18n?.resolve === "function" ? host.i18n.resolve() : "zh-CN");
    const sender = new QqSender({ client: liveClient, log });
    sender.locale = currentUiLocale;

    // 收件箱（内存环形缓冲）+ Webhook 转发器（注册表持久化在插件 KV "webhooks"）
    const inbox = new Inbox({ capacity: config.maxInbox });
    const dispatcher = new WebhookDispatcher({
      getLocale: currentUiLocale,
      list: await host.storage?.get("webhooks") || [],
      persist: (list) => host.storage?.set("webhooks", list),
      getConfig: () => config,
      log
    });
    const messages = new MessageService({ inbox, dispatcher, log });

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
        // 接收全部消息：不做策略过滤 / 不拦指令 / 不投递会话；入收件箱并转发给 Webhook
        const record = messages.ingest(event);
        log("info", `收到 QQ 消息 ${record.type} seq=${record.seq} kind=${record.kind} target=${record.target?.targetKey || "-"}：${String(record.text || "").slice(0, 60)}`);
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
      try {
        if (!await ensureLock()) throw new Error("另一个 Moor 实例正在运行同一 QQ 机器人（单实例锁已占用），已拒绝重复连接");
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
      dispatcher.dispose();
      await disconnectGateway();
    });

    const ok = (body) => ({ status: 200, body });
    const fail = (status, err) => ({
      status,
      body: { ok: false, error: err?.message || String(err) }
    });

    /** 发送目标解析：兼容 targetKey（信封里的 targetKey）与显式 target 字段。 */
    function resolveSendTarget(input) {
      const src = input && typeof input === "object" ? input : {};
      const nested = src.target && typeof src.target === "object" ? src.target : {};
      const target = {};
      const fromKey = targetFromKey(trimStr(src.targetKey ?? nested.targetKey));
      if (fromKey) {
        if (fromKey.groupOpenid) target.groupOpenid = fromKey.groupOpenid;
        if (fromKey.userOpenid) target.userOpenid = fromKey.userOpenid;
        if (fromKey.channelId) target.channelId = fromKey.channelId;
      }
      const groupOpenid = trimStr(nested.groupOpenid ?? src.groupOpenid);
      const userOpenid = trimStr(nested.userOpenid ?? src.userOpenid);
      const channelId = trimStr(nested.channelId ?? src.channelId);
      const msgId = trimStr(src.msgId ?? nested.msgId);
      if (groupOpenid) target.groupOpenid = groupOpenid;
      if (userOpenid) target.userOpenid = userOpenid;
      if (channelId) target.channelId = channelId;
      if (msgId) target.msgId = msgId;
      return target;
    }
    const hasTarget = (target) => Boolean(target.groupOpenid || target.userOpenid || target.channelId);

    host.http?.handle("GET", "/status", () => ok({
      ok: true,
      config: publicConfig(config),
      gateway: gateway.status(),
      stats: {
        ...messages.stats(),
        sentCount: sender.sentCount,
        lastOutboundAt: sender.lastOutboundAt,
        webhooks: dispatcher.summary()
      },
      webhooks: dispatcher.listPublic(),
      recentMessages: inbox.list({ limit: 20 }),
      logs: logs.slice(-40)
    }));
    host.http?.handle("PUT", "/config", async (req) => {
      try {
        const body = req.body ?? {};
        const merged = { ...config, ...body };
        if (body.appSecret === void 0 || body.appSecret === "" || body.appSecret === publicConfig(config).appSecretPreview) {
          merged.appSecret = config.appSecret;
        }
        config = normalizeConfig(merged);
        inbox.setCapacity(config.maxInbox);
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
        inbox.setCapacity(config.maxInbox);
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
        const appId = trimStr(body.appId || config.appId);
        const appSecret = trimStr(body.appSecret || config.appSecret);
        if (!appId || !appSecret) return fail(400, "缺少 AppID 或 AppSecret");
        const temp = createQqApiClient({ appId, appSecret, sandbox: body.sandbox !== void 0 ? Boolean(body.sandbox) : config.sandbox });
        const me = await temp.api("GET", "/users/@me", void 0, { timeoutMs: 1e4 });
        return ok({ ok: true, bot: me ? { id: me.id, username: me.username } : null });
      } catch (err) {
        return fail(400, err);
      }
    });

    // ---- Webhook 转发目标管理 ----
    host.http?.handle("GET", "/webhooks", () => ok({
      ok: true,
      webhooks: dispatcher.listPublic(),
      summary: dispatcher.summary()
    }));
    host.http?.handle("POST", "/webhooks", async (req) => {
      try {
        const body = req.body ?? {};
        const webhook = await dispatcher.upsert(body);
        log("info", `Webhook 已保存：${webhook.id} → ${webhook.url}（${webhook.enabled ? "启用" : "停用"}）`);
        return ok({ ok: true, webhook, webhooks: dispatcher.listPublic() });
      } catch (err) {
        return fail(400, err);
      }
    });
    const removeWebhook = async (id) => {
      const key = trimStr(id);
      if (!key) return fail(400, "缺少 id");
      const removed = await dispatcher.remove(key);
      if (!removed) return fail(404, `Webhook 不存在：${key}`);
      log("info", `Webhook 已删除：${key}`);
      return ok({ ok: true, webhooks: dispatcher.listPublic(), summary: dispatcher.summary() });
    };
    host.http?.handle("DELETE", "/webhooks", (req) => removeWebhook(req.query?.id));
    host.http?.handle("POST", "/webhooks/remove", (req) => removeWebhook(req.body?.id));
    host.http?.handle("POST", "/webhook/test", async (req) => {
      try {
        const id = trimStr(req.body?.id);
        if (!id) return fail(400, "缺少 id");
        const result = await dispatcher.test(id);
        return ok({ ok: true, ...result });
      } catch (err) {
        return fail(400, err);
      }
    });

    // ---- 发送消息 ----
    host.http?.handle("POST", "/send", async (req) => {
      try {
        const body = req.body ?? {};
        const target = resolveSendTarget(body);
        const text = String(body.text ?? "").trim();
        if (!text) return fail(400, "text 不能为空");
        if (!hasTarget(target)) return fail(400, "必须指定 targetKey 或 target.groupOpenid / target.userOpenid / target.channelId");
        const result = await sender.sendText(target, text, config);
        return ok({ ok: true, chunks: result.chunks });
      } catch (err) {
        return fail(400, err);
      }
    });
    host.http?.handle("POST", "/send-media", async (req) => {
      try {
        const body = req.body ?? {};
        const target = resolveSendTarget(body);
        if (!target.groupOpenid && !target.userOpenid) {
          return fail(400, "富媒体发送必须指定 groupOpenid 或 userOpenid（或 group:/c2c: 的 targetKey）");
        }
        const url = trimStr(body.url);
        const filePath = trimStr(body.filePath);
        if (!url && !filePath) return fail(400, "必须提供 filePath 或 url");
        const fileName = trimStr(body.fileName) || (filePath ? filePath.split(/[\\/]/).pop() : "file") || "file";
        const kind = MEDIA_KINDS.has(body.kind)
          ? body.kind
          : mimeOfPath(fileName).startsWith("image/") ? "image" : "file";
        const source = url ? { url } : { buffer: await readFile(filePath) };
        const result = await sender.sendFile(target, {
          ...source,
          fileName,
          kind,
          content: String(body.content ?? "")
        });
        return ok({ ok: true, result });
      } catch (err) {
        return fail(400, err);
      }
    });

    // ---- Agent 工具 ----
    host.tools?.register({
      name: "qq_status",
      readOnly: true,
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => ({
        ...gateway.status(),
        appId: config.appId,
        sandbox: config.sandbox,
        stats: {
          ...messages.stats(),
          sentCount: sender.sentCount,
          lastOutboundAt: sender.lastOutboundAt
        },
        webhooks: dispatcher.listPublic().map((w) => ({
          id: w.id,
          url: w.url,
          enabled: w.enabled,
          kinds: w.kinds,
          delivered: w.stats.delivered,
          failed: w.stats.failed,
          lastError: w.stats.lastError
        })),
        recentMessages: inbox.list({ limit: 10 })
      })
    });
    host.tools?.register({
      name: "qq_send_text",
      readOnly: false,
      parameters: {
        type: "object",
        properties: {
          targetKey: { type: "string", description: "消息信封里的 targetKey，如 group:<group_openid> / c2c:<user_openid> / channel:<channel_id>（与 groupOpenid/userOpenid/channelId 等效）" },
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
        const target = resolveSendTarget(args);
        const text = String(args.text ?? "");
        if (!hasTarget(target)) throw new Error("必须指定 targetKey、groupOpenid、userOpenid 或 channelId");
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
          targetKey: { type: "string", description: "消息信封里的 targetKey，如 group:<group_openid> / c2c:<user_openid>" },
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
        const target = resolveSendTarget(args);
        if (!target.groupOpenid && !target.userOpenid) throw new Error("富媒体发送必须指定 groupOpenid、userOpenid 或对应的 targetKey");
        const url = args.url ? String(args.url).trim() : "";
        const filePath = args.filePath ? String(args.filePath).trim() : "";
        if (!url && !filePath) throw new Error("必须提供 filePath 或 url");
        const fileName = String(args.fileName || (filePath ? filePath.split(/[\\/]/).pop() : "file") || "file");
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
  }
};
