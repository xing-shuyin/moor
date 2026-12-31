import { coreEn } from "./en/core";
import { chatCoreEn } from "./en/chatCore";
import { settingsPanelsBEn } from "./en/settingsPanelsB";
import { settingsPanelsEn } from "./en/settingsPanels";
import { settingsEn } from "./en/settings";
import { scmEn } from "./en/scm";
import { chatShellEn } from "./en/chatShell";
import { autoEn } from "./en/auto";
import { magpieSchedEn } from "./en/magpieSched";
import { acpMiscEn } from "./en/acpMisc";
import { filesTermPluginsEn } from "./en/filesTermPlugins";
import type zhCN from "./zh-CN";

const en = {
	...coreEn,
	...chatCoreEn,
	...settingsPanelsBEn,
	...settingsPanelsEn,
	...settingsEn,
	...scmEn,
	...chatShellEn,
	...autoEn,
	...magpieSchedEn,
	...acpMiscEn,
	...filesTermPluginsEn,
} satisfies Record<keyof typeof zhCN, string>;

export default en;
