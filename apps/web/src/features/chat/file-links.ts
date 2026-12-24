/**
 * File path helpers for rendered chat markdown:
 * - `parseFileBlockPaths` reads explicit `file` blocks (one path per line, shown as file cards);
 * - markdown anchors `[text](relative/path.ts)` are detected on click via `localFilePathFromHref`.
 * Ordinary inline code is intentionally NOT auto-linkified: only the explicit block produces preview cards.
 */

const KNOWN_FILE_NAMES = new Set([
	"dockerfile",
	"makefile",
	"rakefile",
	"gemfile",
	"procfile",
	"justfile",
	"license",
	"readme",
	"changelog",
	"vagrantfile",
	"cmakelists.txt",
]);

/** File extensions plausible in workspace prose; unknown dotted tokens like `Promise.all` / `entry.done` are code, not files. */
const KNOWN_EXTENSIONS = new Set(
	(
		"ts tsx mts cts js jsx mjs cjs json jsonc json5 jsonl ndjson md markdown mdx txt rst adoc tex org " +
		"csv tsv html htm xhtml xml css scss sass less vue svelte astro py pyi ipynb rb php go rs java kt kts scala " +
		"c h cc cpp cxx hpp hh cs fs fsx swift m mm dart lua r pl pm ex exs erl hs ml clj jl asm s " +
		"sh bash zsh fish ps1 psm1 bat cmd sql graphql gql proto gradle properties cfg conf ini toml yaml yml " +
		"png jpg jpeg gif webp bmp ico icns svg avif tiff tif heic " +
		"mp3 wav ogg flac m4a aac mp4 webm mov avi mkv m4v " +
		"pdf doc docx xls xlsx ppt pptx odt ods rtf " +
		"zip tar tgz gz bz2 xz 7z rar zst " +
		"jar war class exe dll so dylib bin wasm dmg msi apk ipa deb rpm " +
		"db sqlite sqlite3 pem crt cer p12 pfx asc gpg " +
		"woff woff2 ttf otf eot glsl vert frag hbs ejs pug jinja twig liquid sol"
	).split(/\s+/),
);

/** Dotfiles that are real filenames rather than extension tokens such as `.md` / `.docx` / `.html`. */
const KNOWN_DOTFILES = new Set([
	".gitignore",
	".gitattributes",
	".gitmodules",
	".gitkeep",
	".editorconfig",
	".npmrc",
	".yarnrc",
	".nvmrc",
	".node-version",
	".python-version",
	".ruby-version",
	".dockerignore",
	".eslintignore",
	".prettierignore",
	".stylelintignore",
	".env",
	".bashrc",
	".bash_profile",
	".zshrc",
	".profile",
	".vimrc",
	".tmux.conf",
	".htaccess",
	".htpasswd",
	".ds_store",
]);
const DOTFILE_FAMILY = /^\.(?:env|eslintrc|prettierrc|babelrc|stylelintrc|browserslistrc)(?:\.[\w-]+)?$/i;

