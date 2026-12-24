import { Icon } from "../../components/Icon";

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif", "tiff", "tif", "heic"]);
const ARCHIVE_EXTENSIONS = new Set(["zip", "tar", "tgz", "gz", "bz2", "xz", "7z", "rar", "zst"]);
const CODE_EXTENSIONS = new Set([
	"ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "json5", "jsonl", "ndjson",
	"html", "htm", "xhtml", "css", "scss", "sass", "less", "vue", "svelte", "astro",
	"py", "rb", "php", "go", "rs", "java", "kt", "kts", "scala", "c", "h", "cc", "cpp", "cxx", "hpp", "hh",
	"cs", "swift", "dart", "lua", "r", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "sql", "graphql", "gql",
	"proto", "yaml", "yml", "toml", "xml", "gradle", "properties", "ini",
]);
const DOC_EXTENSIONS = new Set([
	"md", "markdown", "mdx", "txt", "rst", "adoc", "tex", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "rtf", "csv", "tsv",
]);

export interface FileCardInfo {
	name: string;
	dir: string;
	ext: string;
	icon: string;
}

/** Extract display metadata for a file path shown in a `file` card. */
export function describeFileCard(path: string): FileCardInfo {
	const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
	const slash = normalized.lastIndexOf("/");
	const name = slash >= 0 ? normalized.slice(slash + 1) : normalized;
	const dir = slash > 0 ? normalized.slice(0, slash) : slash === 0 ? "/" : "";
	const dot = name.lastIndexOf(".");
	const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
	const icon = IMAGE_EXTENSIONS.has(ext)
		? "image"
		: ARCHIVE_EXTENSIONS.has(ext)
			? "archive"
			: CODE_EXTENSIONS.has(ext)
				? "code"
				: DOC_EXTENSIONS.has(ext)
					? "file-text"
					: "file";
	return { name: name || path, dir, ext, icon };
}

export interface FileBlockCardProps {
	paths: readonly string[];
	/** Clicking a card previews the file in the right sidebar; omitted in read-only markdown previews. */
	onPreviewFile?: (path: string) => void;
}

/** Rendered representation of an explicit ```` ```file ```` block: a list of clickable file cards. */
export function FileBlockCard({ paths, onPreviewFile }: FileBlockCardProps) {
	const clickable = Boolean(onPreviewFile);
	return (
		<div className="md-file-block" role="group" aria-label="文件">
			{paths.map((path, index) => {
				const info = describeFileCard(path);
				const extLabel = info.ext && info.ext.length <= 6 ? info.ext.toUpperCase() : "";
				const body = (
					<>
						<span className="md-file-card-icon">
							<Icon name={info.icon} size={16} />
						</span>
						<span className="md-file-card-main">
							<span className="md-file-card-name">{info.name}</span>
							{info.dir && <span className="md-file-card-path">{info.dir}</span>}
						</span>
						{extLabel && <span className="md-file-card-ext">{extLabel}</span>}
						{clickable && (
							<span className="md-file-card-go" aria-hidden="true">
								<Icon name="chevron-right" size={14} />
							</span>
						)}
					</>
				);
				const key = `${path}-${index}`;
				return clickable ? (
					<button
						key={key}
						type="button"
						className="md-file-card"
						data-path={path}
						title={`预览 ${path}`}
						aria-label={`预览 ${path}`}
						onClick={(event) => {
							event.stopPropagation();
							onPreviewFile?.(path);
						}}
					>
						{body}
					</button>
				) : (
					<div key={key} className="md-file-card static" data-path={path} title={path}>
						{body}
					</div>
				);
			})}
		</div>
	);
}
