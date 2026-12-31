import { useEffect, useMemo, useState } from "react";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { useTheme, type ThemeId } from "../../theme";
import { RichHeader, ViewTabs, readPalette, useCopy, useNearViewport, type RichPalette } from "./RichShared";
import { t, useI18n } from "../../i18n";

/** Self-contained document for an `html` block preview (base typography + active theme colors). */
export function htmlPreviewDocument(source: string, theme: ThemeId, palette: RichPalette = readPalette(theme)): string {
	return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root { color-scheme: ${palette.dark ? "dark" : "light"}; }
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; }
body {
	min-height: 100vh;
	padding: 14px 16px;
	background: ${palette.elev};
	color: ${palette.text};
	font-family: ${palette.sans};
	font-size: 13.5px;
	line-height: 1.65;
	overflow-wrap: break-word;
}
a { color: ${palette.accent}; }
img, svg, video, canvas { max-width: 100%; }
</style></head><body>
${source}
</body></html>`;
}

/** Self-contained document for an `svg` block preview (centered, scaled to fit). */
export function svgPreviewDocument(source: string, theme: ThemeId, palette: RichPalette = readPalette(theme)): string {
	const cleaned = source.replace(/^\s*<\?xml[\s\S]*?\?>\s*/i, "");
	return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root { color-scheme: ${palette.dark ? "dark" : "light"}; }
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; }
body { min-height: 100vh; display: grid; place-items: center; padding: 18px; background: ${palette.elev}; overflow: hidden; }
svg { max-width: 100%; height: auto; }
</style></head><body>${cleaned}</body></html>`;
}

/* ------------------------------------------------------------------ mermaid */

type MermaidApi = typeof import("mermaid").default;

let mermaidPromise: Promise<MermaidApi> | null = null;
let mermaidTheme: ThemeId | null = null;
let mermaidSeq = 0;

function loadMermaid(): Promise<MermaidApi> {
	mermaidPromise ??= import("mermaid").then((mod) => mod.default);
	return mermaidPromise;
}

function configureMermaid(mermaid: MermaidApi, theme: ThemeId, palette: RichPalette): void {
	mermaid.initialize({
		startOnLoad: false,
		securityLevel: "strict",
		suppressErrorRendering: true,
		theme: "base",
		fontFamily: palette.sans,
		themeVariables: {
			darkMode: palette.dark,
			background: "transparent",
			fontFamily: palette.sans,
			fontSize: "13px",
			primaryColor: palette.elev2,
			primaryTextColor: palette.text,
			primaryBorderColor: palette.accent,
			secondaryColor: palette.elev,
			secondaryTextColor: palette.text,
			secondaryBorderColor: palette.border,
			tertiaryColor: palette.codeBg,
			tertiaryTextColor: palette.text,
			tertiaryBorderColor: palette.border,
			mainBkg: palette.elev2,
			nodeBorder: palette.accent,
			nodeTextColor: palette.text,
			textColor: palette.text,
			titleColor: palette.strong,
			lineColor: palette.faint,
			arrowheadColor: palette.faint,
			clusterBkg: palette.dark ? "rgba(255,255,255,0.035)" : "rgba(17,24,39,0.03)",
			clusterBorder: palette.border,
			edgeLabelBackground: palette.elev,
			labelBackground: palette.elev,
			actorBkg: palette.elev2,
			actorBorder: palette.accent,
			actorTextColor: palette.text,
			actorLineColor: palette.border,
			signalColor: palette.text,
			signalTextColor: palette.text,
			labelBoxBkgColor: palette.elev2,
			labelBoxBorderColor: palette.border,
			labelTextColor: palette.text,
			loopTextColor: palette.text,
			noteBkgColor: palette.dark ? "rgba(251,191,36,0.14)" : "rgba(251,191,36,0.2)",
			noteTextColor: palette.text,
			noteBorderColor: palette.amber,
			activationBkgColor: palette.elev2,
			activationBorderColor: palette.accent,
			sequenceNumberColor: palette.elev,
			pie1: palette.accent,
			pie2: palette.blue,
			pie3: palette.amber,
			pie4: palette.purple,
			pie5: palette.red,
			pieTitleTextColor: palette.text,
			pieSectionTextColor: "#ffffff",
			pieLegendTextColor: palette.text,
			pieStrokeColor: palette.elev,
			pieOuterStrokeColor: palette.border,
			git0: palette.accent,
			git1: palette.blue,
			git2: palette.amber,
			git3: palette.purple,
			gitBranchLabel0: palette.codeBg,
			gitBranchLabel1: palette.codeBg,
			gitBranchLabel2: palette.codeBg,
			gitBranchLabel3: palette.codeBg,
		},
		flowchart: { curve: "basis", htmlLabels: true, useMaxWidth: true, padding: 14 },
		sequence: { useMaxWidth: true, mirrorActors: false, actorMargin: 42, messageMargin: 32 },
		gantt: { useMaxWidth: true, fontSize: 12 },
	});
	mermaidTheme = theme;
}

