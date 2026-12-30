// Configuration of omp-swarm and the prompts built from it. Single values come
// from omp's plugin settings (schema and defaults in package.json); lists and
// texts from defaults.yml, overridden by the user's and the project's swarm.yml.

import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { lineOf, syntaxLine } from "./config-edit";

export interface DutyDef {
	agent: string;
	/** Role id of omp's `modelRoles`, without "@". Absent: the agent's own model. */
	role?: string;
	use: string;
	first?: boolean;
	per?: number;
	from?: number;
}

export interface Lists {
	duties: Record<string, DutyDef>;
	helpers: Record<string, string>;
	checks: Record<string, string>;
	lessons: string[];
	prompts: Record<"brief" | "start" | "interview" | "extra", string> & {
		rules: Record<string, string>;
		parts: Record<string, string>;
	};
	keys: Record<string, string[]>;
}

export interface Values {
	boardKey: string;
	dismissKey: string;
	statusLine: boolean;
	maxMembers: number;
	workspace: "auto" | "shared" | "own";
	retro: boolean;
	pingPongLimit: number;
	quietMinutes: number;
	postMaxChars: number;
	readMaxChars: number;
	settledAt: number;
	judgeTimeoutSeconds: number;
	maxInterviewRounds: number;
	questionsPerForm: number;
	maxExtraQuestions: number;
}

export interface Config {
	values: Values;
	lists: Lists;
	warnings: string[];
}

export interface SettingSchema {
	type: "string" | "number" | "boolean" | "enum";
	default: string | number | boolean;
	values?: string[];
	min?: number;
	max?: number;
}

export interface AgentInfo {
	name: string;
	description: string;
}

/** A chat role of omp's `modelRoles`; `model` is absent while the user has not configured it. */
export interface RoleInfo {
	id: string;
	model?: string;
	builtIn: boolean;
}

/** What the prompts need to know about the omp they run in. `agents` is absent when omp could not list them. */
export interface HostFacts {
	agents?: AgentInfo[];
	roles: RoleInfo[];
	/** omp's `task.maxConcurrency`; 0 is unlimited. */
	maxConcurrency: number;
}

const DEFAULTS_FILE = join(import.meta.dir, "defaults.yml");

// ─── Single values ──────────────────────────────────────────────────────────

function settingProblem(value: unknown, schema: SettingSchema): string | undefined {
	if (schema.type === "enum") {
		return schema.values?.includes(value as string) ? undefined : `must be one of ${schema.values?.join(", ")}`;
	}
	if (typeof value !== schema.type || Number.isNaN(value)) return `must be a ${schema.type}`;
	if (schema.min !== undefined && (value as number) < schema.min) return `must be at least ${schema.min}`;
	if (schema.max !== undefined && (value as number) > schema.max) return `must be at most ${schema.max}`;
	return undefined;
}

export function resolveValues(
	schema: Record<string, SettingSchema>,
	stored: Record<string, unknown>,
): { values: Values; warnings: string[] } {
	const values: Record<string, unknown> = {};
	const warnings: string[] = [];
	for (const [key, setting] of Object.entries(schema)) {
		const value = stored[key];
		const problem = value === undefined ? undefined : settingProblem(value, setting);
		if (problem) warnings.push(`omp-swarm setting ${key} ${problem}; using ${JSON.stringify(setting.default)}`);
		values[key] = value === undefined || problem ? setting.default : value;
	}
	return { values: values as unknown as Values, warnings };
}

// ─── Lists and texts ────────────────────────────────────────────────────────

type YamlMap = Record<string, unknown>;

interface Check {
	ok(value: unknown): boolean;
	want: string;
}

