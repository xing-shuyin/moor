import type { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 15;

/**
 * Versioned schema migrations. Each entry upgrades from version (index) to version (index + 1).
 * `PRAGMA user_version` stores the applied version; newer databases fail closed at startup.
 */
const CORE_SCHEMA = `
CREATE TABLE transcripts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('conversation','subagent')),
  schema_version INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  cwd TEXT,
  parent_session TEXT,
  owner_conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
  leaf_entry_id TEXT,
  entry_count INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_transcripts_owner ON transcripts(owner_conversation_id) WHERE owner_conversation_id IS NOT NULL;

CREATE TABLE conversations (
  id TEXT PRIMARY KEY REFERENCES transcripts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  model TEXT,
  permission TEXT NOT NULL DEFAULT 'workspace',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  forked_from TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  schedule_id TEXT,
  archived_at INTEGER,
  extra_system_prompt TEXT,
  imported_from_json TEXT,
  preview TEXT NOT NULL DEFAULT '',
  message_count INTEGER NOT NULL DEFAULT 0,
  stats_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_conversations_updated ON conversations(updated_at DESC);
CREATE INDEX idx_conversations_workspace ON conversations(workspace_id, updated_at DESC);
CREATE INDEX idx_conversations_archived ON conversations(archived_at) WHERE archived_at IS NOT NULL;
CREATE INDEX idx_conversations_schedule ON conversations(schedule_id) WHERE schedule_id IS NOT NULL;

CREATE TABLE transcript_entries (
  transcript_id TEXT NOT NULL REFERENCES transcripts(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL,
  parent_id TEXT,
  type TEXT NOT NULL CHECK (type IN ('message','compaction','custom')),
  timestamp INTEGER NOT NULL,
  role TEXT CHECK (role IS NULL OR role IN ('user','assistant','tool_result')),
  text_content TEXT NOT NULL DEFAULT '',
  message_json TEXT,
  summary TEXT,
  keep_from_id TEXT,
  custom_type TEXT,
  custom_data_json TEXT,
  PRIMARY KEY (transcript_id, seq),
  UNIQUE (transcript_id, id)
);
CREATE INDEX idx_entries_parent ON transcript_entries(transcript_id, parent_id);
CREATE INDEX idx_entries_role ON transcript_entries(transcript_id, role, seq);

CREATE TABLE blobs (
  sha256 TEXT PRIMARY KEY,
  mime_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE entry_images (
  transcript_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  image_index INTEGER NOT NULL,
  blob_hash TEXT NOT NULL REFERENCES blobs(sha256),
  PRIMARY KEY (transcript_id, entry_id, image_index),
  FOREIGN KEY (transcript_id, entry_id) REFERENCES transcript_entries(transcript_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_entry_images_blob ON entry_images(blob_hash);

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
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  duration_ms INTEGER,
  summary TEXT,
  error TEXT,
  steps INTEGER,
  usage_json TEXT,
  last_activity TEXT,
  current_tool TEXT,
  archived_at INTEGER
);
CREATE INDEX idx_subagent_runs_conv ON subagent_runs(parent_conversation_id, started_at);
CREATE INDEX idx_subagent_runs_parent_sub ON subagent_runs(parent_subagent_id);
CREATE INDEX idx_subagent_runs_status ON subagent_runs(status);
CREATE INDEX idx_subagent_runs_archived ON subagent_runs(archived_at) WHERE archived_at IS NOT NULL;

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
  replied_at INTEGER,
  kind TEXT NOT NULL DEFAULT 'ask',
  thread_id TEXT,
  dedupe_key TEXT,
  reply_mode TEXT NOT NULL DEFAULT 'auto',
  explicit_reply INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_letters_created ON letters(created_at DESC);
CREATE INDEX idx_letters_dedupe ON letters(from_conversation_id, to_conversation_id, dedupe_key);
CREATE INDEX idx_letters_to ON letters(to_conversation_id, created_at DESC);

CREATE TABLE prompt_history (
  workspace_key TEXT NOT NULL,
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
  data_json TEXT NOT NULL
);
CREATE INDEX idx_import_runs_at ON import_runs(at DESC);

CREATE TABLE memories (
  scope_key TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  archived_at INTEGER,
  ssh_json TEXT,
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
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE app_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function tryCreateFts(db: DatabaseSync): boolean {
	try {
		db.exec(`
CREATE VIRTUAL TABLE transcript_entries_fts USING fts5(
  text_content,
  content='transcript_entries',
  content_rowid='rowid',
  tokenize='trigram'
);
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
`);
		db.prepare("INSERT INTO schema_meta(key, value) VALUES ('fts', 'trigram') ON CONFLICT(key) DO UPDATE SET value='trigram'").run();
		return true;
	} catch {
		db.prepare("INSERT INTO schema_meta(key, value) VALUES ('fts', 'none') ON CONFLICT(key) DO UPDATE SET value='none'").run();
		return false;
	}
}

/** v2: auto-mode runs (charter, milestones, iterations, questions, sessions, evidence, frozen files). Additive only. */
const AUTO_SCHEMA = `
CREATE TABLE auto_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  goal TEXT NOT NULL,
  doc_paths_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  charter_json TEXT,
  charter_rev INTEGER NOT NULL DEFAULT 0,
  current_milestone TEXT,
  model TEXT,
  thinking_level TEXT,
  shadow_path TEXT,
  branch TEXT,
  pause_reason TEXT,
  error TEXT,
  baseline_json TEXT,
  final_checks_json TEXT,
  pending_notes_json TEXT NOT NULL DEFAULT '[]',
  final_attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX idx_auto_runs_updated ON auto_runs(updated_at DESC);

CREATE TABLE auto_milestones (
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  milestone_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  iterations INTEGER NOT NULL DEFAULT 0,
  audits INTEGER NOT NULL DEFAULT 0,
  start_commit TEXT,
  done_commit TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, milestone_id)
);

