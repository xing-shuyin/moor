import { coreZhCN } from "./zh-CN/core";
import { chatCoreZhCN } from "./zh-CN/chatCore";
import { settingsPanelsBZhCN } from "./zh-CN/settingsPanelsB";
import { settingsPanelsZhCN } from "./zh-CN/settingsPanels";
import { settingsZhCN } from "./zh-CN/settings";
import { scmZhCN } from "./zh-CN/scm";
import { chatShellZhCN } from "./zh-CN/chatShell";
import { autoZhCN } from "./zh-CN/auto";
import { magpieSchedZhCN } from "./zh-CN/magpieSched";
import { acpMiscZhCN } from "./zh-CN/acpMisc";
import { filesTermPluginsZhCN } from "./zh-CN/filesTermPlugins";

const zhCN = {
	...coreZhCN,
	...chatCoreZhCN,
	...settingsPanelsBZhCN,
	...settingsPanelsZhCN,
	...settingsZhCN,
	...scmZhCN,
	...chatShellZhCN,
	...autoZhCN,
	...magpieSchedZhCN,
	...acpMiscZhCN,
	...filesTermPluginsZhCN,
} as const;

export default zhCN;
export type ZhCNMessageKey = keyof typeof zhCN;
