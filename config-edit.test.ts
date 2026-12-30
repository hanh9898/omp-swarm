import { afterAll, describe, expect, spyOn, test } from "bun:test";
import "./test-omp";
import * as fsp from "node:fs/promises";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { defaultsText, type HostFacts, keyId, mergeLists, resolveValues, swarmPrompt } from "./config";
import { lineOf, setEntry, syntaxLine } from "./config-edit";
import { editConfig } from "./config-menu";

const root = mkdtempSync(join(tmpdir(), "omp-swarm-config-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const filesIn = (dir: string): string[] => readdirSync(dir).filter(name => !name.endsWith(".lock"));
let cases = 0;
const freshDir = (): string => {
	const dir = join(root, String(++cases));
	mkdirSync(dir);
	return dir;
};

describe("keyId", () => {
	test("gives the id omp reports for every way to write a key", () => {
		const ids = {
			w: "w",
			G: "shift+g",
			"?": "?",
			"shift+?": "?",
			"+": "+",
			"ctrl++": "ctrl++",
			đ: "đ",
			ESC: "escape",
			PageUp: "pageUp",
			F12: "f12",
			"Shift+Ctrl+x": "ctrl+shift+x",
			"shift+tab": "shift+tab",
		};
		expect(Object.fromEntries(Object.keys(ids).map(raw => [raw, keyId(raw)]))).toEqual(ids);
	});

	test("knows a name no key has", () => {
		for (const raw of ["ew", "ctrl+", "ctrl", "hyper+x", "f0", "f36", " ", "", "constructor", "__proto__"]) {
			expect(keyId(raw)).toBeUndefined();
		}
	});
});

describe("lineOf", () => {
	const text = [
		"# duties: not this one",
		"duties:",
		"  verifier:",
		"    agent: task",
		"    role: slow",
		"  scout: { agent: scout }",
		"keys:",
		"  zoom: [z]",
	].join("\n");

	test("finds nested keys and skips comments", () => {
		expect(lineOf(text, ["duties"])).toBe(2);
		expect(lineOf(text, ["duties", "verifier"])).toBe(3);
		expect(lineOf(text, ["duties", "verifier", "role"])).toBe(5);
		expect(lineOf(text, ["keys", "zoom"])).toBe(8);
	});

	test("returns undefined for a key inside a flow map or missing", () => {
		expect(lineOf(text, ["duties", "scout", "agent"])).toBeUndefined();
		expect(lineOf(text, ["duties", "nobody"])).toBeUndefined();
		expect(lineOf(text, [])).toBeUndefined();
	});

	test("matches only direct children of the parent", () => {
		const nested = "prompts:\n  rules:\n    finish: a\n  finish: 3\n";
		expect(lineOf(nested, ["prompts", "finish"])).toBe(4);
	});

	test("skips block scalar content", () => {
		const block = "prompts:\n  brief: |-\n    keys: are\nkeys: 5\n";
		expect(lineOf(block, ["keys"])).toBe(4);
		const rootBlock = "brief: |-\n  keys: are\nkeys: 5\n";
		expect(lineOf(rootBlock, ["keys"])).toBe(3);
	});
});

describe("syntaxLine", () => {
	test("names the line where a broken file stops parsing", () => {
		const broken = [
			"duties:",
			"  worker:",
			"    agent: task",
			"    use: x",
			"keys:",
			"  zoom: [z]",
			"  up: [k",
			"  down: [j]",
		].join("\n");
		expect(syntaxLine(broken)).toBe(7);
		expect(syntaxLine("duties: [unclosed")).toBe(1);
	});
});

describe("setEntry", () => {
	const lower = {
		duties: { verifier: { agent: "task", role: "slow", use: "Check." } },
		keys: { zoom: ["z"] },
		checks: { goal: "Goal?" },
	};

	test("a value equal to the lower layer is removed from the file", () => {
		const file = { duties: { verifier: { role: "slow", use: "Mine." } } };
		expect(setEntry(file, lower, ["duties", "verifier", "role"], "slow")).toEqual({
			duties: { verifier: { use: "Mine." } },
		});
		expect(setEntry(file, lower, ["duties", "verifier", "use"], "Check.")).toEqual({
			duties: { verifier: { role: "slow" } },
		});
	});

	test("removing a value the lower layer has writes null, and an empty parent goes", () => {
		const file = { duties: { verifier: { role: "slow" } } };
		expect(setEntry(file, lower, ["duties", "verifier", "role"], undefined)).toEqual({
			duties: { verifier: { role: null } },
		});
		expect(setEntry(file, lower, ["duties", "verifier"], undefined)).toEqual({ duties: { verifier: null } });
		const fresh = { duties: { mine: { agent: "task" } } };
		expect(setEntry(fresh, lower, ["duties", "mine"], undefined)).toEqual({});
	});

	test("duties: null counts as empty", () => {
		expect(setEntry({ duties: null }, lower, ["duties", "verifier", "role"], "plan")).toEqual({
			duties: { verifier: { role: "plan" } },
		});
	});

	test("arrays and objects compare deeply", () => {
		expect(setEntry({ keys: { zoom: ["z"] } }, lower, ["keys", "zoom"], ["z"])).toEqual({});
		expect(setEntry({ keys: { zoom: ["z"] } }, lower, ["keys", "zoom"], ["x"])).toEqual({
			keys: { zoom: ["x"] },
		});
	});
});

describe("mergeLists line numbers", () => {
	test("a wrong value names its line, a broken file names where it stops", () => {
		const defaults = "duties:\n  verifier:\n    agent: task\n    use: Check.\nchecks:\n  goal: Goal?\n";
		const user = ["duties:", "  verifier:", "    agent: 5", "    role: mine", "checks:", "  goal: [1]"].join("\n");
		const { warnings } = mergeLists([
			{ source: "defaults.yml", text: defaults },
			{ source: "/home/me/.omp/agent/swarm.yml", text: user },
			{ source: "/project/.omp/swarm.yml", text: "duties:\n  worker: { agent: task\n  scout: [x" },
		]);
		expect(warnings[0]).toBe(
			"swarm.yml (/home/me/.omp/agent/swarm.yml), line 3: duties.verifier.agent must be a string",
		);
		expect(warnings[1]).toBe("swarm.yml (/home/me/.omp/agent/swarm.yml), line 6: checks.goal must be a string");
		expect(warnings[2]).toMatch(
			/^swarm\.yml \(\/project\/\.omp\/swarm\.yml\), near line 2: not valid YAML, file ignored: /,
		);
	});

	test("a key inside a flow map reports its parent's line", () => {
		const { warnings } = mergeLists([
			{ source: "defaults.yml", text: "duties:\n  worker:\n    agent: task\n    use: x\n" },
			{ source: "user", text: "duties:\n  worker: { agent: 5 }" },
		]);
		expect(warnings[0]).toBe("swarm.yml (user), line 2: duties.worker.agent must be a string");
	});
});

describe("swarmPrompt", () => {
	test("ruled uses the nextTask part instead of the start prompt", async () => {
		const defaults = await defaultsText();
		const { lists } = mergeLists([
			{ source: "defaults.yml", text: defaults },
			{ source: "user", text: 'prompts:\n  parts:\n    nextTask: "Next: {{task}}"\n' },
		]);
		const { settings } = JSON.parse(readFileSync(join(import.meta.dir, "package.json"), "utf8")).omp;
		const config = { values: resolveValues(settings, {}).values, lists, warnings: [] };
		const host: HostFacts = { agents: [], roles: [], maxConcurrency: 32 };
		expect(swarmPrompt("Do it", config, host, true)).toBe("Next: Do it");
		expect(swarmPrompt("Do it", config, host)).toContain("Run this task as a swarm");
	});
});

// ─── config-menu.ts ─────────────────────────────────────────────────────────

interface FakeUi {
	selects: string[];
	forms: string[];
	editors: { title: string; text: string }[];
	notifies: { text: string; level?: string }[];
	confirms: { title: string; message: string }[];
	select: (title: string, options: string[]) => Promise<string | undefined>;
	formDialog?: (html: string) => Promise<{ data: Record<string, unknown> } | undefined>;
	editor: (title: string, text: string) => Promise<string | undefined>;
	notify: (text: string, level?: string) => void;
	confirm: (title: string, message: string) => Promise<boolean>;
}

function fakeCtx(
	dir: string,
	script: {
		select: (string | undefined)[];
		form?: (Record<string, unknown> | undefined)[];
		editor?: (string | undefined)[];
		confirm?: boolean[];
		noForm?: boolean;
	},
): { ctx: ExtensionCommandContext; ui: FakeUi } {
	const ui: FakeUi = {
		selects: [],
		forms: [],
		editors: [],
		notifies: [],
		confirms: [],
		select: async (title, _options) => {
			ui.selects.push(title);
			return script.select.shift();
		},
		editor: async (title, text) => {
			ui.editors.push({ title, text });
			return script.editor?.shift();
		},
		notify: (text, level) => void ui.notifies.push({ text, level }),
		confirm: async (title, message) => {
			ui.confirms.push({ title, message });
			return script.confirm?.shift() ?? false;
		},
	};
	if (!script.noForm) {
		ui.formDialog = async html => {
			ui.forms.push(html);
			const data = script.form?.shift();
			return data === undefined ? undefined : { data };
		};
	}
	return { ctx: { cwd: dir, hasUI: true, mode: "tui", ui } as unknown as ExtensionCommandContext, ui };
}

const hostFacts = async (): Promise<HostFacts> => ({
	agents: ["task", "sonic", "scout"].map(name => ({ name, description: name })),
	roles: [
		{ id: "plan", model: "a/big", builtIn: true },
		{ id: "slow", model: "a/big", builtIn: true },
	],
	maxConcurrency: 32,
});

const keepComments = (source: string, target: Record<string, unknown>): string => {
	const comments = source.split(/\r?\n/).filter(line => line.trim().startsWith("#"));
	return [...comments, Bun.YAML.stringify(target)].join("\n");
};

const deps = (
	dir: string,
	rewrite: (path: string, source: string, target: Record<string, unknown>) => string | undefined = (_path, source, target) =>
		keepComments(source, target),
) => ({
	agentDir: dir,
	trusted: true,
	host: hostFacts,
	rewrite: async (path: string, source: string, target: Record<string, unknown>) => rewrite(path, source, target),
});

const rawKeys = (texts: string[]): Record<string, unknown> => {
	const out: Record<string, unknown> = {};
	for (const text of texts) {
		const parsed = Bun.YAML.parse(text) as { keys?: Record<string, unknown> } | null;
		if (parsed?.keys && typeof parsed.keys === "object") Object.assign(out, parsed.keys);
	}
	return out;
};

describe("editConfig", () => {
	test("changing a duty's role writes only that change and keeps comments", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const initial = "# keep me\nduties:\n  verifier:\n    role: slow\n";
		writeFileSync(path, initial);
		const defaults = await defaultsText();
		const duty = mergeLists([
			{ source: "defaults.yml", text: defaults },
			{ source: path, text: initial },
		]).lists.duties.verifier!;
		const targets: Record<string, unknown>[] = [];
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Duties", "verifier", "Done"],
			form: [{ agent: duty.agent, role: "plan", use: duty.use, per: duty.per }],
		});
		await editConfig(
			ctx,
			deps(dir, (_path, source, target) => {
				targets.push(target);
				return keepComments(source, target);
			}),
		);
		expect(targets).toEqual([{ duties: { verifier: { role: "plan" } } }]);
		const saved = readFileSync(path, "utf8");
		expect(saved).toContain("# keep me");
		expect(saved).toContain("role: plan");
		expect(saved).not.toContain("role: slow");
		expect(ui.notifies.at(-1)?.text).toBe(`Saved ${path}. It applies to the next command.`);
	});

	test("adding a duty writes its fields, removing one writes null", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		writeFileSync(path, "# keep\nduties:\n  scout:\n    use: Mine.\n");
		const { ctx } = fakeCtx(dir, {
			select: ["For me (all projects)", "Duties", "Add a duty", "Duties", "scout", "Done"],
			form: [
				{ name: "tester", agent: "task", role: "slow", use: "Tests.", first: "true", per: 2, from: 3 },
				{ remove: "true", agent: "scout", role: "", use: "Mine." },
			],
		});
		await editConfig(ctx, deps(dir));
		const parsed = Bun.YAML.parse(readFileSync(path, "utf8")) as {
			duties: Record<string, unknown>;
		};
		expect(parsed.duties.tester).toEqual({
			agent: "task",
			role: "slow",
			use: "Tests.",
			first: true,
			per: 2,
			from: 3,
		});
		expect(parsed.duties.scout).toBeNull();
	});

	test("clearing an interview point writes null and clearing a key writes an empty list", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const initial = "checks:\n  goal: Mine.\nkeys:\n  zoom: [x]\n";
		writeFileSync(path, initial);
		const defaults = await defaultsText();
		const checks = mergeLists([
			{ source: "defaults.yml", text: defaults },
			{ source: path, text: initial },
		]).lists.checks;
		const checkData: Record<string, unknown> = { newName: "", newText: "" };
		for (const [key, text] of Object.entries(checks)) checkData[`check:${key}`] = key === "goal" ? "" : text;
		const raw = rawKeys([defaults, initial]);
		const keyData: Record<string, unknown> = {};
		for (const action of Object.keys(raw)) keyData[`key:${action}`] = action === "zoom" ? "" : (raw[action] as string[]).join(" ");
		const { ctx } = fakeCtx(dir, {
			select: ["For me (all projects)", "Interview points", "Keys", "Done"],
			form: [checkData, keyData],
		});
		await editConfig(ctx, deps(dir));
		const parsed = Bun.YAML.parse(readFileSync(path, "utf8")) as {
			checks: Record<string, unknown>;
			keys: Record<string, unknown>;
		};
		expect(parsed.checks.goal).toBeNull();
		expect(parsed.keys.zoom).toEqual([]);
	});

	test("a key that cannot be pressed reopens the form with the text just entered", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const initial = "keys:\n  zoom: [z]\n";
		writeFileSync(path, initial);
		const raw = rawKeys([await defaultsText(), initial]);
		const data: Record<string, unknown> = {};
		for (const action of Object.keys(raw)) data[`key:${action}`] = (raw[action] as string[]).join(" ");
		data["key:write"] = "ew";
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Keys", "Done"],
			form: [data, undefined],
		});
		await editConfig(ctx, deps(dir));
		expect(ui.forms).toHaveLength(2);
		expect(ui.forms[1]).toContain('value="ew"');
		expect(ui.forms[1]).toContain("there is no key called");
		expect(readFileSync(path, "utf8")).toBe(initial);
	});

	test("a duplicate key reopens the form with the text just entered", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const initial = "keys:\n  zoom: [z]\n";
		writeFileSync(path, initial);
		const defaults = await defaultsText();
		const raw = rawKeys([defaults, initial]);
		const data: Record<string, unknown> = {};
		for (const action of Object.keys(raw)) data[`key:${action}`] = (raw[action] as string[]).join(" ");
		data["key:zoom"] = "x";
		data["key:last"] = "x";
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Keys", "Done"],
			form: [data, undefined],
		});
		await editConfig(ctx, deps(dir));
		expect(ui.forms).toHaveLength(2);
		expect(ui.forms[1]).toContain('value="x"');
		expect(ui.forms[1]).toContain("keys.zoom: x is already used by keys.last");
		expect(readFileSync(path, "utf8")).toBe(initial);
	});

	test("losing comments asks first; no opens the whole-file editor", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const initial = "# keep me\nkeys:\n  zoom: [z]\n";
		writeFileSync(path, initial);
		const defaults = await defaultsText();
		const raw = rawKeys([defaults, initial]);
		const data: Record<string, unknown> = {};
		for (const action of Object.keys(raw)) data[`key:${action}`] = (raw[action] as string[]).join(" ");
		data["key:zoom"] = "x";
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Keys", "Done"],
			form: [data],
			confirm: [false],
			editor: [undefined],
		});
		await editConfig(ctx, deps(dir, (_path, _source, target) => Bun.YAML.stringify(target)));
		expect(ui.confirms[0]?.title).toBe("Comments in this file would be lost. Save anyway?");
		expect(ui.editors).toHaveLength(1);
		expect(readFileSync(path, "utf8")).toBe(initial);
	});

	test("no formDialog opens the whole-file editor and says so", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		writeFileSync(path, "keys:\n  zoom: [z]\n");
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Duties", "Done"],
			editor: [undefined],
			noForm: true,
		});
		await editConfig(ctx, deps(dir));
		expect(ui.notifies.some(note => note.text === "Forms are not available here; edit the file instead.")).toBe(true);
		expect(ui.editors).toHaveLength(1);
	});

	test("rewrite returning undefined falls back to the whole-file editor", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		writeFileSync(path, "keys:\n  zoom: [z]\n");
		const defaults = await defaultsText();
		const raw = rawKeys([defaults, "keys:\n  zoom: [z]\n"]);
		const data: Record<string, unknown> = {};
		for (const action of Object.keys(raw)) data[`key:${action}`] = (raw[action] as string[]).join(" ");
		data["key:zoom"] = "x";
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Keys", "Done"],
			form: [data],
			editor: [undefined],
		});
		await editConfig(ctx, deps(dir, () => undefined));
		expect(ui.notifies.some(note => note.text === "Forms are not available here; edit the file instead.")).toBe(true);
		expect(ui.editors).toHaveLength(1);
	});

	test("a duplicate of a default key reopens the form, but a file that already took it over saves", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const defaults = await defaultsText();
		const raw = rawKeys([defaults]);
		const data: Record<string, unknown> = {};
		for (const action of Object.keys(raw)) data[`key:${action}`] = (raw[action] as string[]).join(" ");
		data["key:write"] = "j";
		const first = fakeCtx(dir, {
			select: ["For me (all projects)", "Keys", "Done"],
			form: [data, undefined],
		});
		await editConfig(first.ctx, deps(dir));
		expect(first.ui.forms).toHaveLength(2);
		expect(first.ui.forms[1]).toContain("keys.write: j is already used by keys.down");
		expect(first.ui.forms[1]).toContain('value="j"');

		writeFileSync(path, "keys:\n  write: [j]\n");
		const current = rawKeys([defaults, "keys:\n  write: [j]\n"]);
		const unchanged: Record<string, unknown> = {};
		for (const action of Object.keys(current)) unchanged[`key:${action}`] = (current[action] as string[]).join(" ");
		const second = fakeCtx(dir, {
			select: ["For me (all projects)", "Keys", "Done"],
			form: [unchanged],
		});
		await editConfig(second.ctx, deps(dir));
		expect(second.ui.forms).toHaveLength(1);
		const parsed = Bun.YAML.parse(readFileSync(path, "utf8")) as { keys: { write: string[] } };
		expect(parsed.keys.write).toEqual(["j"]);
	});

	test("a project file can change a duty that comes from the user's file", async () => {
		const dir = freshDir();
		mkdirSync(join(dir, ".omp"));
		writeFileSync(join(dir, "swarm.yml"), "duties:\n  mine:\n    agent: task\n    use: x\n");
		const projectPath = join(dir, ".omp", "swarm.yml");
		writeFileSync(projectPath, "# project\n");
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For this project", "Duties", "mine", "Done"],
			form: [{ agent: "task", role: "plan", use: "x" }],
		});
		await editConfig(ctx, deps(dir));
		expect(ui.forms).toHaveLength(1);
		const parsed = Bun.YAML.parse(readFileSync(projectPath, "utf8")) as {
			duties: { mine: Record<string, unknown> };
		};
		expect(parsed.duties.mine).toEqual({ role: "plan" });
	});

	test("adding back a removed duty clears its null marker", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		writeFileSync(path, "duties:\n  scout: null\n");
		const defaults = await defaultsText();
		const scout = mergeLists([{ source: "defaults.yml", text: defaults }]).lists.duties.scout!;
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Duties", "Add a duty", "Done"],
			form: [{ name: "scout", agent: scout.agent, role: "", use: scout.use }],
		});
		await editConfig(ctx, deps(dir));
		expect(ui.forms).toHaveLength(1);
		const saved = readFileSync(path, "utf8");
		expect(saved).not.toContain("scout: null");
		const merged = mergeLists([
			{ source: "defaults.yml", text: defaults },
			{ source: path, text: saved },
		]);
		expect(merged.lists.duties.scout).toEqual(scout);
	});

	test("a broken file names its line when the config menu opens", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const broken = ["duties:", "  worker:", "    agent: task", "    use: x", "keys:", "  zoom: [z]", "  up: [k"].join(
			"\n",
		);
		writeFileSync(path, broken);
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)"],
			editor: [undefined],
		});
		await editConfig(ctx, deps(dir));
		expect(ui.notifies.some(note => note.text.includes("near line 7"))).toBe(true);
		expect(ui.editors[0]?.title).toContain("near line 7");
	});

	test("editing a prompt saves the editor's text", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		writeFileSync(path, "prompts:\n  brief: Mine.\n");
		const { ctx } = fakeCtx(dir, {
			select: ["For me (all projects)", "Prompts", "brief", "Done"],
			editor: ["New brief."],
		});
		await editConfig(ctx, deps(dir));
		const parsed = Bun.YAML.parse(readFileSync(path, "utf8")) as { prompts: { brief: string } };
		expect(parsed.prompts.brief).toBe("New brief.");
	});

	test("a write-only file reports an error and opens no form", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		writeFileSync(path, "maxMembers: 3\n");
		chmodSync(path, 0o200);
		const { ctx, ui } = fakeCtx(dir, { select: ["For me (all projects)"] });
		try {
			await editConfig(ctx, deps(dir));
			expect(ui.selects).toEqual(["Edit swarm config"]);
			expect(ui.forms).toEqual([]);
			expect(ui.editors).toEqual([]);
			expect(ui.notifies.some(note => note.level === "error")).toBe(true);
			expect(filesIn(dir)).toEqual(["swarm.yml"]);
		} finally {
			chmodSync(path, 0o600);
		}
		expect(readFileSync(path, "utf8")).toBe("maxMembers: 3\n");
	});

	const dutySetup = async (dir: string, initial: string) => {
		const path = join(dir, "swarm.yml");
		writeFileSync(path, initial);
		const defaults = await defaultsText();
		const duty = mergeLists([
			{ source: "defaults.yml", text: defaults },
			{ source: path, text: initial },
		]).lists.duties.verifier!;
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Duties", "verifier", "Done"],
			form: [{ agent: duty.agent, role: "plan", use: duty.use, per: duty.per }],
		});
		return { path, ctx, ui };
	};

	test("a read-only file or an unwritable folder reports an error and keeps the old file", async () => {
		const initial = "duties:\n  verifier:\n    role: slow\n";

		const readOnlyDir = freshDir();
		const readOnly = await dutySetup(readOnlyDir, initial);
		chmodSync(readOnly.path, 0o444);
		try {
			await editConfig(readOnly.ctx, deps(readOnlyDir));
			expect(readOnly.ui.notifies.some(note => note.level === "error")).toBe(true);
			expect(filesIn(readOnlyDir)).toEqual(["swarm.yml"]);
		} finally {
			chmodSync(readOnly.path, 0o644);
		}
		expect(readFileSync(readOnly.path, "utf8")).toBe(initial);

		const lockedDir = freshDir();
		const locked = await dutySetup(lockedDir, initial);
		chmodSync(lockedDir, 0o555);
		try {
			await editConfig(locked.ctx, deps(lockedDir));
			expect(locked.ui.notifies.some(note => note.level === "error")).toBe(true);
			expect(filesIn(lockedDir)).toEqual(["swarm.yml"]);
		} finally {
			chmodSync(lockedDir, 0o755);
		}
		expect(readFileSync(locked.path, "utf8")).toBe(initial);
	});

	test("a failed write or rename keeps the old file and leaves no temporary file", async () => {
		const initial = "duties:\n  verifier:\n    role: slow\n";

		for (const [method, message] of [
			["writeFile", "disk full"],
			["rename", "rename failed"],
		] as const) {
			const dir = freshDir();
			const setup = await dutySetup(dir, initial);
			const spy = spyOn(fsp, method).mockImplementationOnce(async () => {
				throw new Error(message);
			});
			try {
				await editConfig(setup.ctx, deps(dir));
				expect(setup.ui.notifies.some(note => note.level === "error")).toBe(true);
				expect(filesIn(dir)).toEqual(["swarm.yml"]);
			} finally {
				spy.mockRestore();
			}
			expect(readFileSync(setup.path, "utf8")).toBe(initial);
		}
	});

	test("the whole-file editor keeps the old file when rename fails", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const initial = "prompts:\n  brief: Mine.\n";
		writeFileSync(path, initial);
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Whole file"],
			editor: ["maxMembers: 4\n"],
		});
		const spy = spyOn(fsp, "rename").mockImplementationOnce(async () => {
			throw new Error("rename failed");
		});
		try {
			await editConfig(ctx, deps(dir));
			expect(ui.notifies.some(note => note.level === "error")).toBe(true);
			expect(filesIn(dir)).toEqual(["swarm.yml"]);
		} finally {
			spy.mockRestore();
		}
		expect(readFileSync(path, "utf8")).toBe(initial);
	});

	test("a file changed while the menu is open is not overwritten and the entered text is shown", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		writeFileSync(path, "prompts:\n  brief: Mine.\n");
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Prompts", "brief", "Done"],
			editor: ["New brief.", undefined],
		});
		await editConfig(
			ctx,
			deps(dir, (_path, source, target) => {
				writeFileSync(path, "prompts:\n  brief: Other.\n");
				return keepComments(source, target);
			}),
		);
		expect(readFileSync(path, "utf8")).toBe("prompts:\n  brief: Other.\n");
		expect(ui.notifies.some(note => note.level === "error" && note.text.includes("the file changed"))).toBe(true);
		expect(ui.editors).toHaveLength(2);
		expect(ui.editors[1]?.text).toContain("New brief.");
		expect(filesIn(dir)).toEqual(["swarm.yml"]);
	});

	test("a file missing at the start and created before saving is not overwritten", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Prompts", "brief", "Done"],
			editor: ["New brief.", undefined],
		});
		await editConfig(
			ctx,
			deps(dir, (_path, _source, target) => {
				writeFileSync(path, "prompts:\n  brief: Other.\n");
				return Bun.YAML.stringify(target);
			}),
		);
		expect(readFileSync(path, "utf8")).toBe("prompts:\n  brief: Other.\n");
		expect(ui.notifies.some(note => note.level === "error" && note.text.includes("the file changed"))).toBe(true);
		expect(ui.editors[1]?.text).toContain("New brief.");
		expect(filesIn(dir)).toEqual(["swarm.yml"]);
	});

	test("the whole-file editor keeps the entered text when the file changes underneath", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		writeFileSync(path, "prompts:\n  brief: Mine.\n");
		const { ctx, ui } = fakeCtx(dir, {
			select: ["For me (all projects)", "Whole file"],
			editor: ["prompts:\n  brief: Changed.\n", undefined],
		});
		const realChmod = fsp.chmod;
		const spy = spyOn(fsp, "chmod").mockImplementation(async (file, mode) => {
			writeFileSync(path, "prompts:\n  brief: Other.\n");
			return realChmod(file, mode);
		});
		try {
			await editConfig(ctx, deps(dir));
		} finally {
			spy.mockRestore();
		}
		expect(readFileSync(path, "utf8")).toBe("prompts:\n  brief: Other.\n");
		expect(ui.editors).toHaveLength(2);
		expect(ui.editors[1]?.title).toContain("the file changed while you were editing it");
		expect(ui.editors[1]?.text).toBe("prompts:\n  brief: Changed.\n");
		expect(filesIn(dir)).toEqual(["swarm.yml"]);
	});

	test("a symlink is followed and stays a link, and the old mode is kept", async () => {
		const dir = freshDir();
		const targetDir = join(dir, "target");
		mkdirSync(targetDir);
		const target = join(targetDir, "swarm.yml");
		writeFileSync(target, "prompts:\n  brief: Mine.\n");
		chmodSync(target, 0o640);
		const link = join(dir, "swarm.yml");
		symlinkSync("target/swarm.yml", link);
		const { ctx } = fakeCtx(dir, {
			select: ["For me (all projects)", "Prompts", "brief", "Done"],
			editor: ["New brief."],
		});
		await editConfig(ctx, deps(dir));
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect((Bun.YAML.parse(readFileSync(target, "utf8")) as { prompts: { brief: string } }).prompts.brief).toBe(
			"New brief.",
		);
		expect(statSync(target).mode & 0o777).toBe(0o640);
		expect(filesIn(dir).sort()).toEqual(["swarm.yml", "target"]);
		expect(filesIn(targetDir)).toEqual(["swarm.yml"]);
	});
});