CREATE TABLE auto_iterations (
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  role TEXT NOT NULL,
  milestone_id TEXT,
  session_id TEXT,
  status TEXT NOT NULL,
  handover_json TEXT,
  commit_sha TEXT,
  checks_json TEXT,
  audit_json TEXT,
  tokens_json TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  PRIMARY KEY (run_id, idx)
);

CREATE TABLE auto_questions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  milestone_id TEXT,
  iteration_idx INTEGER,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  default_option_id TEXT,
  blocking INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'open',
  answer_json TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  answered_at INTEGER
);
CREATE INDEX idx_auto_questions_run ON auto_questions(run_id, created_at);

CREATE TABLE auto_sessions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  iteration_idx INTEGER NOT NULL,
  role TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL,
  usage_json TEXT,
  transcript_json TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX idx_auto_sessions_run ON auto_sessions(run_id, iteration_idx);

CREATE TABLE auto_evidence (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  iteration_idx INTEGER NOT NULL,
  check_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  content TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_auto_evidence_run ON auto_evidence(run_id, created_at);

CREATE TABLE auto_frozen (
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  frozen_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, path)
);
`;

const MIGRATIONS: ReadonlyArray<(db: DatabaseSync) => void> = [
	(db) => {
		db.exec(CORE_SCHEMA);
		tryCreateFts(db);
	},
	(db) => {
		db.exec(AUTO_SCHEMA);
	},
	(db) => {
		// v3: delivery application record (一键应用/撤销应用到真实工作区) — additive column.
		db.exec("ALTER TABLE auto_runs ADD COLUMN apply_json TEXT");
	},
	(db) => {
		// v4: per-role model overrides chosen at run creation (draft / executor / auditor).
		db.exec("ALTER TABLE auto_runs ADD COLUMN models_json TEXT");
	},
	(db) => {
		// v5: layer pipeline snapshot + template provenance + invocation tree (auto layer runtime).
		db.exec("ALTER TABLE auto_runs ADD COLUMN pipeline_json TEXT");
		db.exec("ALTER TABLE auto_runs ADD COLUMN template_name TEXT");
		db.exec(`
CREATE TABLE auto_invocations (
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  iteration_idx INTEGER NOT NULL,
  path TEXT NOT NULL,
  parent_path TEXT,
  depth INTEGER NOT NULL,
  slot TEXT NOT NULL,
  contract TEXT NOT NULL,
  kind TEXT NOT NULL,
  label TEXT,
  model TEXT,
  status TEXT NOT NULL,
  output_json TEXT,
  error TEXT,
  tokens_json TEXT,
  session_id TEXT,
  fallback_reason TEXT,
  meta_json TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  PRIMARY KEY (run_id, iteration_idx, path)
);
CREATE INDEX idx_auto_invocations_run ON auto_invocations(run_id, iteration_idx);
`);
	},
	(db) => {
		// v6: baseline v1 trusted-delivery tables: deliveries, host-owned acceptance bundle, check meta,
		// clean-room verifications, append-only events, check cache, run phase and resolved review anchors.
		db.exec("ALTER TABLE auto_runs ADD COLUMN phase TEXT");
		db.exec("ALTER TABLE auto_runs ADD COLUMN delivery_json TEXT");
		db.exec("ALTER TABLE auto_iterations ADD COLUMN anchors_json TEXT");
		db.exec(`
