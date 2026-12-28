import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
const VERSION = "0.1.0";
function killProcessTree(child) {
    if (!child || !child.pid) return;
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
        if (process.platform === "win32") {
            const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
            killer.on("error", () => { try { child.kill(); } catch {} });
            killer.unref?.();
        } else {
            child.kill("SIGTERM");
        }
    } catch {}
}
function abortableDelay(ms, signal) {
    return new Promise((resolvePromise, rejectPromise) => {
        if (signal.aborted) {
            rejectPromise(new Error("aborted"));
            return;
        }
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolvePromise();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            rejectPromise(new Error("aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
    });
}
class MiniMcpClient {
    server;
    cwd;
    signal;
    proc = null;
    nextId = 1;
    buffer = "";
    pending = new Map();
    constructor(server, cwd, signal) {
        this.server = server;
        this.cwd = cwd;
        this.signal = signal;
    }
    write(payload) {
        if (!this.proc || !this.proc.stdin.writable)
            throw new Error("delegate MCP transport is closed");
        this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    }
    failAll(error) {
        for (const [id, pending] of this.pending) {
            clearTimeout(pending.timer);
            if (pending.onAbort && this.signal)
                this.signal.removeEventListener("abort", pending.onAbort);
            pending.reject(error);
            this.pending.delete(id);
        }
    }
    onLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed)
            return;
        let msg;
        try {
            msg = JSON.parse(trimmed);
        }
        catch {
            return;
        }
        if (typeof msg.id !== "number")
            return;
        const pending = this.pending.get(msg.id);
        if (!pending)
            return;
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (pending.onAbort && this.signal)
            this.signal.removeEventListener("abort", pending.onAbort);
        if (msg.error)
            pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else
            pending.resolve(msg.result);
    };
    async start() {
        const env = { ...process.env };
        for (const item of this.server.env)
            env[item.name] = item.value;
        this.proc = spawn(this.server.command, this.server.args, {
            cwd: this.cwd,
            env,
            stdio: ["pipe", "pipe", "ignore"],
            windowsHide: true,
        });
        this.proc.stdout.setEncoding("utf8");
        let buffer = "";
        this.proc.stdout.on("data", (chunk) => {
            buffer += chunk;
            let index;
            while ((index = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, index).replace(/\r$/, "");
                buffer = buffer.slice(index + 1);
                this.onLine(line);
            }
        });
        this.proc.on("error", (error) => this.failAll(new Error(`delegate MCP process error: ${error.message}`)));
        this.proc.on("exit", (code, signal) => {
            this.failAll(new Error(`delegate MCP exited (code ${code ?? "?"}, signal ${signal ?? "-"})`));
        });
        await this.request("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "app-mock-acp-agent", version: VERSION },
        });
        this.write({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    }
    request(method, params, timeoutMs = 300_000) {
        return new Promise((resolvePromise, rejectPromise) => {
            if (this.signal?.aborted) {
                rejectPromise(new Error("aborted"));
                return;
            }
            const id = this.nextId++;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                rejectPromise(new Error(`delegate MCP "${method}" timed out`));
            }, timeoutMs);
            timer.unref?.();
            let onAbort;
            if (this.signal) {
                onAbort = () => {
                    this.close();
                    this.failAll(new Error("aborted"));
                };
                this.signal.addEventListener("abort", onAbort, { once: true });
            }
            this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, onAbort });
            try {
                this.write({ jsonrpc: "2.0", id, method, params });
            }
            catch (error) {
                clearTimeout(timer);
                this.pending.delete(id);
                rejectPromise(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }
    async callTool(name, args) {
        const result = (await this.request("tools/call", { name, arguments: args }));
        const text = (result?.content ?? [])
            .filter((item) => item && item.type === "text" && typeof item.text === "string")
            .map((item) => item.text)
            .join("\n");
        return { text: text || "(no output)", isError: Boolean(result?.isError) };
    }
    close() {
        if (!this.proc)
            return;
        try {
            this.proc.stdin.end();
        }
        catch { }
        killProcessTree(this.proc);
        this.proc = null;
    }
}
/**
 * Deterministic ACP agent for tests and manual smoke runs.
 *
 * Prompt commands:
 *   echo anything                  -> streams "echo: <text>" and ends the turn
 *   sleep:<ms>                     -> streams "sleeping", waits, streams "awake"
 *   permission:<text>              -> requests session/request_permission, then prints "permission:<optionId>"
 *   delegate:<agent>:<prompt>      -> calls call_agent on the injected app-acp-delegate MCP server
 *   delegate-cwd:<agent>:<cwd|->:<prompt> -> same, with an explicit cwd ("-" = omit)
 */
class MockAgent {
    sessions = new Map();
    async initialize(_params) {
        return {
            protocolVersion: acp.PROTOCOL_VERSION,
            agentCapabilities: {
                loadSession: false,
                promptCapabilities: { image: false, audio: false, embeddedContext: false },
            },
            authMethods: [],
        };
    }
    async newSession(params) {
        if (!params.cwd || !/^([A-Za-z]:[\\/]|[\\/])/.test(params.cwd)) {
            throw acp.RequestError.invalidParams({ cwd: params.cwd }, `cwd must be an absolute path: ${params.cwd}`);
        }
        const id = `mock_${randomBytes(8).toString("hex")}`;
        const configOptions = [
            {
                id: "model",
                name: "Model",
                description: "AI model to use",
                category: "model",
                type: "select",
                currentValue: "mock-1",
                options: [
                    { value: "mock-1", name: "Mock One" },
                    { value: "mock-2", name: "Mock Two" },
                ],
            },
            {
                id: "effort",
                name: "Effort",
                category: "thought_level",
                type: "select",
                currentValue: "low",
                options: [
                    { value: "low", name: "Low" },
                    { value: "high", name: "High" },
                ],
            },
        ];
        this.sessions.set(id, { id, cwd: params.cwd, mcpServers: params.mcpServers ?? [], abort: null, configOptions });
        return { sessionId: id, configOptions };
    }
    cancel(params) {
        this.sessions.get(params.sessionId)?.abort?.abort();
    }
    async setConfigOption(params, cx) {
        const session = this.sessions.get(params.sessionId);
        if (!session) throw acp.RequestError.sessionNotFound(params.sessionId);
        const option = session.configOptions.find((item) => item.id === params.configId);
        if (!option) throw acp.RequestError.invalidParams({ configId: params.configId }, `Unknown config option: ${params.configId}`);
        const value = params.type === "boolean" ? Boolean(params.value) : String(params.value);
        if (option.type === "select" && !option.options.some((item) => item.value === value)) {
            throw acp.RequestError.invalidParams({ configId: params.configId, value }, `Unknown value for ${params.configId}: ${value}`);
        }
        option.currentValue = value;
        await this.notify(session.id, cx, { sessionUpdate: "config_option_update", configOptions: session.configOptions });
        return { configOptions: session.configOptions };
    }
    async notify(sessionId, cx, update) {
        await cx.notify(acp.methods.client.session.update, { sessionId, update: update }).catch(() => { });
    }
    async textChunk(sessionId, cx, text, kind = "agent_message_chunk") {
        await this.notify(sessionId, cx, { sessionUpdate: kind, content: { type: "text", text } });
    }
    async delegate(session, cx, agent, prompt, cwd, signal) {
        const server = session.mcpServers.find((item) => item.name === "app-acp-delegate" && "command" in item);
        if (!server) {
            await this.textChunk(session.id, cx, "delegate:error:no delegate MCP server injected");
            return;
        }
        const toolCallId = `call_delegate_${randomBytes(3).toString("hex")}`;
        await this.notify(session.id, cx, {
            sessionUpdate: "tool_call",
            toolCallId,
            title: `Delegate to ${agent}`,
            kind: "other",
            status: "pending",
            rawInput: { agent, prompt, ...(cwd ? { cwd } : {}) },
        });
        const client = new MiniMcpClient(server, session.cwd, signal);
        try {
            await client.start();
            const result = await client.callTool("call_agent", { agent, prompt, ...(cwd ? { cwd } : {}) });
            await this.notify(session.id, cx, {
                sessionUpdate: "tool_call_update",
                toolCallId,
                status: result.isError ? "failed" : "completed",
                rawOutput: { text: result.text.slice(0, 4000) },
            });
            await this.textChunk(session.id, cx, `delegate:${result.isError ? "error" : "result"}:${result.text}`);
        }
        catch (error) {
            if (signal.aborted)
                throw error;
            const message = error instanceof Error ? error.message : String(error);
            await this.notify(session.id, cx, { sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
            await this.textChunk(session.id, cx, `delegate:error:${message}`);
        }
        finally {
            client.close();
        }
    }
    async prompt(params, cx) {
        const session = this.sessions.get(params.sessionId);
        if (!session)
            throw acp.RequestError.sessionNotFound(params.sessionId);
        session.abort?.abort();
        const abort = new AbortController();
        session.abort = abort;
        const signal = abort.signal;
        const text = params.prompt
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("");
        try {
            if (text.startsWith("sleep:")) {
                const ms = Math.min(Math.max(Number(text.slice(6)) || 1000, 0), 120_000);
                await this.textChunk(session.id, cx, "sleeping");
                await abortableDelay(ms, signal);
                await this.textChunk(session.id, cx, "awake");
                return { stopReason: "end_turn" };
            }
            if (text.startsWith("permission")) {
                const toolCall = {
                    toolCallId: "call_perm",
                    title: "Run risky command",
                    kind: "execute",
                    status: "pending",
                    rawInput: { command: text },
                };
                await this.notify(session.id, cx, { sessionUpdate: "tool_call", ...toolCall });
                const request = {
                    sessionId: session.id,
                    toolCall,
                    options: [
                        {
                            optionId: "allow",
                            name: "Allow once",
                            kind: "allow_once",
                            ...(text.startsWith("permission-warning")
                                ? {
                                    _meta: {
                                        "agy.security.warning": {
                                            title: "Risky command",
                                            message: "This command can modify files outside the workspace",
                                        },
                                    },
                                }
                                : {}),
                        },
                        { optionId: "reject", name: "Reject once", kind: "reject_once" },
                    ],
                };
                const response = (await cx.request(acp.methods.client.session.requestPermission, request));
                if (response.outcome.outcome === "selected") {
                    const optionId = response.outcome.optionId;
                    await this.notify(session.id, cx, {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "call_perm",
                        status: optionId === "allow" ? "completed" : "failed",
                    });
                    await this.textChunk(session.id, cx, `permission:${optionId}`);
                }
                else {
                    await this.notify(session.id, cx, { sessionUpdate: "tool_call_update", toolCallId: "call_perm", status: "failed" });
                    await this.textChunk(session.id, cx, "permission:cancelled");
                }
                if (signal.aborted)
                    return { stopReason: "cancelled" };
                return { stopReason: "end_turn" };
            }
            if (text.startsWith("delegate-cwd:")) {
                const rest = text.slice("delegate-cwd:".length);
                const first = rest.indexOf(":");
                const second = first >= 0 ? rest.indexOf(":", first + 1) : -1;
                if (first < 0 || second < 0) {
                    await this.textChunk(session.id, cx, "delegate:error:usage delegate-cwd:<agent>:<cwd|->:<prompt>");
                    return { stopReason: "end_turn" };
                }
                const agent = rest.slice(0, first);
                const cwdPart = rest.slice(first + 1, second);
                const prompt = rest.slice(second + 1);
                await this.delegate(session, cx, agent, prompt, cwdPart === "-" ? undefined : cwdPart, signal);
                if (signal.aborted)
                    return { stopReason: "cancelled" };
                return { stopReason: "end_turn" };
            }
            if (text.startsWith("delegate:")) {
                const rest = text.slice("delegate:".length);
                const index = rest.indexOf(":");
                const agent = index >= 0 ? rest.slice(0, index) : rest;
                const prompt = index >= 0 ? rest.slice(index + 1) : "";
                await this.delegate(session, cx, agent, prompt, undefined, signal);
                if (signal.aborted)
                    return { stopReason: "cancelled" };
                return { stopReason: "end_turn" };
            }
            if (text === "agy-rich") {
                // Mimics antigravity (agy acp) capitalised tool input/output field names.
                await this.notify(session.id, cx, {
                    sessionUpdate: "tool_call",
                    toolCallId: "call_agy_1",
                    title: "run_command",
                    kind: "execute",
                    status: "pending",
                    rawInput: { CommandLine: "echo hi", Cwd: "C:/tmp/work" },
                });
                await this.notify(session.id, cx, {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "call_agy_1",
                    status: "completed",
                    rawOutput: { combined_output: "hi\n", exit_code: 0 },
                });
                await this.notify(session.id, cx, {
                    sessionUpdate: "tool_call",
                    toolCallId: "call_agy_2",
                    title: "write_file",
                    kind: "edit",
                    status: "completed",
                    rawInput: { Path: "README.md", Content: "hello", Edits: [{ Target: "a", Replacement: "b" }] },
                });
                await this.textChunk(session.id, cx, "agy-rich:done");
                return { stopReason: "end_turn" };
            }
            if (text === "rich") {
                await this.textChunk(session.id, cx, "thinking...", "agent_thought_chunk");
                await this.notify(session.id, cx, { sessionUpdate: "plan", entries: [{ content: "step one", priority: "high", status: "in_progress" }] });
                await this.notify(session.id, cx, { sessionUpdate: "usage_update", used: 12, size: 100 });
                await this.notify(session.id, cx, { sessionUpdate: "future_vendor_update", payload: { hello: "world" } });
                await this.textChunk(session.id, cx, "rich:done");
                return { stopReason: "end_turn" };
            }
            if (text.startsWith("model?")) {
                await this.textChunk(session.id, cx, "model=" + session.configOptions.find((item) => item.id === "model")?.currentValue);
                return { stopReason: "end_turn" };
            }
            await this.textChunk(session.id, cx, `echo:${text}`);
            return { stopReason: "end_turn" };
        }
        catch (error) {
            if (signal.aborted)
                return { stopReason: "cancelled" };
            throw error;
        }
        finally {
            if (session.abort === abort)
                session.abort = null;
        }
    }
}
export function runMockAgent() {
    const input = Writable.toWeb(process.stdout);
    const output = Readable.toWeb(process.stdin);
    const stream = acp.ndJsonStream(input, output);
    const mock = new MockAgent();
    acp.agent({ name: "app-mock-acp-agent" })
        .onRequest(acp.methods.agent.initialize, (ctx) => mock.initialize(ctx.params))
        .onRequest(acp.methods.agent.authenticate, () => ({}))
        .onRequest(acp.methods.agent.session.new, (ctx) => mock.newSession(ctx.params))
        .onRequest(acp.methods.agent.session.setConfigOption, (ctx) => mock.setConfigOption(ctx.params, ctx.client))
        .onRequest(acp.methods.agent.session.prompt, (ctx) => mock.prompt(ctx.params, ctx.client))
        .onNotification(acp.methods.agent.session.cancel, (ctx) => mock.cancel(ctx.params))
        .connect(stream);
}

runMockAgent();
