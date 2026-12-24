# 彻底切换到 SQLite 存储（对话与 App 业务数据）

- 日期：2026-12-17
- 状态：已实施（2026-12-17，实施记录见第 7 节）
- 涉及层：engine（仅端口适配，不改运行时语义）/ protocol / server / web / docs

## 1. 背景与目标

当前 app 的持久化是「大量 JSON 文件 + 每会话 JSONL 转录」：

| 数据 | 当前存放 |
| --- | --- |
| 对话元数据 | `data/conversations.json` |
| 对话转录树 | `data/conversations/<id>.jsonl` |
| 子代理运行记录 | `data/subagents.json` |
| 子代理转录树 | `data/subagents/<id>.jsonl` |
| 待办 / 收件箱 | `data/todos.json`、`data/inbox.json` |
| 对话间信件 | `data/links.json` |
| 输入历史 | `data/prompt-history.json` |
| 定时任务 / 运行记录 | `data/schedules.json`、`data/schedule-runs.json` |
| 导入记录 | `data/imports.json` |
| 长期记忆 | `data/memory.json` |
| 工作区 / SSH 连接 / 密钥 | `data/workspaces.json`、`ssh-connections.json`、`secrets.json` |
| 设置 | `data/settings.json` |

这带来四类根本问题：

1. **读取必须全量解析**：详情、侧栏摘要、图片、搜索都要先读完整 JSON/JSONL；我们此前只能靠内存缓存、前端窗口渲染和剥离 base64 缓解。
2. **写放大与并发受限**：`JsonFile` 每次更新重写整个文件；JSONL 追加依赖单实例锁，缺少事务性多表更新。
3. **数据之间没有约束**：删除对话后要靠多个监听器手动清理子代理、收件箱、待办、图片；任何一步失败都会留下孤儿数据。
4. **无法高效分页 / 检索**：超长对话没有游标分页，中文全文搜索只能全量拉取后前端过滤。

目标：**app 自身管理的全部业务持久化数据统一进入单个 `data/app.db`（SQLite）**，运行时不再读写 JSON / JSONL（仅保留旧数据一次性迁移读取、外部引擎导入读取、用户导出格式，以及文件系统本身的工作区文件/上传附件）。

可验证目标：

- 服务端启动后只创建/读写 `data/app.db`（及其 `-wal` / `-shm`）与实例锁文件 `data/app.lock`；`data/*.json`、`data/conversations/*.jsonl`、`data/subagents/*.jsonl` 不再被运行时访问。
- 打开任意超长对话时，接口只返回元数据 + 一页条目（游标分页），耗时与对话总长度无关（由 `(transcript_id, seq)` 索引保证）。
- 图片二进制只存一份 `blobs`（内容哈希去重），详情 JSON 永不携带 base64；图片接口按 `(transcript_id, entry_id, image_index)` 主键 O(log n) 直接取 BLOB 并支持 `ETag` / `304`。
- 中文/英文全文搜索、侧栏列表、未读计数、待办、子代理树全部是单条 SQL 查询，无需扫描长转录。
- 迁移旧数据到新库是事务性/临时库构建后原子替换，自动保留旧数据备份；任何一步失败都不丢原始文件。

## 2. 不做什么（范围边界）

- **不做运行时双写**：不会同时写 JSONL 与 SQLite，也不做 JSON 为主 SQLite 为索引的折中方案；迁移后 SQLite 是唯一事实源。
- **不保留 JSONL 运行时 fallback**：只有一次性迁移读取旧 JSONL、导入外部引擎历史、用户主动导出时接触 JSONL。
- **不改变 engine 的架构不变量**：engine 继续零 npm 依赖、八个端口；`TranscriptStore` 端口不变，SQLite 实现由宿主侧注入；`AgentSession` / `replay.projectMessages` / 压缩语义不变。
- **不把 ACP 私有存储并入本次迁移**：`data/acp/` 由 `@app/acp` 组件自行管理，保持包边界；如果后续要彻底单一文件，再按同一模式给 ACP 组件加存储适配（单独设计）。
- **不把工作区文件 / `.app/uploads/` 移入数据库**：文件管理器、SSH 项目、上传附件是用户工作区文件，不是 app 元数据；对话中的图片以内容寻址 BLOB 存入数据库，保证转录自包含与可备份（相同图片按 sha256 只存一份）。
- **不做多用户/远程数据库**：仍是单进程本地应用，SQLite 使用 `node:sqlite` 的 `DatabaseSync` 单连接 + WAL；不引入 SQLite 服务进程或 ORM 依赖。
- **暂不引入向量检索 / 语义索引**：只做 FTS5 全文检索；向量索引不在本方案范围。

## 3. 方案

### 3.1 数据库与基础设施

新增 `apps/server/src/infra/db/`：

- `database.ts`：`openDatabase(dataDir)` 打开 `data/app.db`，执行连接 PRAGMA、迁移、返回单例 `DatabaseSync` 包装（暴露 `prepareCached(sql)`、`transaction(fn)`、`close()`）。
- `schema.ts`：版本化迁移脚本数组；`PRAGMA user_version` 记录 schema 版本，新库按顺序建表，旧库逐版本升级；`user_version` 高于当前代码支持版本时 **fail-closed** 拒绝启动并提示升级 app（与现有转录版本门禁一致）。
- `migrate-legacy.ts`：旧 JSON/JSONL → SQLite 的一次性迁移器（详见 3.6）。
- `transcript-repository.ts`：对话与子代理共用的转录数据访问层（创建、打开会话存储、分页、照片、FTS、fork、rewind、导入替换、删除级联、摘要/统计维护）。
- `sqlite-transcript.ts`：实现 engine `TranscriptStore` 的会话级适配器，供 `AgentSession` 在回合期间使用。

连接配置（每个连接建立时执行）：

```sql
PRAGMA journal_mode = WAL;          -- 数据库持久属性
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -65536;          -- ~64MB page cache
PRAGMA mmap_size = 268435456;        -- 256MB 内存映射
PRAGMA wal_autocheckpoint = 1000;
PRAGMA trusted_schema = OFF;
```

- 使用 `node:sqlite` 内置 `DatabaseSync`（当前 Node 26 自带 SQLite 3.54，已验证 FTS5 trigram 可用；仓库 `modules/import/sqlite.ts` 已使用 `node:sqlite`，保持零 npm 新增依赖）。Node 最低版本继续要求 `>=22.19`，实现时在 22.19 上回归确认 `DatabaseSync` API。
- 写操作统一走 `transaction(fn)`：`BEGIN IMMEDIATE` → `fn()` → `COMMIT`，异常 `ROLLBACK`。所有热路径 SQL 预编译并放入语句缓存，禁止在循环里重新 `prepare`。
- **因为本地单进程 + `DatabaseSync` 同步 API，所有写事务天然串行且极短**；API 层仍返回 Promise 兼容现有服务签名，但真正阻塞点只有一次索引化 SQL 执行。任何大操作（迁移、重建 FTS、批量导入）必须分块事务执行，避免长时间阻塞事件循环。
- 启动顺序：`acquireInstanceLock` → 打开/迁移 `app.db` → 构造服务 → 监听 HTTP。关闭顺序：停后台任务 → `PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE)` → `db.close()` → 释放实例锁。
- 备份/恢复：新增 `npm start -- backup [--out <file>]`（或 `app backup`）使用 `VACUUM INTO '<data>/backups/app-<时间>.db'` 生成一致性快照；恢复即停服替换 `app.db`。迁移前自动把旧文件移动到备份目录。

