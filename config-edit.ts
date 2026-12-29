// Pure helpers for editing swarm.yml: the line of a key, the line where a
// broken file stops parsing, and setting one entry against the layer below.

const isMap = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 1-based line of the key at `path`, following indentation and skipping
 * comments. Undefined when the key is not written on a line of its own (a flow
 * map, for instance).
 */
export function lineOf(text: string, path: readonly string[]): number | undefined {
	if (path.length === 0) return undefined;
	const lines = text.split(/\r?\n/);
	let indent = -1;
	let from = 0;
	let found = -1;
	for (const key of path) {
		found = -1;
		let childIndent: number | undefined;
		let blockIndent: number | undefined;
		for (let i = from; i < lines.length; i++) {
			const raw = lines[i]!;
			const trimmed = raw.trim();
			if (trimmed === "" || trimmed.startsWith("#")) continue;
			const ind = raw.length - raw.trimStart().length;
			if (blockIndent !== undefined) {
				if (ind > blockIndent) continue;
				blockIndent = undefined;
			}
			if (ind <= indent) break;
			if (childIndent === undefined) childIndent = ind;
			if (ind < childIndent) break;
			if (ind > childIndent) continue;
			const match = /^(?:"([^"]*)"|'([^']*)'|([^:#\s][^:#]*?))\s*:(?:\s|$)/.exec(trimmed);
			if (!match) continue;
			const name = (match[1] ?? match[2] ?? match[3] ?? "").trim();
			const rest = trimmed.slice(match[0].length).replace(/\s+#.*$/, "").trim();
			if (/^[|>][+-]?\d*[+-]?$/.test(rest)) blockIndent = ind;
			if (name !== key) continue;
			found = i + 1;
			indent = ind;
			from = i + 1;
			break;
		}
		if (found === -1) return undefined;
	}
	return found;
}

/**
 * The line after the longest prefix of `text` (counted in lines) that still
 * parses as YAML. A file broken at line 7 gives 7.
 */
export function syntaxLine(text: string): number {
	const lines = text.split(/\r?\n/);
	for (let n = lines.length - 1; n >= 0; n--) {
		try {
			Bun.YAML.parse(lines.slice(0, n).join("\n"));
			return n + 1;
		} catch {
			// Try a shorter prefix.
		}
	}
	return 1;
}

function getAt(root: unknown, path: readonly string[]): unknown {
	let current = root;
	for (const key of path) {
		if (!isMap(current)) return undefined;
		current = current[key];
	}
	return current;
}

function clone(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(clone);
	if (!isMap(value)) return value;
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) out[key] = clone(item);
	return out;
}

function deleteAt(root: Record<string, unknown>, path: readonly string[]): void {
	const [key, ...rest] = path;
	if (key === undefined) return;
	if (rest.length === 0) {
		delete root[key];
		return;
	}
	const child = root[key];
	if (child === null) {
		// A null parent marks the whole entry removed; clearing a field under it clears the marker.
		delete root[key];
		return;
	}
	if (!isMap(child)) return;
	deleteAt(child, rest);
	if (Object.keys(child).length === 0) delete root[key];
}

function setAt(root: Record<string, unknown>, path: readonly string[], value: unknown): void {
	const [key, ...rest] = path;
	if (key === undefined) return;
	if (rest.length === 0) {
		root[key] = value;
		return;
	}
	const existing = root[key];
	const child = isMap(existing) ? existing : {};
	if (child !== existing) root[key] = child;
	setAt(child, rest, value);
}

/**
 * The file content after setting `path` to `value`, against the layer below
 * (`lower`):
 * - a value equal to the lower layer's is removed from the file;
 * - removing a value the lower layer has writes `null` (which clears it);
 * - a parent left empty is removed;
 * - a `null` parent (such as `duties: null`) counts as empty.
 */
export function setEntry(
	file: Record<string, unknown>,
	lower: unknown,
	path: readonly string[],
	value: unknown,
): Record<string, unknown> {
	const out = clone(file) as Record<string, unknown>;
	const lowerValue = getAt(lower, path);
	const remove = value === undefined ? lowerValue === undefined : Bun.deepEquals(value, lowerValue);
	if (remove) deleteAt(out, path);
	else setAt(out, path, value === undefined ? null : value);
	return out;
}
