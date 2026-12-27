# 测试友好骨架模板（Testing Recipes）

本文件是 `project-structure-design` 第 2、7、9、10 条的配套代码骨架。新项目搭建测试基建或给现有项目补可测试性时，**按需读取对应小节照抄改造**，不要一次性全部落地。

约定示例以 Node + TypeScript（`fetch` 内置）+ Vitest + React 为默认栈；换成其他技术栈时保留结构思想（组合根拆分、协议边界替身、临时目录隔离、确定性完成事件、真实输入驱动）。

---

## 1. 组合根拆分：`main.ts` 薄壳 + `startApp(options)`

**结构要点**：实例创建、路由注册、依赖装配、逆序回收全部在 `startApp`；信号、`process.exit`、stdout 提示只留在 `main.ts`。外部守护进程（LLM 网关、子进程代理等）的自安装/自启动必须可被参数关闭。

```ts
// apps/server/src/start-app.ts
export interface StartAppOptions {
  port?: number;                 // 测试传 0
  host?: string;                 // 测试传 "127.0.0.1"
  dataDir?: string;              // 测试传 mkdtemp 临时目录
  externalBaseUrl?: string;      // 外部 LLM/第三方网关地址，测试指向本地假服务
  autostartExternal?: boolean;   // 测试传 false，禁止自动安装/拉起外部守护进程
  requestTimeoutMs?: number;     // 测试可缩小
  retryMaxAttempts?: number;     // 测试可设为 0 或 1
}

export interface AppHandle {
  baseUrl: string;               // 实际监听地址，如 http://127.0.0.1:54321
  close: () => Promise<void>;    // 幂等、绝不调用 process.exit
}

export async function startApp(opts: StartAppOptions = {}): Promise<AppHandle> {
  const dataDir = opts.dataDir ?? resolveDataDir();
  assertSafeDataDir(dataDir); // 防止测试误传默认 data/
  // 1. 按序装配 infra（db）→ modules（service）→ http/ws → 外部客户端
  const db = await openDatabase(dataDir);
  const external = createExternalClient({
    baseUrl: opts.externalBaseUrl ?? process.env.EXTERNAL_BASE_URL,
    timeoutMs: opts.requestTimeoutMs,
    retryMaxAttempts: opts.retryMaxAttempts,
  });
  const service = createFeatureService({ db, external });
  const server = createHttpServer({ service }); // service 通过闭包/参数注入，路由不 import 全局单例

  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () => res());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;

  let closed = false;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      if (closed) return;
      closed = true;
      // 按依赖逆序关闭：实时连接/定时器 → service 后台任务 → HTTP → db → 文件锁
      await service.dispose?.();
      await new Promise<void>((res) => server.close(() => res()));
      db.close();
    },
  };
}
```

```ts
// apps/server/src/main.ts —— 只做 CLI/环境解析、信号与退出码
import { startApp } from "./start-app.js";

const app = await startApp({ port: Number(process.env.PORT ?? 3000) });
console.log(`listening at ${app.baseUrl}`);
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await app.close();
    process.exit(0);
  });
}
```

> 注意：实例文件锁若放在 `dataDir` 内，测试使用不同临时目录天然互不冲突；若锁放在全局目录，需允许测试传 `lock: false` 或独立锁文件路径。

---

## 2. 协议级假服务（Fake External Gateway / Fake LLM）

**为什么放在 HTTP 协议层而不是 mock 模块内部**：既能覆盖真实的 SSE 解析、重试、tool_calls 分片拼装，又能自动接管子任务/后台任务等所有读取同一 `baseUrl` 的调用。

### 2A. LLM / OpenAI 兼容流式网关（含挂起门 deferred gate）

