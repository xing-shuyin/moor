import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { AuthGate } from "./components/AuthGate";
import { APP_DISPLAY_NAME } from "./app-identity";
import { migrateLegacyStorage } from "./storage-migration";
import { initTheme } from "./theme";
import "./styles.css";
import "@xterm/xterm/css/xterm.css";

migrateLegacyStorage();
document.title = APP_DISPLAY_NAME;
initTheme();

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<AuthGate>
			<App />
		</AuthGate>
	</StrictMode>,
);