### 3.2 核心 Schema

#### 3.2.1 转录与条目树

```sql
CREATE TABLE transcripts (
  id TEXT PRIMARY KEY,                       -- 对话 id 或子代理 run id
  kind TEXT NOT NULL CHECK (kind IN ('conversation','subagent')),
  schema_version INTEGER NOT NULL,           -- 沿用 TRANSCRIPT_SCHEMA_VERSION 门禁
  session_id TEXT NOT NULL,
  cwd TEXT,
  parent_session TEXT,                       -- 旧 header.parentSession / fork 来源 id 的兼容文本
  owner_conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE, -- 子代理转录归属，用于级联清理；对话转录为 NULL
  leaf_entry_id TEXT,                        -- 当前活跃叶子（engine 语义）
  entry_count INTEGER NOT NULL DEFAULT 0,    -- 分支/全量条目计数（分页快速判断）
  message_count INTEGER NOT NULL DEFAULT 0,  -- 当前分支 message 条目数（摘要用）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_transcripts_owner ON transcripts(owner_conversation_id) WHERE owner_conversation_id IS NOT NULL;

CREATE TABLE transcript_entries (
  transcript_id TEXT NOT NULL REFERENCES transcripts(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,                      -- 每个转录内严格递增的追加序号（从 1 开始）
  id TEXT NOT NULL,                          -- 引擎条目 id（同一转录内唯一，跨转录可分叉复用）
  parent_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('message','compaction','custom')),
  timestamp INTEGER NOT NULL,
  role TEXT CHECK (role IS NULL OR role IN ('user','assistant','tool_result')),
  text_content TEXT NOT NULL DEFAULT '',     -- 用户/助手可见文本（去辅助块、去 thinking），用于摘要预计算与 FTS
  message_json TEXT,                         -- type='message' 的 ChatMessage JSON；image 块 data 置空
  summary TEXT,                              -- type='compaction'
  keep_from_id TEXT,                         -- type='compaction'
  custom_type TEXT,                          -- type='custom'
  custom_data_json TEXT,                     -- type='custom'
  PRIMARY KEY (transcript_id, seq),
  UNIQUE (transcript_id, id)
);
CREATE INDEX idx_entries_parent ON transcript_entries(transcript_id, parent_id);
```

设计要点：

- 保留引擎树形信封（`id / parentId / seq / type / timestamp`）与 `leaf_entry_id`，`SqliteTranscript` 在内存中维护 `byId` / `leafId`，`getBranchPath()` 行为与 `Transcript` 完全一致（沿 parent 回溯，投影逻辑仍只用 `projectMessages`）。
- 现有业务里没有「同转录内切换分支」操作：追加总是挂到当前 leaf，reask 删除目标之后的后缀，fork 复制到新转录。因此当前分支等价于 `seq <= leaf.seq` 的链；**分页/列表/摘要查询直接用 `(transcript_id, seq)` 范围索引**，不做递归 CTE 深遍历，任意长度对话 O(log n + limit)。若未来增加同转录分支切换，再补物化路径表，不改变现有 API 形状。
- `text_content` 在写入时由宿主提取（与现有 `quiet.ts` / `MessageItem` / `links` 的文本提取口径统一）：user/assistant 的 `text` 块拼接，过滤 `<vision-bridge> / <file> / <image> / <attachment>` 辅助块，`thinking` 与 `tool_call` 不入库；`tool_result` 不写入 FTS 以免超大命令输出膨胀索引与写入延迟（工具输出仍原样存 `message_json`）。预览只取最近一条非空 `role IN ('user','assistant')` 的 `text_content`。
- `message_json` 内 `image` 内容块保留 `{ type, data: "", mimeType }` 占位，图片二进制在 `blobs / entry_images`；读取给模型时由 `SqliteTranscript.getBranchPath()` / `getActiveMessages()` 负责回填 `data` base64（见 3.4）。

#### 3.2.2 图片内容寻址存储

```sql
CREATE TABLE blobs (
  sha256 TEXT PRIMARY KEY,                   -- 原始字节 sha256（hex）
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE entry_images (
  transcript_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  image_index INTEGER NOT NULL,              -- 该条目内第 n 个 image 块（按 message.content 顺序）
  blob_hash TEXT NOT NULL REFERENCES blobs(sha256),
  PRIMARY KEY (transcript_id, entry_id, image_index),
  FOREIGN KEY (transcript_id, entry_id) REFERENCES transcript_entries(transcript_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_entry_images_blob ON entry_images(blob_hash);
```

- 写入图片块：解码 base64 → 计算 sha256；`INSERT INTO blobs ... ON CONFLICT(sha256) DO NOTHING` 去重；条目 message JSON 里 data 置空，仅记录 `entry_images` 映射。
- 读取图片接口：按主键单行点查 `JOIN blobs` 返回 `data` 原始字节，设置 `Content-Type`、`ETag: "<sha256>"`、`Cache-Control: private, max-age=31536000, immutable`，支持 `If-None-Match` → `304`。
- 删除对话 / fork 重写 / reask：级联删除 `entry_images` 后，在同一事务执行 `DELETE FROM blobs WHERE sha256 NOT IN (SELECT DISTINCT blob_hash FROM entry_images)` 回收孤儿 blob；fork 复制条目只新增 `entry_images` 引用，同一图片在不同对话/子代理间共享零拷贝。
- 图片不进入 FTS / 详情 JSON；HTTP 层可直接 `res.send(Buffer)`，避免 base64 再次膨胀 33%。

#### 3.2.3 对话、摘要与状态栏统计

```sql
CREATE TABLE conversations (
  id TEXT PRIMARY KEY REFERENCES transcripts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  model TEXT,
  permission TEXT NOT NULL DEFAULT 'workspace',   -- workspace / readonly / full
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  forked_from TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  schedule_id TEXT,
  archived_at INTEGER,
  imported_from_json TEXT,                        -- ConversationImportOrigin
  preview TEXT NOT NULL DEFAULT '',               -- 侧栏摘要（最后一条非空用户/助手文本，120 字）
  message_count INTEGER NOT NULL DEFAULT 0,       -- 当前分支 message 条目总数
  stats_json TEXT NOT NULL DEFAULT '{}'           -- 状态栏统计：contextTokens/响应速度/累计用量/cost 等
);
CREATE INDEX idx_conversations_updated ON conversations(updated_at DESC);
CREATE INDEX idx_conversations_workspace ON conversations(workspace_id, updated_at DESC);
CREATE INDEX idx_conversations_archived ON conversations(archived_at) WHERE archived_at IS NOT NULL;
CREATE INDEX idx_conversations_schedule ON conversations(schedule_id) WHERE schedule_id IS NOT NULL;
```

