import type {
	AutoCharter,
	AutoDeliveryArtifact,
	AutoDeliveryPolicy,
	AutoDeliveryRisk,
	AutoDeliveryRiskProfile,
	AutoRiskCategory,
} from "@app/protocol";

/** Baseline v1 deterministic delivery-risk assessment + gate helpers (pure). */

/** Match a workspace-relative POSIX path against a glob supporting star, question mark and double-star (including a trailing double-star slash). */
export function pathMatchesGlob(relPath: string, pattern: string): boolean {
	const path = relPath.replace(/\\/g, "/");
	let glob = pattern.trim().replace(/\\/g, "/");
	while (glob.startsWith("./")) glob = glob.slice(2);
	if (!glob) return false;
	if (glob.endsWith("/")) glob += "**";
	let regex = "";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i]!;
		if (ch === "*") {
			if (glob[i + 1] === "*") {
				i++;
				if (glob[i + 1] === "/") {
					i++;
					regex += "(?:.*/)?";
				} else {
					regex += ".*";
				}
			} else {
				regex += "[^\/]*";
			}
		} else if (ch === "?") {
			regex += "[^\/]";
		} else {
			const special = ".+^${}()|[]" + String.fromCharCode(92);
			regex += special.includes(ch) ? String.fromCharCode(92) + ch : ch;
		}
	}
	try {
		return new RegExp(`^${regex}$`).test(path);
	} catch {
		return false;
	}
}