const TEXT: Check = { ok: value => typeof value === "string", want: "a string" };
const FLAG: Check = { ok: value => typeof value === "boolean", want: "true or false" };
const COUNT: Check = { ok: value => Number.isInteger(value) && (value as number) >= 1, want: "a whole number from 1" };
const KEY_LIST: Check = {
	ok: value => Array.isArray(value) && value.every(key => typeof key === "string" && key !== ""),
	want: "a list of keys",
};
const DUTY_FIELDS: Record<string, Check> = { agent: TEXT, role: TEXT, use: TEXT, first: FLAG, per: COUNT, from: COUNT };
const PROMPT_TEXTS = ["brief", "start", "interview", "extra"] as const;

const isMap = (value: unknown): value is YamlMap =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const bareRole = (role: string): string => role.replace(/^@/, "");

/**
 * Merges layers of swarm.yml, lowest first. The first layer (defaults.yml)
 * names every rule, part and key action there is; a later layer that names
 * another one is told so. A wrong value loses only its own key.
 */
export function mergeLists(layers: { source: string; text: string | undefined }[]): {
	lists: Lists;
	warnings: string[];
} {
	const warnings: string[] = [];
	const lists: Lists = {
		duties: {},
		helpers: {},
		checks: {},
		lessons: [],
		prompts: { brief: "", start: "", interview: "", extra: "", rules: {}, parts: {} },
		keys: {},
	};
	let defaults: Lists | undefined;
	/** The last layer that set each key action; 0 is the defaults. */
	const keyLayers: Record<string, number> = {};
	const known = (path: string): object => {
		if (path === "keys") return defaults?.keys ?? {};
		return (path === "prompts.rules" ? defaults?.prompts.rules : defaults?.prompts.parts) ?? {};
	};

	const texts = layers.map(layer => layer.text);
	/** A warning with the file and line of `path`; the parent key's line when the key is not on one of its own. */
	const warnAt = (layer: number, path: readonly string[], message: string): void => {
		const text = texts[layer];
		const line =
			text === undefined
				? undefined
				: (lineOf(text, path) ?? (path.length > 1 ? lineOf(text, path.slice(0, -1)) : undefined));
		const source = layers[layer]?.source ?? "swarm.yml";
		const where = line === undefined ? `swarm.yml (${source})` : `swarm.yml (${source}), line ${line}`;
		warnings.push(`${where}: ${message}`);
	};

	layers.forEach(({ source, text }, layer) => {
		if (text === undefined) return;
		const warn = (path: readonly string[], message: string): void => warnAt(layer, path, message);
		let parsed: unknown;
		try {
			parsed = Bun.YAML.parse(text);
		} catch (error) {
			warnings.push(
				`swarm.yml (${source}), near line ${syntaxLine(text)}: not valid YAML, file ignored: ${error instanceof Error ? error.message : String(error)}`,
			);
			return;
		}
		if (parsed === null || parsed === undefined) return;
		if (!isMap(parsed)) {
			warn([], "must be a map, file ignored");
			return;
		}

		/** Runs `each` for the entries of a map value; an empty section changes nothing. */
		const entries = (path: string, value: unknown, target: object, each: (key: string, value: unknown) => void) => {
			if (value === null) return;
			if (!isMap(value)) warn(path.split("."), `${path} must be a map`);
			else for (const [key, item] of Object.entries(value)) each(key, item);
		};
		/** One value per key. With `closed`, only keys the defaults have. */
		const flat = <T>(
			path: string,
			value: unknown,
			target: Record<string, T>,
			check: Check,
			closed: boolean,
			layers?: Record<string, number>,
		) =>
			entries(path, value, target, (key, item) => {
				const keyPath = [...path.split("."), key];
				if (closed && layer > 0 && !Object.hasOwn(known(path), key)) warn(keyPath, `${path}.${key} is not known`);
				else if (item === null) {
					delete target[key];
					if (layers) delete layers[key];
				} else if (check.ok(item)) {
					target[key] = item as T;
					if (layers) layers[key] = layer;
				} else warn(keyPath, `${path}.${key} must be ${check.want}`);
			});
		for (const [section, value] of Object.entries(parsed)) {
			if (section === "helpers" || section === "checks") flat(section, value, lists[section], TEXT, false);
			else if (section === "keys") flat("keys", value, lists.keys, KEY_LIST, true, keyLayers);
			else if (section === "lessons") {
				if (value !== null) {
					if (!Array.isArray(value) || !value.every(item => typeof item === "string" && item.trim() !== "")) {
						warn(["lessons"], "lessons must be a list of texts");
					} else {
						for (const item of value as string[]) {
							if (!lists.lessons.includes(item)) lists.lessons.push(item);
						}
					}
				}
			} else if (section === "duties") {
				entries(section, value, lists.duties, (id, duty) => {
					if (duty === null) {
						delete lists.duties[id];
						return;
					}
					if (!isMap(duty)) {
						warn(["duties", id], `duties.${id} must be a map`);
						return;
					}
					const next: YamlMap = { ...lists.duties[id] };
					for (const [field, item] of Object.entries(duty)) {
						const check = Object.hasOwn(DUTY_FIELDS, field) ? DUTY_FIELDS[field] : undefined;
						if (!check) warn(["duties", id, field], `duties.${id}.${field} is not known`);
						else if (item === null && field !== "agent") delete next[field];
						else if (!check.ok(item)) warn(["duties", id, field], `duties.${id}.${field} must be ${check.want}`);
						else next[field] = field === "role" ? bareRole(item as string) : item;
					}
					if (next.agent !== undefined) lists.duties[id] = { use: "", ...next } as DutyDef;
					else if (!("agent" in duty)) warn(["duties", id, "agent"], `duties.${id}.agent must be ${TEXT.want}`);
				});
			} else if (section === "prompts") {
				entries(section, value, {}, (name, item) => {
					if (name === "rules" || name === "parts") flat(`prompts.${name}`, item, lists.prompts[name], TEXT, true);
					else if (!PROMPT_TEXTS.includes(name as (typeof PROMPT_TEXTS)[number]))
						warn(["prompts", name], `prompts.${name} is not known`);
					else if (item !== null && !TEXT.ok(item)) warn(["prompts", name], `prompts.${name} must be ${TEXT.want}`);
					else lists.prompts[name as (typeof PROMPT_TEXTS)[number]] = (item ?? "") as string;
				});
			} else warn([section], `${section} is not known`);
		}
		if (layer === 0) defaults = structuredClone(lists);
	});

	lists.keys = resolveKeys(lists.keys, keyLayers, (action, message) =>
		warnAt(keyLayers[action] ?? 0, ["keys", action], message),
	);
	return { lists, warnings };
}