/** Strip line ranges / `:line(:col)` suffix and leading `@` / `./`, returning a preview path. */
export function normalizeFileLinkTarget(raw: string): string | null {
	let text = raw.trim();
	if (!text) return null;
	text = text.replace(/^`+|`+$/g, "").replace(/^["']|["']$/g, "");
	if (!text || /^(?:https?|mailto|tel|data|javascript):/i.test(text) || text.startsWith("#")) return null;
	if (/^file:\/\//i.test(text)) {
		try {
			text = decodeURIComponent(text.replace(/^file:\/\//i, ""));
		} catch {
			text = text.replace(/^file:\/\//i, "");
		}
	}
	text = text.replace(/#L\d+(?:-L?\d+)?(?:,L\d+(?:-L?\d+)?)*$/i, "").replace(/:\d+(?::\d+)?$/, "");
	// file:///D:/x → /D:/x → D:/x (Windows drive paths keep no leading slash)
	text = text.replace(/^\/([A-Za-z]:[\\/])/, "$1");
	if (text.startsWith("@")) text = text.slice(1);
	if (text.startsWith("./")) text = text.slice(2);
	text = text.trim();
	return text || null;
}

/** True when `raw` looks like a workspace file path (not a URL, command, or arbitrary code identifier). */
export function looksLikeFilePath(raw: string): boolean {
	const path = normalizeFileLinkTarget(raw);
	if (!path || path.length > 500) return false;
	if (path.includes("://")) return false;
	if (/[\n\r\t<>|*?"]/.test(path)) return false;
	const clean = path.replace(/[\\/]+$/, "");
	if (!clean) return false;
	const segments = clean.split(/[\\/]/);
	if (segments.some((seg) => seg === ".." || seg === ".")) return false;
	const base = segments[segments.length - 1] ?? "";
	if (!base) return false;
	const lowerBase = base.toLowerCase();
	const isDotfile = base.startsWith(".") && (KNOWN_DOTFILES.has(lowerBase) || DOTFILE_FAMILY.test(base));
	// A lone extension token (`.md`, `.docx`, `.png`, `.git`) is prose/code, never a file path.
	if (base.startsWith(".") && !isDotfile) return false;
	const dot = lowerBase.lastIndexOf(".");
	const hasExtension = dot > 0 && dot < lowerBase.length - 1 && KNOWN_EXTENSIONS.has(lowerBase.slice(dot + 1));
	const isSpecial = KNOWN_FILE_NAMES.has(lowerBase);
	if (!isSpecial && !isDotfile && !hasExtension) return false;
	// Reject things that look like a sentence or shell command: spaces are allowed only when a path separator is present
	// or the token is a known file name (e.g. "my notes.md").
	if (/\s/.test(clean) && !/[\\/]/.test(clean) && !isSpecial) {
		// Single segment with spaces like "hello world.txt" is still a plausible file name: allow when it ends with an extension.
		if (!hasExtension) return false;
	}
	return true;
}

/** Extract a local preview path from a markdown anchor href; null for external links / anchors. */
export function localFilePathFromHref(href: string): string | null {
	const raw = (href ?? "").trim();
	if (!raw) return null;
	if (/^(?:https?:|mailto:|tel:|data:|javascript:)/i.test(raw) || raw.startsWith("#")) return null;
	let text = raw;
	if (/^file:\/\//i.test(text)) {
		try {
			text = decodeURIComponent(text.replace(/^file:\/\//i, ""));
		} catch {
			text = text.replace(/^file:\/\//i, "");
		}
	}
	// Drop query / fragment (anchors like README.md#usage → README.md; #L3-L5 line ranges are ignored for preview).
	text = text.replace(/[?#].*$/, "");
	try {
		if (/%[0-9a-f]{2}/i.test(text)) text = decodeURIComponent(text);
	} catch {
		// keep raw text
	}
	const normalized = normalizeFileLinkTarget(text);
	if (!normalized) return null;
	// Reject other URL schemes while allowing Windows drive paths like `D:/repo/file.ts`.
	if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(normalized) && !/^[A-Za-z]:[\\/]/.test(normalized)) return null;
	return looksLikeFilePath(normalized) ? normalized : null;
}

/**
 * Parse the body of a `file` fence: one file path per line (plain, backticked, or bullet-prefixed).
 * Returns null when the block is empty or contains anything that is not a plain local path, so the caller
 * can fall back to rendering an ordinary code block without losing text.
 */
export function parseFileBlockPaths(text: string): string[] | null {
	const lines = text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return null;
	const paths: string[] = [];
	for (const line of lines) {
		const candidate = line.replace(/^[-*+]\s+/, "").trim();
		const normalized = normalizeFileLinkTarget(candidate);
		if (!normalized || normalized.length > 500 || !looksLikeFilePath(candidate)) return null;
		if (normalized.includes("://")) return null;
		// Reject non-drive URL schemes while allowing Windows drive paths like `D:/repo/file.ts`.
		if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(normalized) && !/^[A-Za-z]:[\\/]/.test(normalized)) return null;
		if (/[\n\r\t<>|*?"]/.test(normalized)) return null;
		paths.push(normalized);
	}
	return paths.length > 0 ? paths : null;
}
