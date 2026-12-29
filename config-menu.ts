// /swarm config: edit swarm.yml through menus and forms, or the whole file.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { defaultsText, type HostFacts, mergeLists, projectFile, userFile } from "./config";
import { setEntry } from "./config-edit";
import { NEXT } from "./help";

const PLUGIN = "omp-swarm";

export interface ConfigMenuDeps {
	agentDir: string;
	trusted: boolean;
	host(): Promise<HostFacts>;
	rewrite(path: string, source: string, target: Record<string, unknown>): Promise<string | undefined>;
}

interface DutyFormValues {
	name?: string;
	agent: string;
	role?: string;
	use: string;
	first?: boolean;
	per?: number | string;
	from?: number | string;
}

const isMap = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const esc = (value: string): string => Bun.escapeHTML(value);

const form = (title: string, body: string, warning?: string): string =>
	`<form><h2>${esc(title)}</h2>${warning ? `<p><strong>${esc(warning)}</strong></p>` : ""}${body}</form>`;

function parseFile(text: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = Bun.YAML.parse(text);
		if (parsed === null || parsed === undefined) return {};
		return isMap(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

async function readText(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return undefined;
	}
}

/** Raw key lists from the layers, lowest first, as written in the files. */
function rawKeys(texts: (string | undefined)[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const text of texts) {
		if (text === undefined) continue;
		const keys = parseFile(text)?.keys;
		if (!isMap(keys)) continue;
		for (const [key, value] of Object.entries(keys)) {
			if (value === null) delete out[key];
			else out[key] = value;
		}
	}
	return out;
}

const normalizeKey = (raw: string): string => (/^[A-Z]$/.test(raw) ? `shift+${raw.toLowerCase()}` : raw);

/** Keys held by more than one action, in the order the actions are processed. */
function keyClashes(
	lists: Record<string, string[]>,
	actions: readonly string[],
): { key: string; raw: string; action: string; other: string }[] {
	const holder = new Map<string, { action: string; raw: string }>([["escape", { action: "back", raw: "escape" }]]);
	const out: { key: string; raw: string; action: string; other: string }[] = [];
	for (const action of actions) {
		for (const raw of new Set(lists[action] ?? [])) {
			const key = normalizeKey(raw);
			const held = holder.get(key);
			if (held && held.action !== action) out.push({ key, raw, action, other: held.action });
			else holder.set(key, { action, raw });
		}
	}
	return out;
}

function commentsLost(before: string, after: string): boolean {
	const kept = new Set(after.split(/\r?\n/).map(line => line.trim()));
	return before.split(/\r?\n/).some(line => {
		const trimmed = line.trim();
		return trimmed.startsWith("#") && !kept.has(trimmed);
	});
}

export async function editConfig(ctx: ExtensionCommandContext, deps: ConfigMenuDeps): Promise<void> {
	const files: Record<string, string> = { "For me (all projects)": userFile(deps.agentDir) };
	if (deps.trusted) files["For this project"] = projectFile(ctx.cwd);
	if (!ctx.hasUI) {
		process.stdout.write(`${Object.values(files).join("\n")}\n`);
		return;
	}
	const choice = await ctx.ui.select("Edit swarm config", Object.keys(files));
	const filePath = choice ? files[choice] : undefined;
	if (!filePath) return;

	const defaults = await defaultsText();
	const commented = defaults.replace(/^(?!#|$)/gm, "# ");
	const existing = await readText(filePath);
	let existed = existing !== undefined;
	let text = existing ?? commented;
	const parsedFile = parseFile(text);
	let file: Record<string, unknown> = parsedFile ?? {};

	const lowerLayers = [{ source: "defaults.yml", text: defaults }];
	if (filePath !== userFile(deps.agentDir)) {
		const userText = await readText(userFile(deps.agentDir));
		if (userText !== undefined) lowerLayers.push({ source: userFile(deps.agentDir), text: userText });
	}
	/** Warnings of the file being edited only; the user layer is read so a project file can build on it. */
	const validate = (candidate: string): string[] => {
		const { warnings } = mergeLists([...lowerLayers, { source: filePath, text: candidate }]);
		return warnings.filter(warning => warning.startsWith(`swarm.yml (${filePath})`));
	};

	const notifySaved = (): void => {
		if (ctx.mode === "tui") ctx.ui.notify(NEXT.config.replaceAll("{path}", filePath), "info");
		else ctx.ui.notify(`Saved ${filePath}. Simple values are in /settings, Plugins, ${PLUGIN}.`, "info");
	};

	const wholeFile = async (initialWarning?: string): Promise<void> => {
		let current = text;
		let warning = initialWarning;
		while (true) {
			const entered = await ctx.ui.editor(warning ? `swarm.yml — ${warning}` : "swarm.yml", current);
			if (entered === undefined) return;
			current = entered;
			const warnings = validate(current);
			if (warnings.length === 0) {
				await mkdir(dirname(filePath), { recursive: true });
				await writeFile(filePath, current);
				text = current;
				const parsed = parseFile(current);
				if (parsed !== undefined) file = parsed;
				existed = true;
				notifySaved();
				return;
			}
			warning = warnings[0];
			ctx.ui.notify(warnings.join("\n"), "error");
		}
	};

	if (parsedFile === undefined) {
		// Broken YAML: only the whole-file editor can fix it.
		const warnings = validate(text);
		if (warnings.length > 0) ctx.ui.notify(warnings.join("\n"), "error");
		await wholeFile(warnings[0]);
		return;
	}

	const lower = (() => {
		const { lists } = mergeLists(lowerLayers);
		return {
			duties: lists.duties,
			helpers: lists.helpers,
			checks: lists.checks,
			prompts: lists.prompts,
			keys: rawKeys(lowerLayers.map(layer => layer.text)),
		};
	})();

	const effective = () => mergeLists([...lowerLayers, { source: filePath, text }]).lists;

	const save = async (
		target: Record<string, unknown>,
		reopen: (warnings: string[]) => Promise<void>,
	): Promise<boolean> => {
		const newText = await deps.rewrite(filePath, text, target);
		if (newText === undefined) {
			ctx.ui.notify("Forms are not available here; edit the file instead.", "warning");
			await wholeFile();
			return false;
		}
		const warnings = validate(newText);
		if (warnings.length > 0) {
			await reopen(warnings);
			return false;
		}
		if (existed && commentsLost(text, newText)) {
			const ok = await ctx.ui.confirm("Comments in this file would be lost. Save anyway?", "");
			if (!ok) {
				await wholeFile();
				return false;
			}
		}
		await mkdir(dirname(filePath), { recursive: true });
		await writeFile(filePath, newText);
		text = newText;
		file = target;
		existed = true;
		notifySaved();
		return true;
	};

	const askForm = async (html: string): Promise<Record<string, unknown> | undefined> => {
		const result = await ctx.ui.formDialog!(html);
		return result?.data as Record<string, unknown> | undefined;
	};

	const dutyForm = async (
		id: string | undefined,
		values: DutyFormValues,
		host: HostFacts,
		warning?: string,
	): Promise<void> => {
		const agentNames = [...new Set([values.agent, ...(host.agents ?? []).map(agent => agent.name)].filter(Boolean))];
		const agentField =
			host.agents && host.agents.length > 0
				? `<label>Agent<select name="agent">${agentNames
						.map(
							name =>
								`<option value="${esc(name)}"${name === values.agent ? " selected" : ""}>${esc(name)}</option>`,
						)
						.join("")}</select></label>`
				: `<label>Agent<input type="text" name="agent" value="${esc(values.agent)}"></label>`;
		const roleOptions = [
			{ id: "", label: "The agent's own model" },
			...host.roles.map(role => ({ id: role.id, label: `@${role.id}` })),
		];
		if (values.role && !roleOptions.some(option => option.id === values.role)) {
			roleOptions.push({ id: values.role, label: `@${values.role}` });
		}
		const roleField = `<label>Role<select name="role">${roleOptions
			.map(
				option =>
					`<option value="${esc(option.id)}"${option.id === (values.role ?? "") ? " selected" : ""}>${esc(option.label)}</option>`,
			)
			.join("")}</select></label>`;
		const body = [
			id === undefined
				? `<label>Name<input type="text" name="name" value="${esc(values.name ?? "")}"></label>`
				: "",
			agentField,
			roleField,
			`<label>Use<textarea name="use" rows="3">${esc(values.use)}</textarea></label>`,
			`<label><input type="checkbox" name="first" value="true"${values.first ? " checked" : ""}> Goes first</label>`,
			`<label>One per<input type="number" name="per" min="1" value="${values.per === undefined ? "" : esc(String(values.per))}"></label>`,
			`<label>From<input type="number" name="from" min="1" value="${values.from === undefined ? "" : esc(String(values.from))}"></label>`,
			id === undefined ? "" : `<label><input type="checkbox" name="remove" value="true"> Remove this duty</label>`,
		].join("");
		const data = await askForm(form(id === undefined ? "Add a duty" : `Duty: ${id}`, body, warning));
		if (!data) return;
		const name = id ?? String(data.name ?? "").trim();
		const entered: DutyFormValues = {
			name,
			agent: String(data.agent ?? "").trim(),
			role: String(data.role ?? "").trim() || undefined,
			use: String(data.use ?? ""),
			first: data.first === "true" ? true : undefined,
			per: data.per === undefined || data.per === "" ? undefined : (data.per as number | string),
			from: data.from === undefined || data.from === "" ? undefined : (data.from as number | string),
		};
		if (!name) {
			await dutyForm(undefined, entered, host, "Name is required.");
			return;
		}
		if (id === undefined && effective().duties[name] !== undefined) {
			await dutyForm(undefined, entered, host, `A duty called ${name} already exists.`);
			return;
		}
		if (!entered.agent) {
			await dutyForm(id, entered, host, "Agent is required.");
			return;
		}
		if (data.remove === "true") {
			const target = setEntry(file, lower, ["duties", name], undefined);
			await save(target, async warnings => dutyForm(id, values, host, warnings[0]));
			return;
		}
		let target = file;
		target = setEntry(target, lower, ["duties", name, "agent"], entered.agent);
		target = setEntry(target, lower, ["duties", name, "role"], entered.role);
		target = setEntry(target, lower, ["duties", name, "use"], entered.use);
		target = setEntry(target, lower, ["duties", name, "first"], entered.first);
		target = setEntry(target, lower, ["duties", name, "per"], entered.per);
		target = setEntry(target, lower, ["duties", name, "from"], entered.from);
		await save(target, async warnings => dutyForm(id, entered, host, warnings[0]));
	};

	const dutiesMenu = async (): Promise<void> => {
		const host = await deps.host();
		const duties = effective().duties;
		const picked = await ctx.ui.select("Duty", [...Object.keys(duties), "Add a duty"]);
		if (!picked) return;
		if (picked === "Add a duty") {
			await dutyForm(undefined, { agent: "", use: "" }, host);
			return;
		}
		const duty = duties[picked]!;
		await dutyForm(
			picked,
			{ agent: duty.agent, role: duty.role, use: duty.use, first: duty.first, per: duty.per, from: duty.from },
			host,
		);
	};

	const checksForm = async (
		keys: string[],
		values: Record<string, string>,
		newName: string,
		newText: string,
		warning?: string,
	): Promise<void> => {
		const body = [
			...keys.map(
				key =>
					`<label>${esc(key)}<textarea name="check:${esc(key)}" rows="2">${esc(values[key] ?? "")}</textarea></label>`,
			),
			`<label>New point name<input type="text" name="newName" value="${esc(newName)}"></label>`,
			`<label>New point text<textarea name="newText" rows="2">${esc(newText)}</textarea></label>`,
		].join("");
		const data = await askForm(form("Interview points", body, warning));
		if (!data) return;
		const entered: Record<string, string> = {};
		for (const key of keys) entered[key] = String(data[`check:${key}`] ?? "");
		const name = String(data.newName ?? "").trim();
		const text = String(data.newText ?? "");
		if (name && !text.trim()) {
			await checksForm(keys, entered, name, text, "New point needs text.");
			return;
		}
		if (!name && text.trim()) {
			await checksForm(keys, entered, name, text, "New point needs a name.");
			return;
		}
		if (name && effective().checks[name] !== undefined) {
			await checksForm(keys, entered, name, text, `A point called ${name} already exists.`);
			return;
		}
		let target = file;
		for (const key of keys) {
			const value = entered[key]!.trim() === "" ? undefined : entered[key]!;
			target = setEntry(target, lower, ["checks", key], value);
		}
		if (name) target = setEntry(target, lower, ["checks", name], text);
		await save(target, async warnings => checksForm(keys, entered, name, text, warnings[0]));
	};

	const checksMenu = async (): Promise<void> => {
		const checks = effective().checks;
		const keys = Object.keys(checks);
		const values: Record<string, string> = {};
		for (const key of keys) values[key] = checks[key] ?? "";
		await checksForm(keys, values, "", "");
	};

	const keysForm = async (actions: string[], values: Record<string, string>, warning?: string): Promise<void> => {
		const body = actions
			.map(
				action =>
					`<label>${esc(action)}<input type="text" name="key:${esc(action)}" value="${esc(values[action] ?? "")}"></label>`,
			)
			.join("");
		const data = await askForm(form("Keys", body, warning));
		if (!data) return;
		const entered: Record<string, string> = {};
		const enteredLists: Record<string, string[]> = {};
		for (const action of actions) {
			entered[action] = String(data[`key:${action}`] ?? "");
			enteredLists[action] = [...new Set(entered[action]!.split(/\s+/).filter(Boolean))];
		}
		const currentRaw = rawKeys([...lowerLayers.map(layer => layer.text), text]);
		const currentLists: Record<string, string[]> = {};
		for (const action of actions) {
			const value = currentRaw[action];
			currentLists[action] = Array.isArray(value) ? value.map(String) : [];
		}
		const known = new Set(
			keyClashes(currentLists, actions).map(clash => `${clash.key}|${clash.action}|${clash.other}`),
		);
		const fresh = keyClashes(enteredLists, actions).find(
			clash => !known.has(`${clash.key}|${clash.action}|${clash.other}`),
		);
		if (fresh) {
			await keysForm(actions, entered, `keys.${fresh.action}: ${fresh.raw} is already used by keys.${fresh.other}`);
			return;
		}
		let target = file;
		for (const action of actions) {
			target = setEntry(target, lower, ["keys", action], enteredLists[action]!);
		}
		await save(target, async warnings => keysForm(actions, entered, warnings[0]));
	};

	const keysMenu = async (): Promise<void> => {
		const merged = effective().keys;
		const raw = rawKeys([...lowerLayers.map(layer => layer.text), text]);
		const actions = Object.keys(merged);
		const values: Record<string, string> = {};
		for (const action of actions) {
			const value = raw[action];
			const list = Array.isArray(value) ? value.map(String) : (merged[action] ?? []);
			values[action] = list.join(" ");
		}
		await keysForm(actions, values);
	};

	const editPrompt = async (
		label: string,
		entryPath: readonly string[],
		initial: string,
		warning?: string,
	): Promise<void> => {
		const entered = await ctx.ui.editor(warning ? `prompts.${label} — ${warning}` : `prompts.${label}`, initial);
		if (entered === undefined) return;
		const target = setEntry(file, lower, entryPath, entered);
		await save(target, async warnings => editPrompt(label, entryPath, entered, warnings[0]));
	};

	const promptsMenu = async (): Promise<void> => {
		const prompts = effective().prompts;
		const pieces: { label: string; path: string[]; text: string }[] = [
			{ label: "rating", path: ["prompts", "rating"], text: prompts.rating },
			{ label: "brief", path: ["prompts", "brief"], text: prompts.brief },
			{ label: "start", path: ["prompts", "start"], text: prompts.start },
			{ label: "interview", path: ["prompts", "interview"], text: prompts.interview },
			{ label: "extra", path: ["prompts", "extra"], text: prompts.extra },
			...Object.entries(prompts.rules).map(([id, text]) => ({
				label: `rules.${id}`,
				path: ["prompts", "rules", id],
				text,
			})),
			...Object.entries(prompts.parts).map(([id, text]) => ({
				label: `parts.${id}`,
				path: ["prompts", "parts", id],
				text,
			})),
		];
		const picked = await ctx.ui.select("Prompt", pieces.map(piece => piece.label));
		const piece = pieces.find(item => item.label === picked);
		if (!piece) return;
		await editPrompt(piece.label, piece.path, piece.text);
	};

	while (true) {
		const action = await ctx.ui.select("Edit swarm config", [
			"Duties",
			"Interview points",
			"Keys",
			"Prompts",
			"Whole file",
			"Done",
		]);
		if (!action || action === "Done") return;
		if (action === "Whole file") {
			await wholeFile();
			continue;
		}
		if (!ctx.ui.formDialog) {
			ctx.ui.notify("Forms are not available here; edit the file instead.", "warning");
			await wholeFile();
			continue;
		}
		if (action === "Duties") await dutiesMenu();
		else if (action === "Interview points") await checksMenu();
		else if (action === "Keys") await keysMenu();
		else if (action === "Prompts") await promptsMenu();
	}
}
