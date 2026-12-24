import type { ChatConfigOption, ChatConfigOptionValue } from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function normalizeChoice(raw: unknown, group?: string): ChatConfigOptionValue | null {
	if (!isRecord(raw)) return null;
	if (typeof raw.value !== "string") return null;
	const value = raw.value;
	const name = typeof raw.name === "string" && raw.name.trim() ? raw.name : value;
	const description = optionalString(raw.description);
	return {
		value,
		name,
		...(description ? { description } : {}),
		...(group ? { group } : {}),
	};
}

/**
 * Sanitize an ACP `configOptions` payload into the plain, persistable shape exposed by the chat API.
 * Supports flat select options, grouped select options (flattened while keeping the group label),
 * and boolean options; unknown/future option shapes are ignored instead of failing the whole list.
 */
export function normalizeChatConfigOptions(raw: unknown): ChatConfigOption[] {
	if (!Array.isArray(raw)) return [];
	const out: ChatConfigOption[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!isRecord(item)) continue;
		const id = optionalString(item.id);
		if (!id || seen.has(id)) continue;
		const name = optionalString(item.name) ?? id;
		const description = optionalString(item.description);
		const category = optionalString(item.category);
		const base = { id, name, ...(description ? { description } : {}), ...(category ? { category } : {}) };
		if (item.type === "boolean" && typeof item.currentValue === "boolean") {
			out.push({ ...base, type: "boolean", currentValue: item.currentValue });
			seen.add(id);
			continue;
		}
		if (item.type !== "select" || typeof item.currentValue !== "string") continue;
		const rawOptions = Array.isArray(item.options) ? item.options : [];
		const options: ChatConfigOptionValue[] = [];
		const optionValues = new Set<string>();
		for (const option of rawOptions) {
			if (!isRecord(option)) continue;
			if (Array.isArray(option.options)) {
				const group = optionalString(option.name) ?? optionalString(option.group) ?? "选项";
				for (const child of option.options) {
					const choice = normalizeChoice(child, group);
					if (!choice || optionValues.has(choice.value)) continue;
					optionValues.add(choice.value);
					options.push(choice);
				}
			} else {
				const choice = normalizeChoice(option);
				if (!choice || optionValues.has(choice.value)) continue;
				optionValues.add(choice.value);
				options.push(choice);
			}
		}
		out.push({ ...base, type: "select", currentValue: item.currentValue, options });
		seen.add(id);
	}
	return out;
}