- 现有「按转录文件版本缓存摘要」彻底消失：`preview` / `message_count` 在写入条目、rewind、fork、导入替换事务里增量维护；`GET /api/conversations` 单表查询直接返回 `ConversationSummary`，`running` 仍由内存 `ChatRuntime.isBusy` 叠加。
- 状态栏统计（`deriveSessionStats`）从全量 `entries` 扫描改为服务端维护：
  - `stats_json` 保存累计 usage（`promptTokens / totalInput / totalOutput / cacheRead / cacheWrite / costUSD`）、最近一次 assistant `usage` 推导的 `contextTokens`、最新 `timing` 推导的 `responseMs / replyTokensPerSec`。
  - 追加 assistant message 时读取其 `usage/timing` 增量更新；rewind / fork / 导入替换时在事务内用 SQL 重算一次（O(分支消息数)，仅低频操作）。
  - `GET /api/conversations/:id` 直接返回 `stats`，前端不需要下载整个历史即可展示上下文占用、首字延迟、输出速度、缓存命中率。
- `imported_from_json` 可用 SQLite 生成列或额外 `imported_engine / imported_external_id` 列加索引，加速导入扫描去重（当前 `scan()` 只遍历 `listMeta()`，单表查询本身已极快）。

#### 3.2.4 子代理运行记录

```sql
CREATE TABLE subagent_runs (
  id TEXT PRIMARY KEY REFERENCES transcripts(id) ON DELETE CASCADE,
  parent_conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  parent_subagent_id TEXT REFERENCES subagent_runs(id) ON DELETE CASCADE,
  parent_call_id TEXT NOT NULL,
  title TEXT NOT NULL,
  task TEXT NOT NULL,
  read_only INTEGER NOT NULL DEFAULT 0,
  background INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL,
  depth INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,                     -- running / done / cancelled / error
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  duration_ms INTEGER,
  summary TEXT,
  error TEXT,
  steps INTEGER,
  usage_json TEXT,                          -- SubagentUsage
  last_activity TEXT,
  current_tool TEXT,
  archived_at INTEGER
);
CREATE INDEX idx_subagent_runs_conv ON subagent_runs(parent_conversation_id, started_at);
CREATE INDEX idx_subagent_runs_parent_sub ON subagent_runs(parent_subagent_id);
CREATE INDEX idx_subagent_runs_status ON subagent_runs(status);
CREATE INDEX idx_subagent_runs_archived ON subagent_runs(archived_at) WHERE archived_at IS NOT NULL;
```

- `SubagentManager.init()` 不再读整个 `subagents.json` 并整表重写：`UPDATE subagent_runs SET status='error', error=..., finished_at=?, duration_ms=? WHERE status='running'` 一条 SQL 清理重启残留。
- 子代理 fork：单事务插入新 `transcripts`（`kind='subagent'`, `owner_conversation_id` 复用当前会话）+ 复制分支 `transcript_entries` + 复制 `entry_images` 引用 + 插入 `subagent_runs` 副本，图片零拷贝。
- 删除对话 / 删除子代理：`DELETE FROM transcripts WHERE id IN (...)` 级联删除子代理 run + 条目 + 图片映射，事务内回收孤儿 blob；不再逐个 `rm(${id}.jsonl)`。

#### 3.2.5 会话周边与全量业务表

核心对话域一起进入 SQLite，享受外键级联和单事务一致性：

```sql
CREATE TABLE conversation_todos (
  conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  items_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE inbox_items (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  source_id TEXT,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE INDEX idx_inbox_conv ON inbox_items(conversation_id, delivered_at);
CREATE INDEX idx_inbox_undelivered ON inbox_items(conversation_id) WHERE delivered_at IS NULL;

CREATE TABLE letters (
  id TEXT PRIMARY KEY,
  from_conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  to_conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  wait INTEGER NOT NULL DEFAULT 0,
  hop INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  reply TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  replied_at INTEGER
);
CREATE INDEX idx_letters_created ON letters(created_at DESC);

CREATE TABLE prompt_history (
  workspace_key TEXT NOT NULL,               -- workspaceId 或 'global'
  seq INTEGER NOT NULL,
  text TEXT NOT NULL,
  refs_json TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (workspace_key, seq)
);

CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT,
  prompt TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  model TEXT,
  thinking_level TEXT,
  reuse_conversation INTEGER NOT NULL DEFAULT 0,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_run_at INTEGER,
  last_status TEXT,
  next_run_at INTEGER
);
CREATE TABLE schedule_runs (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  error TEXT
);
CREATE INDEX idx_schedule_runs_schedule ON schedule_runs(schedule_id, started_at DESC);

CREATE TABLE import_runs (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  engine TEXT NOT NULL,
  data_json TEXT NOT NULL                  -- 完整 ImportRunRecord（applied/skipped/failed 明细）
);
CREATE INDEX idx_import_runs_at ON import_runs(at DESC);

CREATE TABLE memories (
  scope_key TEXT PRIMARY KEY,               -- 'global' 或 'workspace:<id>'
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,                       -- local / ssh
  archived_at INTEGER,
  ssh_json TEXT,                            -- SshWorkspaceInfo（不含明文密钥）
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE ssh_connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  username TEXT NOT NULL,
  auth_type TEXT NOT NULL,
  private_key_path TEXT,
  has_secret INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE app_secrets (
  key TEXT PRIMARY KEY,                     -- 例如 'workspace:<id>:password' / 'ssh:<id>:passphrase'
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE app_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

- 取舍：`conversation_todos / import_runs / app_settings` 保留单列 JSON（整体读写、无需按字段检索）；其余关系域（收件箱、信件、定时任务、历史、子代理）拆列并加索引，侧栏计数、定时触发查询、清理都是单条 SQL。
- `prompt-history` 仍按每 workspace 保留最多 100 条：插入新记录 + `DELETE ... WHERE seq NOT IN (SELECT seq ... ORDER BY seq DESC LIMIT 100)` 同一事务裁剪。
- 主键关联 `conversations` 的表全部带 `ON DELETE CASCADE`（`schedule_runs.conversation_id` 用 `SET NULL` 保留运行记录），`conversations.remove` 不再靠 `main.ts` 里多个 listener 逐个清理待办/收件箱/信件等。
- 运行中清理仍保留必要步骤：`ConversationsService.remove` 先触发 `onBeforeDelete` 清理（`chat.release(id)`、等待/取消子代理 live 运行，避免 aborted 子代理晚到写回已删除转录），然后再执行数据库级联删除事务；子代理运行清理从「逐个删文件」变成单事务级联。
- `JsonFile` 类在完成迁移后从业务模块移除（仅迁移器/测试夹具可直接读文件）；`data/app.lock` 保持文件实现（跨进程单实例锁需要原子创建文件）。

#### 3.2.6 FTS5 全文搜索

```sql
CREATE VIRTUAL TABLE transcript_entries_fts USING fts5(
  text_content,
  content='transcript_entries',
  content_rowid='rowid',
  tokenize='trigram'
);

-- 标准 external content FTS5 三触发器（insert / delete / update）
CREATE TRIGGER transcript_entries_fts_ai AFTER INSERT ON transcript_entries BEGIN
  INSERT INTO transcript_entries_fts(rowid, text_content)
  SELECT new.rowid, new.text_content WHERE new.text_content <> '';