```ts
// testkit/fake-llm.ts
import { createServer, type Server } from "node:http";

type Reply =
  | { type: "text"; text: string; chunkSize?: number }
  | { type: "tool_calls"; calls: { name: string; arguments: unknown }[] }
  | { type: "error"; status: number; message: string };

interface Rule { match?: RegExp; reply: Reply | (() => Reply) }

export async function startFakeLlm() {
  const rules: Rule[] = [];
  const requests: any[] = []; // 记录模型实际收到的 messages/tools，供测试断言提示词
  let gate: Promise<void> | null = null; // 可选：挂起门，模拟「生成/调工具进行中」
  let releaseGate: (() => void) | null = null;

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: [{ id: "fake-model", object: "model" }] }));
      }
      if (req.url === "/__control/gate" && req.method === "POST") {
        gate = new Promise<void>((r) => (releaseGate = r));
        res.writeHead(204); return res.end();
      }
      if (req.url === "/__control/release" && req.method === "POST") {
        releaseGate?.();
        releaseGate = null;
        gate = null;
        res.writeHead(204); return res.end();
      }
      if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
        res.writeHead(404); return res.end();
      }
      const body = JSON.parse(raw || "{}");
      requests.push(body);
      const rule = rules.find((r) => !r.match || r.match.test(JSON.stringify(body.messages)));
      const reply: Reply = rule
        ? (typeof rule.reply === "function" ? rule.reply() : rule.reply)
        : { type: "error", status: 500, message: "UNMATCHED_SCRIPT: no rule matched (strict mode)" };

      void (async () => {
        if (gate) await gate; // 测试可在此窗口操作「排队/插队/停止」
        if (reply.type === "error") {
          res.writeHead(reply.status, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: reply.message } }));
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const send = (delta: object, finish: string | null = null) => {
          res.write(`data: ${JSON.stringify({ id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
        };
        if (reply.type === "text") {
          const size = reply.chunkSize ?? reply.text.length;
          for (let i = 0; i < reply.text.length; i += size) send({ content: reply.text.slice(i, i + size) });
          send({}, "stop");
        } else {
          reply.calls.forEach((c, i) => {
            send({
              tool_calls: [{
                index: i, id: `call_${i}_${Date.now()}`, type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.arguments) },
              }],
            });
          });
          send({}, "tool_calls");
        }
        res.write("data: [DONE]\n\n");
        res.end();
      })();
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as any).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    enqueue: (reply: Reply, match?: RegExp) => rules.push({ reply, match }),
    requests, // 断言「模型下一轮收到的 tool result 内容」等
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
```

> 非 LLM 的普通第三方 HTTP 服务同理：在假服务里按路径/方法返回可控 JSON 或错误码，并记录每次请求 body，供测试断言重试次数、签名头与幂等键。

---

## 3. 集成测试宿主 harness（临时目录 + 条件等待替代 sleep）

测试只依赖公开 HTTP / WS / 完成事件，不需要绕过路由直改内部状态。

```ts
// tests/integration/harness.ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { startApp, type AppHandle } from "../../apps/server/src/start-app.js";
import { startFakeLlm } from "../../apps/server/testkit/fake-llm.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

export async function createTestEnv() {
  const fake = await startFakeLlm();
  const dataDir = await mkdtemp(join(tmpdir(), "app-test-"));
  const app: AppHandle = await startApp({
    port: 0, host: "127.0.0.1", dataDir,
    externalBaseUrl: fake.baseUrl, autostartExternal: false,
    requestTimeoutMs: 2000, retryMaxAttempts: 1,
  });
  cleanups.push(async () => {
    await app.close();          // 必须先释放 SQLite/锁句柄
    await fake.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const api = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${app.baseUrl}${path}`, {
      ...init,
      headers: { "content-type": "application/json", ...init?.headers },
    });
    if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${res.status}: ${await res.text()}`);
    return res.json();
  };

  return { app, fake, dataDir, api };
}

/** 条件等待：轮询间隔短、超时明确，严禁测试用固定 sleep(1000) 等结果 */
export async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v != null) return v;
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
```

如果后端有 WebSocket 推送，更推荐用 `EventSource` / WS 监听明确的 `turn_end` / `job_done` 事件（带任务 ID 过滤）后返回，配合 `GET /api/tasks/:id` 状态接口双保险。断言错误时用统一响应体的 `code`：`expect(err.code).toBe("FORBIDDEN")`。

---

## 4. 前端组件测试（jsdom + Testing Library）

### 4.1 Vitest 环境与 jsdom 缺失 API 补齐

`vite.config.ts` / `vitest.config.ts` 通过 `projects` 或 `environmentMatchGlobs` 把 `*.test.tsx` 放到 `jsdom`，`*.test.ts` 保持默认 `node`（纯函数测试更快），并在 setup 文件里 mock jsdom 缺失浏览器 API：

```ts
// testkit/vitest.setup.web.ts
import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

afterEach(() => cleanup());

Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }),
});
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
Element.prototype.scrollIntoView ??= () => {};
URL.createObjectURL ??= vi.fn(() => "blob:mock");
URL.revokeObjectURL ??= vi.fn();
Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
```

### 4.2 组件可测写法与测试写法

**让组件可测的关键**（不是测试里 hack，而是组件设计时做到）：
- 组件接收 `item`、`onApprove`、`onReject`、`onAnswer` 等 props，不自己 `import { socket } from "../ws"`；
- Markdown/图表/终端这类重型子组件独立封装（如 `<RichText text={...} />`），容器组件测试里 `vi.mock` 掉它，避免 jsdom 解析 Mermaid/Canvas 崩溃。

```tsx
// QuestionCard.test.tsx 示例：用 userEvent 走真实 pointer/focus 流程，不用裸 fireEvent.click
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { QuestionCard } from "./QuestionCard";