const LOCKFILES = new Set(["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "npm-shrinkwrap.json", "bun.lockb"]);
const DEP_MANIFESTS = /(^|\/)package\.json$/i;
const DOC_EXT = /\.(md|mdx|txt|rst|adoc)$/i;
const TEST_FILE = /(^|\/)(__tests__\/|[^\/]*\.(test|spec)\.[cm]?[jt]sx?$)/i;
const CI_PATTERNS = /(^|\/)(\.github\/|\.gitlab-ci\.ya?ml|\.circleci\/|azure-pipelines\.ya?ml|Jenkinsfile|\.travis\.ya?ml|appveyor\.ya?ml)/i;
const MIGRATION = /(^|\/)(migrations?|db\/migrate|prisma\/migrations)(\/|$)|migration/i;
const AUTH_CRYPTO = /(^|\/)(auth|crypto|secrets?|credentials?)(\/|$)|(^|\/)[^\/]*(secret|credential|private[_-]?key|passwd|password)[^\/]*$|[^\/]*\.(pem|key|p12|pfx|jks|keystore)$/i;
const BUILD_CONFIG = /(^|\/)(tsconfig[^\/]*\.json|jsconfig[^\/]*\.json|vite\.config\.[cm]?[jt]s|webpack\.[^\/]*|rollup\.config\.[cm]?[jt]s|esbuild\.[^\/]*|babel\.config\.[cm]?[jt]s|\.babelrc|vitest\.config\.[cm]?[jt]s|jest\.config\.[cm]?[jt]s|Makefile|turbo\.json|nx\.json|pnpm-workspace\.yaml|lerna\.json)$/i;
const BINARY_EXT = /\.(exe|dll|so|dylib|bin|node|wasm|zip|tar|gz|tgz|bz2|xz|7z|jar|class|o|a|lib|dmg|pkg|msi)$/i;
const SCRIPTISH = /\.(sh|bash|zsh|ps1|bat|cmd)$/i;
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|swift|c|cc|cpp|h|hpp|cs|rb|php|scala|sql|vue|svelte|html|css|scss|less)$/i;

export interface DeliveryRiskInput {
	artifact: Pick<AutoDeliveryArtifact, "changedFiles">;
	charter?: Pick<AutoCharter, "constraints"> | null;
	policy: Pick<AutoDeliveryPolicy, "protectedPaths">;
}

/** Deterministically grade the delivery risk from changed file paths/status (no content heuristics beyond paths). */
export function assessDeliveryRisk(input: DeliveryRiskInput): AutoDeliveryRiskProfile {
	const categories = new Set<AutoRiskCategory>();
	const reasons: string[] = [];
	const files = input.artifact.changedFiles;
	let deletedTests = false;
	const add = (category: AutoRiskCategory, reason: string): void => {
		categories.add(category);
		if (!reasons.includes(reason)) reasons.push(reason);
	};

	for (const file of files) {
		const path = file.path.replace(/\\/g, "/");
		const base = path.split("/").pop() ?? path;
		const deleted = file.status === "deleted";

		if (LOCKFILES.has(base.toLowerCase()) || /(^|\/)[^\/]+\.lock$/i.test(path)) {
			add("lockfile", `变更锁文件：${path}`);
			add("deps", `依赖锁变化：${path}`);
			continue;
		}
		if (DEP_MANIFESTS.test(path)) {
			add("deps", `依赖清单变化：${path}`);
			continue;
		}
		if (BINARY_EXT.test(base)) {
			add("binary", `二进制/可执行文件变化：${path}`);
			continue;
		}
		if (MIGRATION.test(path)) {
			add("migration", `数据库迁移变化：${path}`);
			continue;
		}
		if (AUTH_CRYPTO.test(path)) {
			add("auth_crypto", `认证/加密/凭据相关变化：${path}`);
			continue;
		}
		if (CI_PATTERNS.test(path) || /(^|\/)Dockerfile[^\/]*$/i.test(path)) {
			add("ci", `CI/部署/容器配置变化：${path}`);
			continue;
		}
		const protectedHit = (input.policy.protectedPaths ?? []).find((pattern) => pathMatchesGlob(path, pattern));
		if (protectedHit) {
			add("protected_path", `命中受保护路径（${protectedHit}）：${path}`);
			continue;
		}
		if (BUILD_CONFIG.test(path)) {
			add("config", `构建/测试配置变化：${path}`);
			continue;
		}
		if (SCRIPTISH.test(base)) {
			add("config", `脚本文件变化：${path}`);
			continue;
		}
		if (TEST_FILE.test(path) || /(^|\/)(tests?|__tests__|__snapshots__)\//i.test(path)) {
			if (deleted) {
				deletedTests = true;
				add("tests", `删除测试文件：${path}`);
			} else {
				add("tests", `测试文件变化：${path}`);
			}
			continue;
		}
		if (DOC_EXT.test(base) || /(^|\/)(docs?|documentation)\//i.test(path) || /^(readme|license|changelog)/i.test(base)) {
			add("docs", `文档变化：${path}`);
			continue;
		}
		if (CODE_EXT.test(base)) {
			add("core_code", `源码变化：${path}`);
			continue;
		}
		add("config", `配置/其它文件变化：${path}`);
	}

	const criticalCats: AutoRiskCategory[] = ["deps", "lockfile", "ci", "auth_crypto", "migration", "binary", "protected_path"];
	const highCats: AutoRiskCategory[] = ["config"];
	let level: AutoDeliveryRisk = "low";
	if (criticalCats.some((c) => categories.has(c))) {
		level = "critical";
	} else if (highCats.some((c) => categories.has(c)) || deletedTests || files.length > 25) {
		level = "high";
		if (deletedTests) reasons.push("删除测试文件属于高风险变更：只能人工审阅应用");
	} else if (categories.has("core_code")) {
		level = "medium";
	} else if (categories.has("tests") && !files.some((f) => f.status === "deleted" && TEST_FILE.test(f.path))) {
		level = "low";
	} else if (categories.size === 0) {
		level = "low";
		reasons.push("无改动或仅低风险变更");
	}
	if (level === "high" && files.length > 25) reasons.push(`变更文件数 ${files.length} > 25`);
	if (level === "critical") reasons.push("存在依赖/CI/认证/迁移/二进制/受保护路径等高危类别：只能人工审阅应用，禁止自动应用");
	if (level === "medium") reasons.push("常规源码改动：人工审阅应用；满足策略时允许自动应用");
	if (level === "low") reasons.push("低风险改动（文档/测试/小改）：按策略可人工或自动应用");
	return { level, categories: [...categories], reasons };
}