CREATE TABLE auto_deliveries (
  delivery_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  assurance TEXT,
  risk_json TEXT NOT NULL DEFAULT '{}',
  caveats_json TEXT NOT NULL DEFAULT '[]',
  reasons_json TEXT NOT NULL DEFAULT '[]',
  base_commit TEXT NOT NULL,
  base_tree TEXT NOT NULL,
  result_commit TEXT NOT NULL,
  result_tree TEXT NOT NULL,
  patch_sha256 TEXT NOT NULL,
  format TEXT NOT NULL,
  changed_files_json TEXT NOT NULL DEFAULT '[]',
  manifest_json TEXT,
  manifest_sha256 TEXT,
  manual_apply_json TEXT,
  created_at INTEGER NOT NULL,
  verified_at INTEGER
);
CREATE INDEX idx_auto_deliveries_run ON auto_deliveries(run_id, created_at);

CREATE TABLE auto_acceptance_files (
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  content TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'bundle',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, path)
);

CREATE TABLE auto_checks_meta (
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  check_id TEXT NOT NULL,
  subject_tree TEXT NOT NULL,
  baseline_ok INTEGER NOT NULL DEFAULT 0,
  check_class TEXT NOT NULL DEFAULT 'invalid',
  env_fingerprint_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, check_id, subject_tree)
);