vi.mock("../RichText", () => ({ RichText: ({ text }: { text: string }) => <span>{text}</span> }));

describe("QuestionCard", () => {
  it("选择其他并输入自定义答案后提交，且防重复提交", async () => {
    const onSubmit = vi.fn();
    render(<QuestionCard questions={[{ id: "q1", title: "选哪个", options: ["A", "B"], allowOther: true }]} onSubmit={onSubmit} onCancel={vi.fn()} />);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "其他" }));
    await user.type(screen.getByRole("textbox", { name: "其他回答" }), "自定义方案");
    await user.click(screen.getByRole("button", { name: "提交" }));
    await user.click(screen.getByRole("button", { name: "提交" })); // 第二次点击不应重复回调

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith({ q1: "自定义方案" });
  });
});
```

> `contenteditable` 输入、文件粘贴、光标选择、拖拽上传、滚动钉住不要在 jsdom 里写（jsdom 无光标与真实布局）。留给下面的真浏览器 E2E。

---

## 5. 真浏览器 E2E：用户动作封装 + 确定性等待

推荐用 `playwright-core`（或 `@playwright/test` 的 library 模式）配合 `channel: "chrome"` / `executablePath` 复用本机 Chrome，避免下载浏览器二进制；若用零依赖裸 CDP，也必须用 `Input.dispatchMouseEvent` / `Input.insertText` / `Input.dispatchKeyEvent` 发真实输入事件，不要用 `el.click()` 或改 `innerHTML`。

```ts
// tests/e2e/user.ts —— 把「像人一样操作」的动作收口，外部 AI / 测试用例都调这层
import type { Page } from "playwright-core";

export function createUser(page: Page) {
  return {
    async open(url: string) {
      await page.goto(url);
      await page.getByRole("textbox").first().waitFor({ state: "visible" });
    },
    async typeMessage(text: string, ariaLabel = "输入消息") {
      const editor = page.getByRole("textbox", { name: ariaLabel });
      await editor.click();
      await page.keyboard.insertText(text); // 兼容 contenteditable
      // 输入后必须校验状态同步（触发过 React input 状态更新，发送按钮可用等）
      await page.getByRole("button", { name: "发送" }).waitFor();
    },
    async send() {
      await page.getByRole("textbox", { name: "输入消息" }).press("Enter");
    },
    async expectStreaming() {
      await page.getByRole("button", { name: "停止" }).waitFor({ state: "visible" });
    },
    /** 等回合空闲：用明确 UI/状态条件，不用 waitForTimeout */
    async expectIdle(timeout = 15_000) {
      await page.getByRole("button", { name: "停止" }).waitFor({ state: "hidden", timeout });
    },
    async approve(choice: "批准" | "拒绝") {
      const dialog = page.getByRole("alertdialog", { name: /审批/ });
      await dialog.waitFor();
      await dialog.getByRole("button", { name: choice }).click();
    },
    async expectText(text: string) {
      await page.getByText(text, { exact: false }).first().waitFor({ timeout: 15_000 });
    },
  };
}
```

**失败现场自动收集（对人和 AI 定位同样重要）**：每个 E2E 测试的 `afterEach`（或 Playwright fixture）在失败时把下列内容写入本次专属临时目录（如 `test-results/<case-name>/`）：
- `screenshot.png`：整页截图；
- `aria.txt`：`await page.locator("body").ariaSnapshot()`（比 HTML 小、语义直接对应角色）；
- `console.log`：监听 `page.on("console")` 与 `page.on("pageerror")`（未捕获异常可直接判测试失败）；
- `ws.jsonl`：监听 `page.on("websocket", ws => ws.on("framereceived", ...))` 记录帧，快速判断「后端没推事件」还是「前端收到没渲染」；
- `external-requests.json`：从假服务拉取 `requests`，检查模型/下游服务实际收到的入参。

---

## 6. 测试命令与配置分层示例

根 `package.json`：
```json
{
  "scripts": {
    "typecheck": "tsc -b",
    "test": "vitest run --project unit --project web",
    "test:it": "vitest run --project integration",
    "test:e2e": "playwright test"
  }
}
```

推荐加一条便宜的守卫测试锁住架构边界：扫描 `apps/*/src`（排除测试文件）源码字符串，断言不出现 `from ".*testkit"`；同时用 `startApp` 的集成测试断言测试目录不等于仓库 `data/`。这样「生产代码不依赖测试替身、测试不污染用户数据」就由机器保证，而不是靠约定。