END;
CREATE TRIGGER transcript_entries_fts_ad AFTER DELETE ON transcript_entries BEGIN
  INSERT INTO transcript_entries_fts(transcript_entries_fts, rowid, text_content)
  SELECT 'delete', old.rowid, old.text_content WHERE old.text_content <> '';
END;
CREATE TRIGGER transcript_entries_fts_au AFTER UPDATE OF text_content ON transcript_entries BEGIN
  INSERT INTO transcript_entries_fts(transcript_entries_fts, rowid, text_content)
  SELECT 'delete', old.rowid, old.text_content WHERE old.text_content <> '';
  INSERT INTO transcript_entries_fts(rowid, text_content)
  SELECT new.rowid, new.text_content WHERE new.text_content <> '';
END;
```

- 使用 `trigram` 分词器支持中文子串与英文子串查询（SQLite 3.54 已验证可用；若目标 Node 版本的 SQLite 编译未启用 FTS5/trigram，启动迁移时检测 `sqlite_compileoption_used('ENABLE_FTS5')` 并降级为 `LIKE` 查询，不影响主存储）。
- 只索引用户/助手可见文本 `text_content`（标题可走 `conversations.title LIKE` 或额外 FTS 表），避免 tool 大输出造成写放大；支持短查询（<3 字符）走 `LIKE` 标题/预览兜底。
- 新增接口 `GET /api/search/messages?q=&workspaceId=&conversationId=&limit=&beforeSeq=`：FTS 命中 `rowid` 回表联查 `transcripts / conversations`，返回 `{ conversationId, title, entryId, seq, role, snippet, timestamp }`；结果按 `timestamp DESC` 截断分页。现有侧栏搜索可以继续先按本地摘要过滤，后续接入服务端 FTS 替换全量搜索。

### 3.3 服务层职责与数据访问边界

**唯一组合根 `apps/server/src/main.ts`** 创建 `const db = openDatabase(config.dataDir)`，把数据库/仓储注入各服务；模块不互相 `new`、不各自打开连接：

| 模块 | 改造后数据访问 |
| --- | --- |
| `ConversationsService` | 只依赖 `TranscriptRepository / ConversationRepository`；`list()` 单 SQL 查询 `conversations`；`getMeta()`；`getPage(id, { beforeSeq, limit })`；`getMessages(id)`（给 links `read_conversation` 用，SQL 取分支全部或截断）；`getEntryImage()`；`create/fork/update/remove/import` 全部事务化；不再有 `transcriptPath()`、`readEntries()`、`summaryCache`、`imageCache` |
| `ChatRuntime` | 构造注入 `TranscriptRepository`；`openTranscript(conversationId, cwd)` 调用 `repo.openForSession(conversationId, cwd, { leases, owner })` 得到 `SqliteTranscript`；不再 `Transcript.open(filePath)` / `Transcript.create(filePath)`；`reaskTurn` 调 `repo.rewindBefore(conversationId, entryId)`（事务删除目标及后缀并更新 leaf/摘要/统计），不再手写 `rewindTranscriptFile` |
| `SubagentManager` | `subagent_runs` SQL 读写（列表/树/状态/归档/删除）；子代理转录走 `repo`（`kind='subagent'`，`owner_conversation_id` 归属）；`init()` 单条 UPDATE 修复残留 running |
| `ConversationLinkService` | `letters` 表；`read_conversation` 用 `ConversationsService.getMessages()`；信件裁剪/状态更新 SQL |
| `InboxService` | `inbox_items` 表；`undelivered` / `counts` 走部分索引 SQL |
| `TodoService` | `conversation_todos` 表；随对话级联删除，可移除 `removeForConversation` 手动清理 |
| `PromptHistoryService` | `prompt_history` 表，事务追加 + 裁剪 100 条 |
| `SchedulesService` | `schedules` / `schedule_runs` 表；`init()` 一条 UPDATE 处理中断的 running 记录 |
| `ImportService` | `import_runs` 表；导入写入通过 `ConversationsService.createImported/replaceImported`（内部 `repo.replaceTranscript` 单事务） |
| `MemoryService` | `memories` 表 |
| `WorkspaceService` | `workspaces` / `ssh_connections` / `app_secrets` 表；保持现有密码边界与 path 校验逻辑不变 |
| `SettingsService` | `app_settings` 单行 JSON 列；保留现有 normalize/migrate 逻辑（读写对象不变） |
| `AttachmentsService` | 不变：工作区 `.app/uploads/` 文件 + OCR 缓存仍走工作区文件/内存；构建的图片内容块由 `SqliteTranscript.appendMessage` 自动拆到 `blobs` |

### 3.4 Engine `TranscriptStore` 适配（核心细节）

`SqliteTranscript implements TranscriptStore`，由 `TranscriptRepository.openForSession()` 创建并在回合结束时 `release()`：

- **打开**：单连接下先校验写入租约（沿用进程内 `TranscriptLeaseRegistry` 语义，key 改为 `transcriptId`，错误文案中的 storage key 用 id 表示）；查询 `transcripts` 行校验 `schema_version`，不存在可创建（仅 conversation 创建/chat 首次打开时按现有 fail-closed 规则）；`SELECT ... FROM transcript_entries WHERE transcript_id=? ORDER BY seq` 载入内存 `entries / byId / leafId`。**不加载图片 BLOB**，只保留带 `data: ""` 占位的条目。
- **`appendMessage(message)`**：从 message 抽取 image 块：
  - 计算每个 image 的 sha256，写入/忽略 `blobs`，写 `entry_images`；
  - message JSON 中 image.data 置空；
  - 生成 entry（`id/parentId/seq/timestamp/type/role/text_content/message_json`），**单事务**插入 `transcript_entries`、更新 `transcripts.leaf_entry_id/entry_count/message_count/updated_at`、更新 `conversations.preview/message_count/stats_json/updated_at`；同步更新内存 entries。
  - 返回给 engine 的 `TranscriptMessageEntry` 使用原始（含图片 data）`message`（`AgentSession` 需要它继续推进上下文；与旧 `Transcript.appendMessage` 返回一致）。
- **`appendCompaction` / `appendCustom`**：单事务插入对应类型条目并推进 leaf；memory 同步。
- **`getBranchPath(targetLeafId)` / `getActiveMessages()`**：按内存 `parentId` 回溯路径（与现实现逐行一致）；需要对路径中 `type='message'` 且带 image 块的条目回填 base64 时，按需查询 `entry_images JOIN blobs`（可加内存缓存 map `entryId -> hydrated message`，写入后失效该条目）把 `data` 填回，然后交给 `projectMessages`。只有带图片的条目产生额外查询，纯文本对话零开销。
- **`getEntries()`**：返回内存中的条目（图片 data 保持占位，因为 engine 只在内部压缩路径用 branch path；如需完整 message 用 `getActiveMessages`）。
- **`release()`**：释放写入租约；不关闭共享数据库连接。
- **fork**：不在 engine 端口里做文件 fork，改由 `TranscriptRepository.forkConversation(sourceId, leafId, newId, meta)` 单事务：
  1. 查源当前分支 `seq <= sourceLeafSeq`（或按 leaf 回溯得到的路径）；
  2. 插入新 `transcripts` 行（新 id，`session_id=newId`，`schema_version` 继承，`cwd` 继承，`parent_session=sourceId`）；插入新 `conversations` 行（复制 model/permission/workspaceId，标题/`forked_from=sourceId`）；
  3. `INSERT INTO transcript_entries (...) SELECT newId, seq, id, parent_id, ... FROM transcript_entries WHERE transcript_id=sourceId AND seq <= leafSeq ORDER BY seq`（保留原 entry id，与旧 fork 行为一致）；
  4. `INSERT INTO entry_images (...) SELECT newId, entry_id, image_index, blob_hash FROM entry_images WHERE transcript_id=sourceId AND entry_id IN (SELECT id FROM transcript_entries WHERE transcript_id=sourceId AND seq<=leafSeq)`——图片零拷贝，blob 引用共享；
  5. 按分支重新计算 `entry_count/message_count/preview/stats_json`（或在步骤 3 后由 SQL 聚合）；
  6. FTS 触发器随条目 INSERT 自动建索引。
- **reask / rewind**：`TranscriptRepository.rewindBefore(transcriptId, entryId)` 单事务：校验 `entryId` 在当前活跃分支且 role=user（与现 `reaskTurn` 错误码一致）；计算保留前缀（`seq < target.seq` 或按路径保留 set）；删除 `transcript_entries WHERE transcript_id=? AND seq >= target.seq`（级联 `entry_images`）；更新 `transcripts.leaf_entry_id` 为前一条、`entry_count/message_count`；重算 `conversations.preview/stats_json`；回收孤儿 blob；FTS 触发器随 DELETE 清理索引。内存 `SqliteTranscript` 在 `rewind` 之后不被复用（当前 reask 在打开旧 transcript 后直接走新 turn，旧 session 丢弃）。
- **import replace**：`replaceTranscript(transcriptId, entries)` 在单事务内先删除该转录已有 entries/images（级联清理），再按顺序批量插入新 entries（图片抽 blob、FTS 触发器），重算摘要/统计/计数；`createImported` 在同一事务里建 `transcripts + conversations` 与全部 entries，失败整体回滚，满足当前「绝不留下半截数据」约束。
- **依赖闭合**：engine 不改端口定义、不引入 SQLite 依赖；`TranscriptStore` 仍是构造参数端口，符合 `docs/design-philosophy.md`「端口闭合」「engine 零 npm 依赖」；「转录是事实源」升级为「SQLite 中的 transcripts/transcript_entries/blobs 是事实源」。

### 3.5 API / Protocol 与前端分页

SQLite 的随机访问价值必须通过**真正的服务端分页**兑现，否则前端仍一次拉全量文本，收益减半。

#### Protocol 新增/调整（`packages/protocol`）

```ts
export interface MessageEntry {
  id: string;
  message: ChatMessage;
  seq?: number;                 // 可选：分页游标与稳定排序
}