const NAMED_KEYS = new Map<string, string>([
	..."escape enter tab space backspace delete insert clear home end up down left right"
		.split(" ")
		.map((name): [string, string] => [name, name]),
	["esc", "escape"],
	["return", "enter"],
	["pageup", "pageUp"],
	["pagedown", "pageDown"],
]);

/** The id omp reports for a key written in swarm.yml, such as `shift+g` for `G`; undefined when no key has that name. */
export function keyId(raw: string): string | undefined {
	const [, prefix, base] = /^((?:(?:ctrl|alt|shift|super)\+)*)(.+)$/iu.exec(raw) ?? [];
	if (base === undefined) return undefined;
	const lower = base.toLowerCase();
	const named = NAMED_KEYS.get(lower) ?? (/^f([1-9]|[12]\d|3[0-5])$/.test(lower) ? lower : undefined);
	if (!named && !/^[^\s\p{C}]$/u.test(base)) return undefined;
	const held = new Set(prefix.toLowerCase().split("+"));
	if (/^[A-Z]$/.test(base)) held.add("shift");
	const key = named ?? (/^[A-Z]$/.test(base) ? lower : base);
	const modifiers = ["ctrl", "alt", "shift", "super"].filter(name => held.has(name));
	// Shift alone with a symbol that needs it is reported as the symbol.
	if (modifiers.join() === "shift" && /^[!@#$%^&*()_+{}|:<>?~"]$/.test(key)) return key;
	return [...modifiers, key].join("+");
}

/**
 * Key ids as omp reports them, each on one action only: a key the user set wins over a default one without a
 * warning, two user keys that clash warn, as does a name no key has, and `back` always has escape.
 */
function resolveKeys(
	keys: Record<string, string[]>,
	layers: Record<string, number>,
	warn: (action: string, message: string) => void,
): Record<string, string[]> {
	const holder = new Map<string, string>([["escape", "back"]]);
	const out: Record<string, string[]> = {};
	const actions = Object.entries({ ...keys, back: ["escape", ...(keys.back ?? [])] });
	for (const [action] of actions) out[action] = [];
	// User layers first, so their keys win; the same layer keeps the table's order.
	const ordered = actions
		.map(([action, list], at) => ({ action, list, at, layer: layers[action] ?? 0 }))
		.sort((a, b) => b.layer - a.layer || a.at - b.at);
	for (const { action, list, layer } of ordered) {
		for (const raw of new Set(list)) {
			const key = keyId(raw);
			if (key === undefined) {
				warn(action, `keys.${action}: there is no key called "${raw}"`);
				continue;
			}
			const held = holder.get(key);
			if (held !== undefined && held !== action) {
				// A default key the user took over is dropped without a warning.
				if (layer > 0 || (layers[held] ?? 0) === 0) {
					warn(action, `keys.${action}: ${raw} is already used by keys.${held}`);
				}
			} else if (!out[action].includes(key)) {
				holder.set(key, action);
				out[action].push(key);
			}
		}
	}
	return out;
}

async function readText(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return undefined;
	}
}

export const defaultsText = (): Promise<string> => readFile(DEFAULTS_FILE, "utf8");
export const userFile = (agentDir: string): string => join(agentDir, "swarm.yml");
export const projectFile = (cwd: string): string => join(cwd, ".omp", "swarm.yml");

interface FileStamp {
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
}

const NO_FILE: FileStamp = { ino: -1, size: -1, mtimeMs: -1, ctimeMs: -1 };
const CONFIG_CACHE_LIMIT = 8;

interface ConfigCache {
	stamps: FileStamp[];
	settings: Record<string, SettingSchema>;
	lists: Lists;
	warnings: string[];
}

const configCache = new Map<string, ConfigCache>();

function stampOf(path: string): FileStamp {
	try {
		const stat = statSync(path, { throwIfNoEntry: false });
		return stat ? { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs } : NO_FILE;
	} catch {
		return NO_FILE;
	}
}

function sameStamps(a: readonly FileStamp[], b: readonly FileStamp[]): boolean {
	return (
		a.length === b.length &&
		a.every(
			(stamp, i) =>
				stamp.ino === b[i].ino &&
				stamp.size === b[i].size &&
				stamp.mtimeMs === b[i].mtimeMs &&
				stamp.ctimeMs === b[i].ctimeMs,
		)
	);
}

/** Reads every layer again: an edit applies to the next command, tool call or board. */
export async function loadConfig(
	cwd: string,
	agentDir: string,
	stored: Record<string, unknown>,
	projectTrusted = true,
): Promise<Config> {
	const manifestPath = join(import.meta.dir, "package.json");
	const user = userFile(agentDir);
	const project = projectFile(cwd);
	// omp started in the folder that holds the agent directory: one file, not two layers.
	// An untrusted project's file is not read or looked at.
	const readProject = projectTrusted && project !== user;
	const stamps = [
		stampOf(manifestPath),
		stampOf(DEFAULTS_FILE),
		stampOf(user),
		readProject ? stampOf(project) : NO_FILE,
	];
	const key = `${cwd}\0${agentDir}\0${projectTrusted}`;
	const cached = configCache.get(key);
	if (cached && sameStamps(cached.stamps, stamps)) {
		configCache.delete(key);
		configCache.set(key, cached);
		const { values, warnings } = resolveValues(cached.settings, stored);
		return { values, lists: cached.lists, warnings: [...warnings, ...cached.warnings] };
	}
	const [manifest, base, userText, projectText] = await Promise.all([
		readFile(manifestPath, "utf8"),
		defaultsText(),
		readText(user),
		readProject ? readText(project) : undefined,
	]);
	const settings = JSON.parse(manifest).omp.settings as Record<string, SettingSchema>;
	const { values, warnings } = resolveValues(settings, stored);
	const merged = mergeLists([
		{ source: DEFAULTS_FILE, text: base },
		{ source: user, text: userText },
		{ source: project, text: projectText },
	]);
	// A file that stat saw but could not be read is not remembered: the next call tries again.
	const read = (stamp: FileStamp, text: string | undefined): boolean => stamp === NO_FILE || text !== undefined;
	if (read(stamps[2], userText) && read(stamps[3], projectText)) {
		configCache.set(key, { stamps, settings, lists: merged.lists, warnings: merged.warnings });
	}
	if (configCache.size > CONFIG_CACHE_LIMIT) {
		const oldest = configCache.keys().next().value;
		if (oldest !== undefined) configCache.delete(oldest);
	}
	return { values, lists: merged.lists, warnings: [...warnings, ...merged.warnings] };
}

// ─── Prompts ────────────────────────────────────────────────────────────────

/** Replaces `{{name}}` in one pass: braces inside a value stay as they are. */
export function fill(template: string, vars: Record<string, string>, warnings?: string[]): string {
	return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, name: string) => {
		const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
		if (value !== undefined) return value;
		const warning = `prompts: {{${name}}} has no value`;
		if (warnings && !warnings.includes(warning)) warnings.push(warning);
		return "";
	});
}