CREATE TABLE auto_verifications (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  delivery_id TEXT,
  kind TEXT NOT NULL,
  subject_tree TEXT NOT NULL,
  sandbox_mode TEXT NOT NULL,
  env_fingerprint_json TEXT NOT NULL DEFAULT '{}',
  ok INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX idx_auto_verifications_run ON auto_verifications(run_id, started_at);

CREATE TABLE auto_events (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  type TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX idx_auto_events_run ON auto_events(run_id, at);

CREATE TABLE auto_check_cache (
  cache_key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  check_id TEXT NOT NULL,
  result_json TEXT NOT NULL,
  evidence_meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_auto_check_cache_run ON auto_check_cache(run_id);
`);
	},
	(db) => {
		// v7: structured coarse error taxonomy on auto iterations (env/tamper/timeout/scope/protocol/model/...).
		db.exec("ALTER TABLE auto_iterations ADD COLUMN error_kind TEXT");
	},
	(db) => {
		// v8: DecisionLedger as a first-class table (projected from append-only auto_events; old runs backfilled on init).
		db.exec(`
CREATE TABLE auto_decisions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES auto_runs(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,
  type TEXT NOT NULL,
  summary TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}',
  charter_rev INTEGER
);
CREATE INDEX idx_auto_decisions_run ON auto_decisions(run_id, at);
`);
	},
	(db) => {
		// v9: schedule catch-up window for missed triggers (overlap skipping needs no schema change).
		db.exec("ALTER TABLE schedules ADD COLUMN missed_run_grace_minutes INTEGER NOT NULL DEFAULT 0");
	},
	(db) => {
		// v10: per-conversation extra system prompt (e.g. QQ origin context kept out of user messages).
		const cols = db.prepare("PRAGMA table_info(conversations)").all() as Array<{ name: string }>;
		if (!cols.some((c) => c.name === "extra_system_prompt")) {
			db.exec("ALTER TABLE conversations ADD COLUMN extra_system_prompt TEXT");
		}
	},
	(db) => {
		// v11: link pairing metadata (kind / thread_id / dedupe_key / reply_mode / explicit_reply).
		db.exec(`CREATE TABLE IF NOT EXISTS letters (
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
)`);
		const cols = db.prepare("PRAGMA table_info(letters)").all() as Array<{ name: string }>;
		const names = new Set(cols.map((c) => c.name));
		if (!names.has("kind")) db.exec("ALTER TABLE letters ADD COLUMN kind TEXT NOT NULL DEFAULT 'ask'");
		if (!names.has("thread_id")) db.exec("ALTER TABLE letters ADD COLUMN thread_id TEXT");
		if (!names.has("dedupe_key")) db.exec("ALTER TABLE letters ADD COLUMN dedupe_key TEXT");
		if (!names.has("reply_mode")) {
			db.exec("ALTER TABLE letters ADD COLUMN reply_mode TEXT NOT NULL DEFAULT 'auto'");
		}
		if (!names.has("explicit_reply")) {
			db.exec("ALTER TABLE letters ADD COLUMN explicit_reply INTEGER NOT NULL DEFAULT 0");
		}
		db.exec("CREATE INDEX IF NOT EXISTS idx_letters_dedupe ON letters(from_conversation_id, to_conversation_id, dedupe_key)");
	},
	(db) => {
		// v12: link delivery observability — when the letter actually reached the target conversation
		// (steered into its running turn, or when its dedicated turn started).
		const cols = db.prepare("PRAGMA table_info(letters)").all() as Array<{ name: string }>;
		if (!cols.some((c) => c.name === "delivered_at")) {
			db.exec("ALTER TABLE letters ADD COLUMN delivered_at INTEGER");
		}
	},
	(db) => {
		// v13: ACP chats share conversations metadata/list (kind='acp'); their turns & approvals
		// live in dedicated child tables keyed by conversations.id (transcript_entries stays engine-only).
		const cols = db.prepare("PRAGMA table_info(conversations)").all() as Array<{ name: string }>;
		if (!cols.some((c) => c.name === "kind")) {
			db.exec("ALTER TABLE conversations ADD COLUMN kind TEXT NOT NULL DEFAULT 'main'");
		}
		if (!cols.some((c) => c.name === "acp_json")) {
			db.exec("ALTER TABLE conversations ADD COLUMN acp_json TEXT");
		}
		db.exec(`
CREATE TABLE IF NOT EXISTS acp_turns (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL,
  status TEXT NOT NULL,
  prompt TEXT NOT NULL,
  output TEXT NOT NULL DEFAULT '',
  thinking TEXT NOT NULL DEFAULT '',
  tools_json TEXT NOT NULL DEFAULT '[]',
  plan_json TEXT,
  usage_json TEXT,
  events_json TEXT NOT NULL DEFAULT '[]',
  stop_reason TEXT,
  error TEXT,
  result TEXT,
  reply_to_json TEXT,
  hops INTEGER,
  delivery_mode TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  PRIMARY KEY (conversation_id, seq),
  UNIQUE (conversation_id, id)
);
CREATE INDEX IF NOT EXISTS idx_acp_turns_chat_id ON acp_turns(conversation_id, id);

CREATE TABLE IF NOT EXISTS acp_approvals (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  tool_call_json TEXT,
  options_json TEXT NOT NULL DEFAULT '[]',
  warning TEXT,
  status TEXT NOT NULL,
  response_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acp_approvals_chat ON acp_approvals(conversation_id, status, turn_id);
`);
	},
	(db) => {
		// v14: Omni Plugin Platform 2.0 — durable jobs, encrypted secrets, document store, outbox & policy audit.
		db.exec(`
CREATE TABLE IF NOT EXISTS omni_jobs (
  plugin_id TEXT NOT NULL,
  name TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at INTEGER,
  last_run_at INTEGER,
  last_status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, name)
);
CREATE TABLE IF NOT EXISTS omni_job_runs (
  id TEXT NOT NULL PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  job_name TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  trigger_kind TEXT NOT NULL DEFAULT 'schedule',
  result_json TEXT,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_omni_job_runs_plugin ON omni_job_runs(plugin_id, job_name, started_at DESC);
CREATE TABLE IF NOT EXISTS omni_secrets (
  plugin_id TEXT NOT NULL,
  key TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  is_json INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, key)
);
CREATE TABLE IF NOT EXISTS omni_docs (
  plugin_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  id TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, collection, id)
);
CREATE INDEX IF NOT EXISTS idx_omni_docs_coll ON omni_docs(plugin_id, collection, updated_at DESC);
CREATE TABLE IF NOT EXISTS omni_data_meta (
  plugin_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS omni_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_omni_outbox_topic ON omni_outbox(topic, seq);
CREATE TABLE IF NOT EXISTS omni_outbox_offsets (
  plugin_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  last_offset INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (plugin_id, topic)
);
CREATE TABLE IF NOT EXISTS omni_outbox_dead (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plugin_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  error TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS omni_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plugin_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  data_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_omni_audit_plugin ON omni_audit(plugin_id, id DESC);
`);
	},
	(db) => {
		// v15: per-conversation thinking effort remembered alongside model.
		const cols = db.prepare("PRAGMA table_info(conversations)").all() as Array<{ name: string }>;
		if (!cols.some((c) => c.name === "thinking_level")) {
			db.exec("ALTER TABLE conversations ADD COLUMN thinking_level TEXT");
		}
	},
];

export function applySchema(db: DatabaseSync): void {
	const versionRow = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
	const current = Number(versionRow?.user_version ?? 0);
	if (current > SCHEMA_VERSION) {
		throw new Error(`app database schema version ${current} is newer than this build supports (${SCHEMA_VERSION}); upgrade app`);
	}
	if (current === SCHEMA_VERSION) return;
	db.exec("BEGIN IMMEDIATE");
	try {
		for (let version = current; version < SCHEMA_VERSION; version++) {
			MIGRATIONS[version]!(db);
		}
		db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {}
		throw error;
	}
}
