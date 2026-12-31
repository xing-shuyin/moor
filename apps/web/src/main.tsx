import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { AuthGate } from "./components/AuthGate";
import { APP_DISPLAY_NAME } from "./app-identity";
import { migrateLegacyStorage } from "./storage-migration";
import { initTheme } from "./theme";
import { initI18n } from "./i18n";
import { api } from "./api";
import type { SettingsView } from "@app/protocol";
import "./styles.css";
import "@xterm/xterm/css/xterm.css";

migrateLegacyStorage();
document.title = APP_DISPLAY_NAME;
initTheme();

const root = createRoot(document.getElementById("root")!);

// 首屏先用同步系统解析立即渲染，后台拉取 settings.locale 与语言包；不阻塞首帧白屏。
void initI18n();
void api.get<SettingsView>("/api/settings").then((view) => {
	if (view?.locale) {
		void initI18n(view.locale);
	}
}).catch(() => {});

root.render(
	<StrictMode>
		<AuthGate>
			<App />
		</AuthGate>
	</StrictMode>,
);
