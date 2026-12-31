import { useEffect, useRef, useState } from "react";
import { terminalRuntime } from "./terminal-runtime";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";

export function TerminalSessionView({
	terminalId,
	theme,
	visible,
}: {
	terminalId: string;
	theme: string;
	visible: boolean;
}) {
	const { t } = useI18n();
	const containerRef = useRef<HTMLDivElement | null>(null);
	const inputRef = useRef<HTMLInputElement | null>(null);
	const [searchOpen, setSearchOpen] = useState(false);
	const [query, setQuery] = useState("");

	useEffect(() => {
		const el = containerRef.current;
		if (!el || !visible) return;
		const dispose = terminalRuntime.mountHost(terminalId, el, theme);
		return dispose;
	}, [terminalId, visible]);

	useEffect(() => {
		terminalRuntime.updateTheme(theme);
	}, [theme]);

	return (
		<div className="terminal-session-view">
			{searchOpen && (
				<div className="terminal-find-bar" onMouseDown={(e) => e.stopPropagation()}>
					<Icon name="search" size={12} />
					<input
						ref={inputRef}
						autoFocus
						value={query}
						placeholder={t("terminal.find.placeholder")}
						onChange={(e) => setQuery(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								terminalRuntime.find(terminalId, query);
							} else if (e.key === "Escape") {
								e.preventDefault();
								setSearchOpen(false);
							}
						}}
					/>
					<button
						type="button"
						className="icon-btn sm"
						title={t("terminal.common.close")}
						onClick={() => setSearchOpen(false)}
					>
						<Icon name="x" size={12} />
					</button>
				</div>
			)}
			<div
				ref={containerRef}
				className="terminal-pane"
				onKeyDownCapture={(e) => {
					if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
						e.preventDefault();
						setSearchOpen(true);
					}
				}}
				onCopyCapture={(e) => {
					// Let xterm handle native selection copy without interfering.
					void e;
				}}
			/>
		</div>
	);
}