/** Agents tagged by the user in chat are named m1, m2, … and are in no list. */
export const isTaggedAgent = (agent: string): boolean => /^m\d+$/.test(agent);

export function agentExists(agent: string, agents: AgentInfo[] | undefined): boolean {
	return !agents || isTaggedAgent(agent) || agents.some(known => known.name === agent);
}

/** The duties this omp can run. */
export function usableDuties(lists: Lists, agents: AgentInfo[] | undefined): [string, DutyDef][] {
	return Object.entries(lists.duties).filter(([, duty]) => agentExists(duty.agent, agents));
}

/** Most members that are not retired; 0 is unlimited. */
export function memberLimit(values: Values, maxConcurrency: number): number {
	const limits = [values.maxMembers, maxConcurrency].filter(limit => limit > 0);
	return limits.length > 0 ? Math.min(...limits) : 0;
}

function howMany(duty: DutyDef): string {
	const parts = [
		duty.per && `one per ${duty.per} workers`,
		duty.from && `from ${duty.from} workers up`,
		duty.first && "goes first",
	].filter(part => typeof part === "string");
	return parts.join(", ") || "as needed";
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const cell = (text: string): string => oneLine(text).replaceAll("|", "\\|");

export function dutyTable(config: Config, agents: AgentInfo[] | undefined): string {
	const duties = usableDuties(config.lists, agents);
	const lines = ["| Duty | Use it for | How many | Agent | Role |", "|---|---|---|---|---|"];
	for (const [id, duty] of duties) {
		const role = duty.role ? `@${duty.role}` : "";
		lines.push(`| ${cell(id)} | ${cell(duty.use)} | ${howMany(duty)} | ${cell(duty.agent)} | ${cell(role)} |`);
	}
	const helpers = Object.entries(config.lists.helpers);
	if (helpers.length > 0) lines.push("", "Roles that serve a tool, not a member:");
	for (const [role, text] of helpers) lines.push(`- @${bareRole(role)}: ${oneLine(text)}`);
	const others = (agents ?? []).filter(agent => !duties.some(([, duty]) => duty.agent === agent.name));
	if (others.length > 0) lines.push("", "Other agents you may use:");
	for (const agent of others) lines.push(`- ${agent.name}: ${oneLine(agent.description)}`);
	return lines.join("\n");
}

/** One line per model: the roles the duties use, and the user's own roles. */
export function roster(lists: Lists, roles: RoleInfo[]): string {
	const used = new Set(Object.values(lists.duties).flatMap(duty => (duty.role ? [duty.role] : [])));
	const shown = roles.filter(role => used.delete(role.id) || !role.builtIn);
	for (const id of used) shown.push({ id, builtIn: false });
	if (!shown.some(role => role.model)) return "No roles configured: every member runs on its agent's default model.";
	const byModel = Map.groupBy(shown, role => role.model ?? "not configured");
	return [...byModel].map(([model, group]) => `${group.map(role => `@${role.id}`).join(", ")} = ${model}`).join("\n");
}

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** Every value a prompt can use, inner texts already filled. */
function promptVars(config: Config, host: HostFacts): Record<string, string> {
	const { values, lists, warnings } = config;
	const { brief, parts } = lists.prompts;
	const limit = memberLimit(values, host.maxConcurrency);
	const vars: Record<string, string> = {};
	for (const [key, value] of Object.entries(values)) vars[key] = String(value);
	vars.maxMembers = String(limit);
	vars.boardHint = values.boardKey ? `\`${values.boardKey}\` or \`/swarm board\`` : "`/swarm board`";
	vars.duties = dutyTable(config, host.agents);
	vars.roles = roster(lists, host.roles);
	vars.brief = fill(brief, vars, warnings);
	const part = (name: string): string => fill(parts[name] ?? "", vars, warnings);
	vars.lessonList = lists.lessons.map(lesson => `- ${lesson}`).join("\n");
	vars.lessons = lists.lessons.length > 0 ? part("lessons") : "";
	vars.memberLimit = limit > 0 ? part("memberLimit") : "";
	vars.roundLimit = values.maxInterviewRounds > 0 ? part("roundLimit") : "";
	vars.workspaceRule = part(`workspace${capital(values.workspace)}`);
	vars.finishPlain = part("finishPlain");
	vars.finishRule = part(values.retro ? "finishReviewed" : "finishPlain");
	return vars;
}

/** The rules every member gets when the plugin spawns it. */
export function memberBrief(config: Config, host: HostFacts): string {
	return promptVars(config, host).brief;
}

/** The coordinator's rules, numbered, then the kept lessons, then the user's own text. */
export function rulesText(config: Config, host: HostFacts, vars = promptVars(config, host)): string {
	const rules = Object.values(config.lists.prompts.rules).map(rule => fill(rule, vars, config.warnings).trim());
	const numbered = rules.filter(rule => rule !== "").map((rule, i) => `${i + 1}. ${rule}`);
	const lessons = vars.lessons.trim();
	const extra = fill(config.lists.prompts.extra, vars, config.warnings).trim();
	return [...numbered, ...(lessons ? [lessons] : []), ...(extra ? [extra] : [])].join("\n\n");
}

export function swarmPrompt(task: string, config: Config, host: HostFacts, ruled = false): string {
	const vars = promptVars(config, host);
	if (ruled) return fill(config.lists.prompts.parts.nextTask ?? "", { ...vars, task }, config.warnings);
	return fill(config.lists.prompts.start, { ...vars, rules: rulesText(config, host, vars), task }, config.warnings);
}

export function planPrompt(task: string, config: Config, host: HostFacts): string {
	const vars: Record<string, string> = {
		...promptVars(config, host),
		task: task || "Plan the work discussed in this conversation.",
	};
	let template = config.lists.prompts.interview;
	// No lessons: drop the placeholder line and the blank line after it, not the user's own text.
	if (vars.lessons === "") template = template.replace(/\{\{\s*lessons\s*\}\}\r?\n(?:[ \t]*\r?\n)?/g, "");
	return fill(template, vars, config.warnings);
}