/** Render a mermaid definition to SVG; the library is loaded on first use and re-initialized on theme changes. */
export async function renderMermaid(source: string, theme: ThemeId): Promise<string> {
	const mermaid = await loadMermaid();
	const palette = readPalette(theme);
	if (mermaidTheme !== theme) configureMermaid(mermaid, theme, palette);
	const id = `app-mermaid-${++mermaidSeq}`;
	try {
		const { svg } = await mermaid.render(id, source);
		return svg;
	} finally {
		document.getElementById(id)?.remove();
		document.getElementById(`d${id}`)?.remove();
	}
}

function mermaidErrorMessage(error: unknown): string {
	const raw = error instanceof Error ? error.message : typeof error === "string" ? error : t("chat.rich.unknownError");
	const text = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(0, 3)
		.join(" · ");
	return text.length > 220 ? `${text.slice(0, 220)}…` : text || t("chat.rich.unknownError");
}

/* ------------------------------------------------------------------ mermaid block */

export function MermaidBlock({ source }: { source: string }) {
	const { t } = useI18n();
	const theme = useTheme();
	const [rootRef, near] = useNearViewport<HTMLDivElement>();
	const [view, setView] = useState<"preview" | "source">("preview");
	const [svg, setSvg] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [pending, setPending] = useState(true);
	const [zoomed, setZoomed] = useState(false);
	const { copied, copy } = useCopy(source);

	useEffect(() => {
		if (view !== "preview" || !near) return;
		let cancelled = false;
		setPending(true);
		const timer = window.setTimeout(() => {
			renderMermaid(source, theme)
				.then((next) => {
					if (cancelled) return;
					setSvg(next);
					setError(null);
					setPending(false);
				})
				.catch((err: unknown) => {
					if (cancelled) return;
					setSvg("");
					setError(mermaidErrorMessage(err));
					setPending(false);
				});
		}, 220);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [source, theme, view, near]);

	const diagram = !near && !svg ? null : svg ? (
		<div className={`md-mermaid-canvas${pending ? " refreshing" : ""}`} dangerouslySetInnerHTML={{ __html: svg }} />
	) : pending ? (
		<div className="md-mermaid-status">
			<Icon name="spinner" size={13} className="spin" /> {t("chat.rich.rendering")}
		</div>
	) : null;

	return (
		<div ref={rootRef} className="md-rich md-rich-mermaid">
			<RichHeader icon="workflow" title={t("chat.rich.mermaidTitle")}>
				<ViewTabs value={view} onChange={setView} first={t("chat.rich.tabChart")} second={t("chat.rich.tabSource")} />
				{svg && (
					<button type="button" className="md-rich-btn" data-tip={t("chat.rich.zoomIn")} aria-label={t("chat.rich.zoomIn")} onClick={() => setZoomed(true)}>
						<Icon name="maximize" size={13} />
					</button>
				)}
				<button
					type="button"
					className={`md-rich-btn${copied ? " copied" : ""}`}
					data-tip={copied ? t("common.copied") : t("chat.rich.copySource")}
					aria-label={t("chat.rich.copySource")}
					onClick={() => void copy()}
				>
					<Icon name={copied ? "check" : "copy"} size={13} />
				</button>
			</RichHeader>
			{view === "source" ? (
				<pre className="md-rich-source">{source}</pre>
			) : (
				<div className="md-rich-body">
					{error ? (
						<>
							<div className="md-rich-error" role="alert">
								<Icon name="x" size={12} />
								<span>{t("chat.rich.chartFailed", { error })}</span>
							</div>
							<pre className="md-rich-source">{source}</pre>
						</>
					) : (
						diagram ??
						(!near ? (
							<div className="md-mermaid-status">
								<Icon name="workflow" size={13} /> {t("chat.rich.mermaidScroll")}
							</div>
						) : (
							<div className="md-mermaid-status">
								<Icon name="workflow" size={13} /> {t("chat.rich.mermaidEmpty")}
							</div>
						))
					)}
				</div>
			)}
			{zoomed && svg && (
				<Modal title={t("chat.rich.mermaidTitle")} meta={t("chat.rich.charCount", { count: source.length })} onClose={() => setZoomed(false)} size="lg" flushBody>
					<div className="md-rich-modal-canvas" dangerouslySetInnerHTML={{ __html: svg }} />
				</Modal>
			)}
		</div>
	);
}

/* ------------------------------------------------------------------ html / svg block */

export interface HtmlBlockProps {
	kind: "html" | "svg";
	source: string;
}

export function HtmlPreviewBlock({ kind, source }: HtmlBlockProps) {
	const { t } = useI18n();
	const theme = useTheme();
	const [rootRef, near] = useNearViewport<HTMLDivElement>();
	const [view, setView] = useState<"preview" | "source">("preview");
	const [zoomed, setZoomed] = useState(false);
	const { copied, copy } = useCopy(source);
	const doc = useMemo(
		() => (kind === "html" ? htmlPreviewDocument(source, theme) : svgPreviewDocument(source, theme)),
		[kind, source, theme],
	);
	const isHtml = kind === "html";
	const label = isHtml ? t("chat.rich.htmlPreview") : t("chat.rich.svgPreview");
	const sandbox = isHtml ? "allow-scripts allow-forms allow-modals" : "";
	const frame = (className: string) => (
		<iframe className={className} sandbox={sandbox} srcDoc={doc} title={label} referrerPolicy="no-referrer" />
	);

	return (
		<div ref={rootRef} className={`md-rich md-rich-${kind}`}>
			<RichHeader icon={isHtml ? "code" : "image"} title={label} tag={isHtml ? t("chat.rich.sandboxTag") : undefined}>
				<ViewTabs value={view} onChange={setView} first={t("chat.rich.tabPreview")} second={t("chat.rich.tabSource")} />
				<button type="button" className="md-rich-btn" data-tip={t("chat.rich.zoomIn")} aria-label={t("chat.rich.zoomIn")} onClick={() => setZoomed(true)}>
					<Icon name="maximize" size={13} />
				</button>
				<button
					type="button"
					className={`md-rich-btn${copied ? " copied" : ""}`}
					data-tip={copied ? t("common.copied") : t("chat.rich.copySource")}
					aria-label={t("chat.rich.copySource")}
					onClick={() => void copy()}
				>
					<Icon name={copied ? "check" : "copy"} size={13} />
				</button>
			</RichHeader>
			{view === "source" ? (
				<pre className="md-rich-source">{source}</pre>
			) : (
				<div className="md-rich-body">
					{near ? frame("md-html-frame") : <div className="md-rich-lazy">{t("chat.rich.scrollToLoadPreview")}</div>}
				</div>
			)}
			{zoomed && (
				<Modal title={label} onClose={() => setZoomed(false)} size="lg" flushBody>
					<div className="md-rich-modal-frame">{frame("md-html-modal-frame")}</div>
				</Modal>
			)}
		</div>
	);
}