export interface ConversationDetail extends Conversation {
  /** 兼容字段保留为空数组或旧调用按需返回；Web 改用分页接口 */
  messages?: ChatMessage[];
  entries: MessageEntry[];      // 最新一页（新接口/默认 detail 兼容）
  preview: string;
  messageCount: number;
  totalEntries?: number;
  hasEarlier?: boolean;
  nextBeforeSeq?: number | null;
  leafId?: string | null;
  stats?: SessionStatsPayload;  // 服务端预计算的状态栏统计
}

export interface ConversationEntriesPage {
  entries: MessageEntry[];
  hasEarlier: boolean;
  nextBeforeSeq: number | null; // 请求更早一页时作为 beforeSeq 传入
  totalEntries: number;
  leafId: string | null;
  messageCount: number;
  stats?: SessionStatsPayload;
}
```

#### 服务端接口

- `GET /api/conversations`：SQL 查 `conversations`（`ORDER BY updated_at DESC`）+ 内存 `running`；无任何转录读盘。
- `GET /api/conversations/:id`：返回元数据（含 `preview`、`messageCount`、`stats`、`leafId`），不再默认读全量条目；兼容旧客户端可通过 `?includeEntries=1&limit=80&beforeSeq=` 返回一页。
- `GET /api/conversations/:id/entries?limit=80&beforeSeq=<seq>`：
  - `limit` 默认 80，上限 500；`beforeSeq` 省略表示最新一页；
  - 查询 `SELECT seq,id,parent_id,type,timestamp,role,message_json FROM transcript_entries WHERE transcript_id=? AND seq <= validLeafSeq AND seq < beforeSeq ORDER BY seq DESC LIMIT ?`，反转为时间正序返回；条目 `message_json` 已是去 image data 的占位版本；
  - 返回 `hasEarlier`（是否还有更早 seq）与 `nextBeforeSeq = entries[0].seq`；`totalEntries / messageCount / stats` 来自 `transcripts / conversations` 单行；
  - 任何对话长度下只读 O(limit) 字节（B-tree 索引范围扫描），无全表/全文件解析。
- `GET /api/conversations/:id/entries/:entryId/images/:index`：主键查 `entry_images JOIN blobs`，支持 `ETag / If-None-Match` → 304；删除现有内存图片缓存逻辑（`EntryImageCache` 可删除或仅保留为 HTTP 层小 LRU，BLOB 查询本身已是微秒级）。
- `GET /api/subagents/:id` 返回 run + 最新一页；新增 `GET /api/subagents/:id/entries?limit&beforeSeq` 同分页协议；图片路径同现有 `/api/subagents/:id/entries/:entryId/images/:index`。
- `GET /api/search/messages?q=&workspaceId=&conversationId=&limit=&beforeSeq=`：FTS5 全文搜索（见 3.2.6）。
- 现有 `POST /api/conversations/:id/fork`、`/messages/:entryId/reask`、导入/删除等请求/响应形状保持不变，由 service 内部事务实现。

#### 前端（`apps/web`）

- `ChatView` 的 `refreshDetail` 改为加载元数据 + 最新一页；新增 `useConversationEntries(conversationId)` 维护已加载的页：
  - 初始仅拉最新页 `limit=80`；`hasEarlier` 时顶部「显示更早的 N 条消息」按钮调用 `loadEarlier` 拉 `beforeSeq=nextBeforeSeq`，与内存中已有 `entries` 按 `seq` 合并（`visibleEntries / displayItems / capsuleRenderItems / toolResults / toolDurations / finalAssistantIds` 全部基于合并后的已加载数组派生，保证跨页边界的胶囊流/安静折叠分组仍然连续正确）；
  - 已加载页做**会话内内存缓存**（LRU 少量会话 + 切回对话可立即显示）；切换对话、fork/重问/删除时清空对应缓存；
  - 移除现有 `useTranscriptWindow` 的本地切片职责（保留可作为单页内超大项的二次保护，或删除）；窗口由服务端游标分页承担；
  - 流式 `assistant_message` 事件仍可乐观追加一条（`seq` 暂用 undefined，turn_end 后拉最新页按 id 去重替换）；`turn_start` / `turn_end` / WebSocket 重连只刷新**最新一页**和元数据，不再重拉整个对话；
  - 状态栏 `onStatsChange` 直接使用服务端返回的 `stats`（`liveResponseMs` 仍由实时事件覆盖首字延迟）；重问/分叉后的统计随新页响应更新。
- `SubagentConversation` 同步改为分页接口 + `loadEarlier`。
- 侧栏搜索可渐进升级：先保留现有基于摘要的本地过滤，再接 `GET /api/search/messages` 显示正文命中列表并跳转到对应对话/条目（后续迭代，不阻塞存储切换）。

### 3.6 迁移方案（旧数据 → SQLite）

**原则：只做一次性迁移，不双写；旧文件先完整备份，迁移成功验证后才归档，失败可原样回退。**

1. **触发时机**：启动时获取实例锁后，若 `data/app.db` 不存在而后端旧文件（`conversations.json` / `conversations/` / `subagents/` 等）存在，自动执行迁移；也提供独立命令 `npm start -- migrate --data-dir <dir>` / `--dry-run` 供用户在停服时预先检查。已存在 `app.db` 时完全忽略旧文件。
2. **在临时库构建**：创建 `data/app.db.migrating`，按当前 schema 建表迁移，避免污染正式库、便于原子替换。
3. **逐类导入**：
   - `conversations.json` → `conversations` 元数据行（先建对应 `transcripts` 行，再建 conversation 行）；
   - `conversations/<id>.jsonl` → 逐行读取 header 校验 `schemaVersion`（沿用现有 fail-closed 版本门禁；坏尾行/无法解析行按旧 `readEntries` 行为跳过并记录警告）；条目写入 `transcript_entries`；`image` block 解码写入 `blobs / entry_images` 占位；重建 `leaf_entry_id`（最后一条有效条目）与 `parent_session/cwd`；
   - 重算每条会话的 `message_count / preview / stats_json`；
   - `subagents.json` + `subagents/<id>.jsonl` → `transcripts(kind='subagent', owner_conversation_id=parentConversationId)` + `subagent_runs` + 条目/图片；重建父子 run 关系；
   - 其余 JSON 文件（`todos.json`、`inbox.json`、`links.json`、`prompt-history.json`、`schedules.json`、`schedule-runs.json`、`imports.json`、`memory.json`、`workspaces.json`、`ssh-connections.json`、`secrets.json`、`settings.json`）按对应表逐条转换；缺失/空文件视为空表；
   - 缺失转录文件的历史会话：创建空 `transcripts` 行（兼容旧 `readEntries` 返回空的行为），并记录迁移报告；
   - FTS 触发器随插入自动维护，或迁移时先 `DROP` 后批量导入再 `INSERT INTO transcript_entries_fts(transcript_entries_fts) VALUES('rebuild')` 以加速大库。
4. **验证**：对临时库执行 `PRAGMA integrity_check`、`PRAGMA foreign_key_check`；逐项对比迁移前后会话数、每条分支条目数、图片哈希/数量、摘要/计数、子代理 run 数、其他表行数；全部通过才继续。
5. **原子切换**：关闭临时库，重命名 `data/legacy-json-<timestamp>/` 归档所有旧样式的 JSON/JSONL（保留备份，不删除）；将 `app.db.migrating` 原子重命名为 `data/app.db`；`VACUUM INTO` 备份一份初始库到 `data/backups/`（可选）。若任何一步失败：删除 `app.db.migrating`，保留/恢复旧文件，启动失败并输出明确错误（不半迁移启动）。
6. **导入/导出兼容**：外部引擎导入适配器（pi/claude/codex/agy/opencode/dsh）继续只读外部文件/SQLite；用户导出 Markdown/JSONL 的格式保持不变，导入文本仍写入 SQLite；旧 JSONL 备份可作为未来 `import legacy` 命令的输入（非必需运行时能力）。

### 3.7 性能与可靠性清单（为什么这是「高效」方案）

- **索引化读取**：详情分页 `(transcript_id, seq)`、活跃分支不递归、图片 `(transcript_id, entry_id, image_index)`、侧栏 `conversations(updated_at DESC)`、子代理树 `(parent_conversation_id, started_at)`、收件箱/信件/定时任务均有覆盖索引；不存在全表/全文件解析。
- **单事务原子性**：追加消息 = entry INSERT + transcript leaf/计数 UPDATE + conversation 摘要/统计 UPDATE（+ 可选 blob/entry_images），要么全成功要么全回滚；fork/rewind/replace/delete 均单事务。
- **sync SQLite 在单进程事件循环中的优势**：无需线程池/连接池/ORM，预编译语句 + page cache + mmap，微秒级读写；事务保持短小，迁移等离线任务分批。
- **写路径最小化**：消息 JSON 只序列化一次；图片只在首次出现写 BLOB（sha256 去重），不把 base64 写进 `message_json`；FTS 只索引短文本 `text_content`；不在热路径做全量重算。
- **删除与回滚安全**：外键级联 + 孤儿 blob 回收；迁移临时库 + 校验 + 原子 rename + 旧数据归档；schema 版本与转录版本都 fail-closed；定期/退出 WAL checkpoint、可选 `PRAGMA optimize`。
- **备份/搬迁简单**：单文件 `app.db` + `VACUUM INTO`；旧 `data/` 目录备份保留用于回退。

## 4. 备选方案与取舍

| 方案 | 取舍 |
| --- | --- |
| **SQLite 为主 + 服务端游标分页（本方案）** | 读写 O(log n + limit)，支持 FTS/事务/级联/单文件备份；需适配 `TranscriptStore`、重写服务数据访问与迁移器，一次性成本最大但彻底 |
| JSONL 继续为主 + SQLite 只做索引/搜索 | 可渐进，但双写同步复杂、索引可能漂移、仍需解析 JSONL；与「彻底切换」目标不符，不选 |
| JSONL 转每会话 SQLite 小库 / 每会话独立库 | 隔离好但跨会话查询、侧栏汇总、FTS 搜索、统一备份困难；数据库文件数量膨胀，不选 |
| SQLite 存 entry 但图片继续 base64 内联 JSON | 改动最小但大图片仍拖慢写事务/DB 膨胀/每次读取复制 base64；不选内容寻址 BLOB + 映射 |
| 原生 `node:sqlite` vs `better-sqlite3` | `node:sqlite` 零 npm 依赖、仓库已有使用先例、与 Node 版本绑定；`better-sqlite3` 更快一点但引入原生编译和额外二进制，不选 |
| SQLite 单连接同步 vs worker 线程/连接池 | 单进程本地应用写少读多、同步 API 简单可靠；遇到极端大查询阻塞再考虑异步 worker 只读连接（当前索引化查询已很小） |
| `parent_id` 树 + 递归 CTE 分页 vs 追加链 + `seq` 索引 | 当前无同转录分支切换，追加链等价且避免深递归；保留 `parent_id/leaf` 兼容引擎树与未来扩展 |

## 5. 风险与边界情况

1. **迁移完整性**：旧 JSONL 可能有坏行/截断尾行/不支持的 `schemaVersion`。迁移按旧 `Transcript.open` 的 fail-closed 语义：头版本不认识或空文件 → 该会话迁移失败并记录报告，保留旧文件不归档删除直到用户确认；坏条目行跳过并警告。临时库构建失败不触碰正式库与旧文件。
2. **`node:sqlite` 版本与 API**：项目要求 Node >=22.19；Node 22 的 `node:sqlite` 可能处于 experimental 并打印警告，实施前在 22.19 与 26 上跑通 `DatabaseSync`、`prepare`、`iterate/all/run`、事务、`BACKUP`/`VACUUM INTO` 所需 API。FTS5 trigram 不可用时自动降级 `LIKE` 并记录。
3. **事件循环阻塞**：`DatabaseSync` 同步执行；通过索引化查询、分页上限（`limit<=500`）、短事务、迁移 fail 前停服构建、超大导入分批事务缓解。图片接口最多返回单张 inline 图片（现有 5MB 上限）不会有 GB 级 BLOB 返回。
4. **并发写与崩溃**：单进程 + 实例锁 + WAL；`BEGIN IMMEDIATE` 事务；事务内不 `await` 异步 IO（避免重入交错），SQLite 写操作全部同步完成后再 `await` 外部操作；崩溃由 WAL 自动恢复。子代理与主对话共享同一连接，写事务天然串行。
5. **引擎内存/租约语义**：`SqliteTranscript.release()` 必须像旧 `Transcript` 一样在 `AgentSession.dispose` 时释放写租约，不能关闭共享 DB；会话打开时仍 fail-closed 处理 `transcript_held`、版本不匹配、缺失转录。`fork` 后新转录 `transcripts.parent_session` 与旧 `header.parentSession` 行为兼容。
6. **图片回填一致性与孤儿清理**：`entry_images` 必须严格对应 `message_json` 中 image 块顺序；迁移与导入用同一抽取函数（按 content 顺序、跳过空 data 之外不跳索引）。fork 共享 blob 引用，删除/重写后在事务内清理孤儿；`blobs` 无引用清理需避免误删并发事务中刚插入的 blob（单连接事务串行保证安全）。
7. **用户图片上传文件 vs 转录 BLOB 双份体积**：`.app/uploads/` 仍保留工作区文件供文件管理/引用预览，转录 BLOB 保证对话自包含；相同内容按 hash 去重，但无法自动引用外部可删文件（工作区文件可能被用户删改，不适合做转录事实源）。在文档中明确此取舍；如未来磁盘敏感可在 UI 提供数据库维护命令（`VACUUM` / blob 统计）。
8. **删除顺序**：`ConversationsService.remove` 必须先同步触发 `onBeforeDelete`（`ChatRuntime.release` 中止运行、`SubagentManager` 停止并等待子代理收尾），再执行数据库级联删除事务，避免运行中的子代理/模型回调晚到写入已删除转录或 FTS。`onDeleted` 旧监听器清理逻辑简化，保留外部扩展钩子。
9. **旧测试夹具**：服务端现有测试常直接写 `conversations.json` / 调用 `transcriptPath` / 访问 `detail.messages`。实施时同步重写测试辅助函数为打开临时 SQLite 库 + repository 夹具，并保留一个迁移兼容测试用旧 JSONL 夹验证自动迁移；engine 文件 `Transcript` 及其单元测试保留不动（作为端口参考实现/导入导出可选）。
10. **Windows 文件重命名**：迁移临时库关闭所有语句后 `rename`；若目标 `app.db` 已存在不会走迁移路径。`data` 路径大小写/锁文件与现有 `PathGuard` 无关。
11. **后期 schema 演进**：所有新表/列只通过 `schema.ts` 的递增迁移脚本变更；迁移脚本在 `transaction` 中执行；启动 fail-closed 检查 `user_version > CURRENT`；测试覆盖「从 v1 迁移到最新」。

## 6. 验证计划

### 单元 / 集成测试（Vitest，`apps/server` 与 `packages/engine` 相关）

- **Transcript 行为对齐**（旧实现 vs `SqliteTranscript` 参数化同套用例）：appendMessage/Compaction/Custom、parent 链、`getEntries`、`getBranchPath`、`getActiveMessages`、`projectMessages` 重放、压缩后上下文、fork 分支、release 租约、版本不匹配 fail-closed；`compaction` 与 `custom` 条目持久化恢复。
- **Repository 事务**：create/fork/rewind/import replace/delete；摘要 `preview/message_count`、`stats_json` 在追加/assistant usage/timing/rewind/fork 后与 `deriveSessionStats` 期望一致；删除级联清理子代理/待办/收件箱/信件/图片/FTS；孤儿 blob 回收；fork 图片共享零拷贝且字节一致。
- **图片**：base64 抽取→sha256 去重→entry_images 顺序→回填 `getActiveMessages` 字节一致；BLOB 接口 `ETag`/304/坏 index 404/大图片；迁移旧 JSONL 含多图。
- **分页**：0/1/79/80/81/500/5000 条、带 compaction/custom 条目、reask 后缩短、fork 后分支、并发 append 后尾页刷新；每页无重复无遗漏、`nextBeforeSeq` 游标正确、任意 `limit` 上限 clamp；对比一次性全量结果的顺序与内容一致。
- **FTS**：中文子串/英文/短查询/标题搜索/带 workspace 过滤/分页；删除与 rewind 后索引不残留；重建索引结果一致；trigram 不可用降级路径。
- **迁移器**：完整旧 `data/` 夹具（多对话、分支文件、坏行、缺转录、子代理、图片、全部 JSON 文件、archived/imported/schedule 字段）→ 迁移成功、数量/哈希/摘要一致、旧文件归档、重复启动不重复迁移、迁移失败回滚且旧文件完好、`--dry-run` 不写正式库。
- **服务模块回归**：现有 conversations/import/subagents/links/inbox/todos/schedules/settings/prompt-history/memory/workspaces 测试全部改为临时 SQLite 夹具并保持行为断言；`import/service.test.ts` 的 `detail.messages` 适配新 service/repository 契约。
- **Web/协议**：分页 hooks 纯函数（合并去重、游标推进、切换对话清缓存）+ 组件级基本渲染；`npm run typecheck`、`npm test`、`npm run build`。

### 端到端 / 性能 / 发布验证

- 启动真实服务，用旧 `data/` 副本执行自动迁移；打开长对话验证初始只加载一页、点「显示更早」逐页请求（Network 面板确认只传当前页 entries，无全量 transcripts），图片只在视口附近加载且命中 304/缓存；流式回答期间只刷新尾页；重问/分叉/删除/子代理/定时任务/导入/设置/搜索全部走通。
- 性能基准脚本（固定生成 10k 条消息 / 1000 轮 / 100 张 1MB 图片）：迁移耗时与峰值内存、冷启动打开最新页 P95、`GET /api/conversations`、追加消息延迟、FTS 搜索、删除+blob 回收耗时、`app.db` 大小与 WAL checkpoint 行为；结果记录到实施记录。
- 破坏性场景：进程中断于写事务、DB 文件损坏、DB 被更新版本升级（`user_version` 过高）、旧 JSONL 坏头版本、磁盘满/只读目录；启动给出明确错误且不覆盖/不丢数据。
- 迁移发布步骤：备份旧 `data/` → 停服 → 升级代码启动自动迁移（或 dry-run 先检查）→ 检查 UI/API → 保留 legacy 备份一个版本周期 → 后续移除旧路径代码。

## 7. 实施阶段与验收（实现后补充实施记录）

1. **阶段 0：基础设施与核心仓储**
   - `infra/db/{database,schema,migrate-legacy,transcript-repository,sqlite-transcript}.ts` + 单元/迁移测试；`main.ts` 注入单例 DB。
   - 验收：临时库/迁移器测试通过，engine 端口检查与现有 engine 测试不破。
2. **阶段 1：对话域切主存储**
   - `ConversationsService / ChatRuntime / SubagentManager / Links / Inbox / Todos / Import / PromptHistory` 切 SQLite；移除 JSONL/JSON 读写路径及文件 lease 细节；分页/图片接口完成。
   - 验收：上述服务端测试全部通过；启动日志确认不再触碰旧数据文件；API 行为回归。
3. **阶段 2：前端真正分页 + 状态栏统计服务端化**
   - `protocol` 分页/统计类型、`useConversationEntries`、`ChatView / SubagentConversation` 初始页 + 加载更早 + 流式尾页刷新、图片 ETag 配合、`stats` 直出。
   - 验收：长对话 Network 只请求分页数据、构建/浏览器 E2E 通过。
4. **阶段 3：其余业务数据切 SQLite + FTS 搜索**
   - `Schedules / Memory / Workspaces / Settings / ImportRuns` 表迁移；FTS API 与侧栏接入；移除全部运行时 `JsonFile` 使用；`JsonFile` 仅保留给迁移测试或删除。
   - 验收：无任何运行时 JSON/JSONL 读写（除外部导入/导出与 ACP 私有目录）；全部测试/构建/E2E/性能基准通过。
5. **阶段 4：清理与文档**
   - 移除旧文件路径/缓存（`summaryCache`、`imageCache`、`stripImageData` API 层残留、`useTranscriptWindow` 若已被服务端分页替代）、更新 `README.md` / `docs/design-philosophy.md` / `docs/project-outline.md` / `docs/common-components.md`，记录本设计实施偏差与性能结果。

**最终不变量**：`data/app.db`（SQLite，WAL）是 app 全部业务数据的唯一事实源；对话转录仍是 append-only 树形事实源，引擎投影只有 `projectMessages` 一条路径；图片按内容哈希存 BLOB，API 永不内联 base64；前端只按需分页读取；删除与迁移都有事务和备份兜底。

## 8. 实施记录（2026-12-17）

已完成：

- `apps/server/src/infra/db/`：`schema.ts`（全部业务表 + FTS5 trigram 外内容表与触发器 + `user_version` 迁移）、`database.ts`（`AppDatabase` / `node:sqlite` 单连接 / `BEGIN IMMEDIATE` 事务 / PRAGMA）、`transcript-repository.ts`（`TranscriptRepository` + `SqliteTranscript`、分页、图片内容寻址 BLOB、fork/rewind/import 替换/级联删除/摘要与统计增量维护/FTS 搜索）、`migrate-legacy.ts`（临时库构建、校验、原子替换、旧文件归档到 `data/legacy-json-<时间>/`）、`index.ts`（`openAppDatabase` 自动迁移）。
- 服务层全部切 SQLite：`ConversationsService`（SQL 元数据/摘要/分页/图片/事务 fork/remove）、`ChatRuntime`（`SqliteTranscript` 适配 `TranscriptStore`，reask 走 `rewindBefore`）、`SubagentManager`（`subagent_runs` SQL 与子代理转录，init 单条 UPDATE 修复 running）、`ConversationLinkService`、`InboxService`、`TodoService`、`PromptHistoryService`、`SchedulesService`、`ImportService`、`MemoryService`、`WorkspaceService`（SQL 适配层归一化写入 workspaces/ssh_connections/app_secrets）、`SettingsService`（`app_settings` JSON 行）。移除运行时 `JsonFile` 使用与 `infra/json-file.ts`、旧 `infra/entry-images.ts` 文件缓存。
- 接口与前端：`GET /api/conversations/:id`（元数据 + `stats`/`leafId`）+ `GET /api/conversations/:id/entries?limit&beforeSeq`（游标分页）、子代理同构分页接口、图片接口 ETag/304、`GET /api/search/messages` 全文搜索；`ChatView` / `SubagentConversation` 初始只拉最新 80 条，`显示更早的消息` 按 `beforeSeq` 请求更早页并补偿滚动位置，流式/轮次结束只刷新尾页并按 `seq` 去重合并（`entry-pages.ts`）；状态栏直接使用服务端统计；移除 `useTranscriptWindow` 本地窗口 hook。
- CLI：`migrate`（显式迁移并输出计数）、`backup`（`VACUUM INTO` 到 `data/backups/`）。
- 文档：README、design-philosophy、project-outline、common-components 已同步。

与设计的偏差/后续：

- 非核心 JSON 域中 `workspaces/ssh_connections/app_secrets/settings/todos/import_runs` 用 SQLite 表（部分保留 JSON 列）但服务层为减少改动使用「读表→整体写回」适配层，而不是逐字段 UPDATE；单用户本地规模下足够，后续如需高频并发可改为细粒度 SQL。
- `GET /api/conversations/:id` 元数据仍返回空 `entries/messages` 字段以兼容协议形状；Web 端合并元数据与 `/entries` 页。
- ACP 私有账本（`data/acp/`）与 `known_hosts.json` 按设计边界保留文件存储。
- 未实现独立 `migrate --dry-run` 参数（`migrate` 本身只构建临时库并在校验后替换；失败会保持旧文件不变）；作为后续可选增强。
- 验证：`npm run typecheck`、`npm test`（58 个测试文件 / 274 个测试，含新增 SQLite 迁移/分页/图片/FTS/前端分页合并测试）、`npm run build` 通过；真实 `data/` 副本迁移得到 10 个会话 / 2593 条条目 / 2 个唯一图片 blob，并已在副本上冒烟验证列表、元数据、分页、搜索接口。
- 滚动稳定性自动化验证：新增 `scripts/scroll-stability-e2e.ts`（`npm run test:scroll`，headless Chrome + CDP，零新增 npm 依赖）和 `useStickyScroll.test.ts` 纯函数断言；E2E 覆盖向上分页加载、加载后上方异步高度增长、阅读历史时底部增长、跟底向下流式增长与回合结束，全部通过。
- 后续修复（滚动稳定性）：分页加载更早消息时以视口顶部真实消息 DOM 节点为滚动锚点（`useStickyScroll.captureAnchor/preserveAnchor`），在 React `useLayoutEffect` 与 `ResizeObserver` 中同步补偿 `scrollTop`，覆盖前插分页、图片解码、mermaid/echarts 懒渲染和卡片展开导致的异步高度变化；移除消息正文的 `content-visibility: auto` 占位高度机制，避免进入/离开视口时高度从 72px 占位跳到真实高度造成页面跳动；用户点「显示更早的消息」时强制退出跟底（`stopFollowing`）。主对话与子代理对话均已应用。
