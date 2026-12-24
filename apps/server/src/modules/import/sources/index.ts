import type { ImportEngineId } from "@app/protocol";
import type { ImportSource } from "../types.js";
import { agyImportSource } from "./agy.js";
import { claudeImportSource } from "./claude.js";
import { codexImportSource } from "./codex.js";
import { dshImportSource } from "./dsh.js";
import { opencodeImportSource } from "./opencode.js";
import { piImportSource } from "./pi.js";

/** Engine -> adapter. Adding an engine only adds one row here; routes and UI follow automatically. */
export const IMPORT_SOURCES: Record<ImportEngineId, ImportSource> = {
	pi: piImportSource,
	claude: claudeImportSource,
	codex: codexImportSource,
	agy: agyImportSource,
	opencode: opencodeImportSource,
	dsh: dshImportSource,
};

export {
	agyImportSource,
	claudeImportSource,
	codexImportSource,
	dshImportSource,
	opencodeImportSource,
	piImportSource,
};
