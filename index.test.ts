import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	defaultsText,
	dutyTable,
	type HostFacts,
	loadConfig,
	mergeLists,
	planPrompt,
	resolveValues,
	roster,
	rulesText,
	swarmPrompt,
} from "./config";
import { lastModel, type Omp, register } from "./index";
import * as swarmModule from "./index";
import {
	append,
	type Board,
	BoardFile,
	boardPath,
	type Entry,
	fold,
	LEAD,
	load,
	type Member,
	mentions,
	MONITOR,
	type Post,
} from "./store";

const root = mkdtempSync(join(tmpdir(), "omp-swarm-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let cases = 0;
const freshDir = (): string => {
	const dir = join(root, String(++cases));
	mkdirSync(dir);
	return dir;
};

const member = (name: string, more: Partial<Member> = {}): Member => ({
	name,
	duty: "worker",
	agent: "task",
	owns: `${name}'s files`,
	avoid: "the rest",
	done: "tests pass",
	...more,
});
const lines = (...entries: Entry[]): string => entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
const open = (title = "T"): Entry => ({ t: "open", ts: 1, title, task: "do it" });
const joins = (...members: Member[]): Entry[] => members.map(known => ({ t: "member", ts: 1, ...known }));
const post = (from: string, text: string, uid = `${from}:${text}`): Entry => ({ t: "post", ts: 1, uid, from, text });

// ─── store.ts ───────────────────────────────────────────────────────────────

describe("board file", () => {
	test("posts appended by four processes at once are all numbered, each once", async () => {
		const path = join(freshDir(), "swarm", "board.jsonl");
		append(path, open());
		const script = `
			const { append } = await import(${JSON.stringify(join(import.meta.dir, "store.ts"))});
			for (let i = 0; i < 50; i++) append(${JSON.stringify(path)}, { t: "post", ts: i, uid: process.argv.at(-1) + i, from: "A", text: "x".repeat(3000) });
		`;
		const writers = ["a", "b", "c", "d"].map(id => Bun.spawn([process.execPath, "-e", script, id], { stderr: "inherit" }));
		expect(await Promise.all(writers.map(writer => writer.exited))).toEqual([0, 0, 0, 0]);
		const posts = load(path)?.posts ?? [];
		expect(posts.map(({ n }) => n)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
		expect(new Set(posts.map(({ uid }) => uid)).size).toBe(200);
	});

	test("a line cut short loses only itself", () => {
		const path = join(freshDir(), "board.jsonl");
		append(path, open());
		append(path, post("A", "one"));
		appendFileSync(path, '{"t":"post","ts":1,"uid":"cut","fr');
		append(path, post("A", "two"));
		expect(load(path)?.posts.map(({ n, text }) => [n, text])).toEqual([
			[1, "one"],
			[2, "two"],
		]);
	});

	test("a second open starts over", () => {
		const board = fold(lines(open("first"), post("A", "old"), open("second"), post("A", "new")));
		expect(board?.title).toBe("second");
		expect(board?.closed).toBeUndefined();
		expect(board?.posts.map(({ n, text }) => [n, text])).toEqual([[1, "new"]]);
	});

	test("following the file gives the same board as reading it whole, and waits for whole lines", () => {
		const path = join(freshDir(), "board.jsonl");
		const file = new BoardFile(path);
		expect(file.refresh()).toBeUndefined();
		append(path, open());
		append(path, post("A", "tiếng Việt"));
		const before = file.refresh();
		expect(before).toEqual(load(path) as Board);
		expect(file.refresh()).toBeUndefined();
		const line = lines(post("A", "ở giữa"));
		const cut = Buffer.from(line);
		appendFileSync(path, cut.subarray(0, cut.length - 6));
		expect(file.refresh()).toBeUndefined();
		appendFileSync(path, cut.subarray(cut.length - 6));
		const after = file.refresh();
		expect(after?.posts.map(({ text }) => text)).toEqual(["tiếng Việt", "ở giữa"]);
		expect(after?.posts[0]).toBe(before?.posts[0] as Post);
	});
});

test("mentions", () => {
	const members = [
		member("Fix1", { group: "Fix" }),
		member("Fix2", { group: "Fix" }),
		member("Parser"),
		{ ...member("Old", { group: "Fix" }), retired: "done" },
	];
	const to = (text: string) => mentions(text, members).to;
	expect(to("@fix look")).toEqual(["Fix1", "Fix2"]);
	expect(to("@all stop")).toEqual([LEAD, "Fix1", "Fix2", "Parser"]);
	expect(to("(@PARSER) and @lead, **@Fix1**.")).toEqual(["Parser", LEAD, "Fix1"]);
	expect(to("`@Parser` and ```\n@Fix1\n``` and a@parser.com and @parser/core")).toEqual([]);
	expect(mentions("@media @Old", members)).toEqual({ to: [], unknown: ["media"], retired: ["Old"] });
});

// ─── config.ts ──────────────────────────────────────────────────────────────

const AGENTS = ["task", "sonic", "scout", "reviewer", "security-reviewer"].map(name => ({ name, description: name }));
const host = (more: Partial<HostFacts> = {}): HostFacts => ({ agents: AGENTS, roles: [], maxConcurrency: 32, ...more });
const configured = async (user?: string, project?: string, stored: Record<string, unknown> = {}) => {
	const dir = freshDir();
	mkdirSync(join(dir, ".omp"));
	if (user !== undefined) writeFileSync(join(dir, "swarm.yml"), user);
	if (project !== undefined) writeFileSync(join(dir, ".omp", "swarm.yml"), project);
	return loadConfig(dir, dir, stored);
};

describe("configuration", () => {
	test("the project wins over the user, the user over the defaults, key by key", async () => {
		const { lists, warnings } = await configured(
			"duties:\n  verifier: { role: '@user' }\n  scout: { use: Mine. }",
			"duties:\n  verifier: { role: project }\n  translator: { agent: sonic, use: Translates. }\n  critic: null",
		);
		const { lists: defaults } = await configured();
		expect(warnings).toEqual([]);
		expect(lists.duties.verifier).toEqual({ ...defaults.duties.verifier, role: "project" });
		expect(lists.duties.scout).toEqual({ ...defaults.duties.scout, use: "Mine." });
		const table = dutyTable({ values: resolveValues({}, {}).values, lists, warnings }, AGENTS);
		expect(table).toContain("| translator | Translates. |");
		expect(table).not.toContain("| critic |");
		// This omp has no agent called designer.
		expect(table).not.toContain("| designer |");
	});

	test("a wrong value loses only its own key, a broken file only itself", async () => {
		const { lists, warnings } = await configured(
			"duties:\n  verifier: { agent: 5, role: mine }\nchecks: { goal: [1] }\nnonsense: 1",
			"duties: [unclosed",
		);
		const { lists: defaults } = await configured();
		expect(lists.duties.verifier).toEqual({ ...defaults.duties.verifier, role: "mine" });
		expect(lists.checks).toEqual(defaults.checks);
		expect(warnings).toHaveLength(4);
		expect(warnings[0]).toMatch(/^swarm\.yml \(.+swarm\.yml\), line 2: duties\.verifier\.agent must be a string$/);
	});

	test("a setting that is missing or out of range falls back to the default in package.json", async () => {
		const { values, warnings } = await configured(undefined, undefined, { settledAt: 7, maxMembers: 3, workspace: "x" });
		const { settings } = JSON.parse(readFileSync(join(import.meta.dir, "package.json"), "utf8")).omp;
		expect(values.settledAt).toBe(settings.settledAt.default);
		expect(values.workspace).toBe(settings.workspace.default);
		expect(values.boardKey).toBe(settings.boardKey.default);
		expect(values.maxMembers).toBe(3);
		expect(warnings).toHaveLength(2);
	});

	test("one key does one thing, and escape always goes back", async () => {
		const text = "keys:\n  zoom: [j, G, w]\n  back: null\n  up: [escape]";
		const { lists, warnings } = mergeLists([
			{ source: "defaults", text: await defaultsText() },
			{ source: "user", text },
		]);
		expect(lists.keys.zoom).toEqual(["j", "shift+g", "w"]);
		expect(lists.keys.last).toEqual([]);
		expect(lists.keys.down).toEqual(["down"]);
		expect(lists.keys.back).toEqual(["escape"]);
		expect(lists.keys.up).toEqual([]);
		expect(warnings).toHaveLength(1);
	});

	test("the default prompts have no blanks left, and the task is not a template", async () => {
		const config = await configured();
		const task = "Explain {{rules}} and {{duties}}";
		for (const prompt of [swarmPrompt(task, config, host()), planPrompt(task, config, host())]) {
			expect(prompt).toContain(task);
			expect(prompt.replace(task, "")).not.toContain("{{");
		}
		expect(config.warnings).toEqual([]);
	});

	test("switches leave out what they switch off", async () => {
		const rules = async (stored: Record<string, unknown>, maxConcurrency: number) =>
			rulesText(await configured(undefined, undefined, stored), host({ maxConcurrency }));
		const rated = "`review`";
		expect(await rules({}, 32)).toContain(rated);
		expect(await rules({ retro: false }, 32)).not.toContain(rated);
		expect(await rules({ maxMembers: 0 }, 0)).not.toMatch(/at most \d+ members/);
		expect(await rules({ maxMembers: 0 }, 5)).toContain("at most 5 members");
		expect(await rules({ maxMembers: 8 }, 5)).toContain("at most 5 members");
	});

	test("roles on one model share a line; a duty's role without a model is named", async () => {
		const { lists } = await configured();
		const text = roster(lists, [
			{ id: "plan", model: "a/big", builtIn: true },
			{ id: "slow", model: "a/big", builtIn: true },
			{ id: "smol", model: "a/small", builtIn: true },
			{ id: "mine", model: "a/small", builtIn: false },
			{ id: "vision", builtIn: true },
		]);
		expect(text).toContain("@plan, @slow = a/big");
		expect(text).toContain("@mine = a/small");
		expect(text).not.toContain("@smol");
		expect(text).toMatch(/@vision.* = not configured/);
	});
});

// ─── index.ts ───────────────────────────────────────────────────────────────

type Handler = (event: never, ctx: ExtensionContext) => unknown;
interface Tool {
	name: string;
	execute(id: string, params: unknown, signal: undefined, onUpdate: undefined, ctx: ExtensionContext): Promise<{
		content: { text: string }[];
	}>;
}
interface FakeRef {
	id: string;
	status: string;
	session?: unknown;
}

interface Swarm {
	omp: Omp;
	/** What the registry knows. */
	agents: Map<string, FakeRef>;
	/** Messages delivered so far. */
	woken: { to: string; body: string }[];
	/** Session files looked at while waking a member. */
	scanned: string[];
	path: string;
	dir: string;
	sent: string[];
	messages: { message: Record<string, unknown>; options: unknown }[];
	commands: Map<
		string,
		{
			handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
			getArgumentCompletions?: (prefix: string) => { value: string; label: string; description: string }[];
		}
	>;
	shortcuts: Map<string, { handler: (ctx: ExtensionContext) => Promise<void> }>;
	jobs: { id: string; agentId?: string; status: string }[];
	cancelled: string[];
	statuses: { key: string; text: string | undefined }[];
	ui: {
		notify(text: string, level?: string): void;
		setWidget(...args: unknown[]): void;
		setStatus(key: string, text: string | undefined): void;
		select(title: unknown, options: unknown): Promise<string | undefined>;
		confirm(title: unknown, body: unknown): Promise<boolean>;
		editor(title: unknown, text: string): Promise<string | undefined>;
		input(title: string, placeholder?: string): Promise<string | undefined>;
		getEditorText(): string;
		custom<T>(
			factory: (ui: unknown, theme: unknown, keybindings: unknown, done: (result: T) => void) => unknown,
			options?: unknown,
		): Promise<T>;
		notifications: { text: string; level?: string }[];
		statuses: { key: string; text: string | undefined }[];
	};
	setOpenScreen(fn: (ctx: ExtensionContext, options: unknown) => Promise<void>): void;
	setSendUserMessage(fn: (text: string) => Promise<void>): void;
	view: {
		confirmView(options: { title: string; body: string; done(answer: boolean): void }): unknown;
		helpView(text: string, done: () => void): unknown;
	};
	ctx(id?: string, more?: Record<string, unknown>): ExtensionContext;
	board(): Board | undefined;
	call(tool: string, params: unknown, as?: string): Promise<string>;
	command(name: string, args: string, ctx?: ExtensionContext): Promise<void>;
	/** Runs the main session's handler of an event. */
	emit(name: string, event: unknown, ctx?: ExtensionContext): unknown;
}

/** The plugin with a made-up omp around it. */
function plugin(settings: Record<string, unknown> = {}): Swarm {
	const dir = freshDir();
	const sessionFile = join(dir, "main.jsonl");
	const path = boardPath(sessionFile, "s1");
	const agents = new Map<string, FakeRef>();
	agents.set(LEAD, {
		id: LEAD,
		status: "running",
		session: { sessionFile, sessionManager: { getSessionId: () => "s1" } },
	});
	const tools = new Map<string, Tool>();
	const handlers = new Map<string, Handler>();
	const commands: Swarm["commands"] = new Map();
	const shortcuts: Swarm["shortcuts"] = new Map();
	const woken: Swarm["woken"] = [];
	const scanned: string[] = [];
	const sent: string[] = [];
	const messages: Swarm["messages"] = [];
	const jobs: Swarm["jobs"] = [];
	const cancelled: string[] = [];
	const notifications: { text: string; level?: string }[] = [];
	const statuses: { key: string; text: string | undefined }[] = [];
	const ui: Swarm["ui"] = {
		notify: (text, level) => void notifications.push({ text, level }),
		setWidget: () => {},
		setStatus: (key, text) => void statuses.push({ key, text }),
		select: async () => undefined,
		confirm: async () => true,
		editor: async (_title, text) => text,
		input: async () => undefined,
		getEditorText: () => "",
		custom: async () => {
			throw new Error("custom UI not stubbed");
		},
		notifications,
		statuses,
	};
	let openScreen = async (_ctx: ExtensionContext, _options: unknown) => {};
	let sendUserMessage = async (text: string) => {
		sent.push(text);
	};
	const roles: Record<string, string> = { plan: "a/big:high", slow: "a/big:max, a/other" };
	const omp: Omp = {
		stored: async () => settings,
		agents: async () => AGENTS,
		roles: async () => [],
		isChatRole: async role => role !== "judge",
		maxConcurrency: async () => 32,
		fallbacks: async role => (role === "plan" ? ["b/spare"] : []),
		projectTrusted: async () => true,
		wake: async (id, sessionFiles) => {
			if (id !== LEAD && !agents.has(id) && swarmModule.findInSessions) {
				await swarmModule.findInSessions(sessionFiles ?? [], () => agents.has(id), async file => {
					scanned.push(file);
					const found = join(file.replace(/\.jsonl$/, ""), `${id}.jsonl`);
					if (existsSync(found)) {
						agents.set(id, {
							id,
							status: "idle",
							session: { sessionFile: found, sessionManager: { getSessionId: () => "s1" } },
						});
					}
				});
			}
			if (id !== LEAD && !agents.has(id)) return undefined;
			const deliverIrcMessage = async ({ body }: { body: string }) => {
				woken.push({ to: id, body });
				return "woken";
			};
			return { deliverIrcMessage } as never;
		},
		judge: async () => ({}),
		rewrite: async (_path, source) => source,
	};
	const pi = {
		pi: {
			AgentRegistry: {
				global: () => ({
					get: (id: string) => agents.get(id),
					list: () => [...agents.values()],
					onChange: () => () => {},
				}),
			},
			settings: { getModelRoles: () => roles },
			getAgentDir: () => dir,
		},
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerTool: (tool: Tool) => tools.set(tool.name, tool),
		registerCommand: (name: string, def: Swarm["commands"] extends Map<string, infer T> ? T : never) =>
			commands.set(name, def),
		registerShortcut: (key: string, def: Swarm["shortcuts"] extends Map<string, infer T> ? T : never) =>
			shortcuts.set(key, def),
		getShortcutConflict: () => undefined,
		sendUserMessage: (text: string) => sendUserMessage(text),
		sendMessage: (message: Record<string, unknown>, options?: unknown) => void messages.push({ message, options }),
		logger: { warn: () => {} },
	} as unknown as ExtensionAPI;
	const view = {
		REFRESH_MS: 500,
		createFeed: () => ({ refresh() {}, board: () => load(path) }),
		openScreen: (c: ExtensionContext, o: unknown) => openScreen(c, o),
		confirmView: (options: { title: string; body: string; done(answer: boolean): void }) => {
			options.done(false);
			return {};
		},
		helpView: () => ({}),
	};
	register(pi, omp, view as never, { boardKey: "", dismissKey: "" });

	const ctx = (id = LEAD, more: Record<string, unknown> = {}) =>
		({
			agent: { kind: id === LEAD ? "main" : "sub", id },
			cwd: dir,
			mode: "print",
			sessionManager: { getSessionId: () => "s1", getSessionFile: () => sessionFile, getEntries: () => [] },
			isIdle: () => true,
			ui,
			setInterval: () => 1,
			clearTimer: () => {},
			getAsyncJobSnapshot: () => ({ running: jobs, recent: [], delivery: {} }),
			cancelAsyncJob: (jobId: string) => {
				cancelled.push(jobId);
				return true;
			},
			...more,
		}) as unknown as ExtensionContext;
	return {
		omp,
		agents,
		woken,
		scanned,
		path,
		dir,
		sent,
		messages,
		commands,
		shortcuts,
		jobs,
		cancelled,
		ui,
		statuses,
		setOpenScreen: fn => {
			openScreen = fn;
		},
		setSendUserMessage: fn => {
			sendUserMessage = fn;
		},
		view,
		ctx,
		board: () => load(path),
		call: async (tool, params, as = LEAD) => {
			const result = await tools.get(tool)?.execute("1", params, undefined, undefined, ctx(as));
			return result?.content[0].text ?? "";
		},
		command: async (name, args, c = ctx()) => {
			const def = commands.get(name);
			if (!def) throw new Error(`no command ${name}`);
			await def.handler(args, c as ExtensionCommandContext);
		},
		emit: (name, event, c = ctx()) => handlers.get(name)?.(event as never, c),
	};
}

const asked = (name: string, more: Record<string, unknown> = {}) => ({
	name,
	duty: "worker",
	owns: "files",
	avoid: "rest",
	done: "test",
	...more,
});
const opening = (...members: unknown[]) => ({ title: "T", task: "do it", members });

const sessionCtx = (swarm: Swarm, file: string, id: string, entries: unknown[] = []) =>
	swarm.ctx(LEAD, {
		mode: "tui",
		sessionManager: { getSessionId: () => id, getSessionFile: () => file, getEntries: () => entries },
	});
const switchTo = async (
	swarm: Swarm,
	file: string,
	id: string,
	reason: "new" | "resume",
	previous?: string,
	entries: unknown[] = [],
) => {
	swarm.agents.set(LEAD, {
		id: LEAD,
		status: "running",
		session: { sessionFile: file, sessionManager: { getSessionId: () => id } },
	});
	const c = sessionCtx(swarm, file, id, entries);
	await swarm.emit("session_switch", { type: "session_switch", reason, previousSessionFile: previous }, c);
	return c;
};
const approve = async (swarm: Swarm, from: string, to: string, id: string) => {
	const approval = [{ type: "mode_change", mode: "none", data: { approvedPlanFilePath: "local://plan.md" } }];
	const c = await switchTo(swarm, to, id, "new", from, approval);
	return swarm.emit(
		"before_agent_start",
		{ type: "before_agent_start", reason: "prompt", prompt: "plan", systemPrompt: [] },
		c,
	);
};
const touchSession = (file: string) => {
	mkdirSync(dirname(file), { recursive: true });
	if (!existsSync(file)) writeFileSync(file, "");
};
const transcript = (sessionFile: string, name: string) => {
	const folder = sessionFile.replace(/\.jsonl$/, "");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, `${name}.jsonl`), "");
};
const coldResume = (swarm: Swarm, file: string, id: string) => {
	swarm.agents.clear();
	swarm.agents.set(LEAD, {
		id: LEAD,
		status: "running",
		session: { sessionFile: file, sessionManager: { getSessionId: () => id } },
	});
	swarm.scanned.length = 0;
};

describe("swarm_open", () => {
	test("writes the board, one brief per member, and the rules once", async () => {
		const swarm = plugin();
		const members = [asked("Parser", { checkedBy: "Checker" }), asked("Checker", { duty: "verifier", role: "@plan" })];
		const first = await swarm.call("swarm_open", opening(...members));
		expect(swarm.board()?.members.map(({ name, role, checkedBy }) => [name, role, checkedBy])).toEqual([
			["Parser", undefined, "Checker"],
			["Checker", "plan", undefined],
		]);
		expect(swarm.board()?.posts.map(({ from, to }) => [from, to])).toEqual([
			[LEAD, ["Parser", "Checker"]],
			[LEAD, ["Checker"]],
		]);
		expect(first).toContain("Rules for running this swarm");
		const second = await swarm.call("swarm_open", opening(asked("Docs")));
		expect(second).not.toContain("Rules for running this swarm");
		expect(swarm.board()?.members).toHaveLength(3);
	});

	test.each([
		["a name twice", [asked("Parser"), asked("PARSER")], "twice"],
		["a name of omp's own", [asked("Main")], "cannot be a name"],
		["a role that is not for chat", [asked("Parser", { role: "judge" })], "@judge is not a chat role"],
		["a duty nobody defined", [asked("Parser", { duty: "boss" })], 'no duty "boss"'],
		["a role on a model the user tagged", [asked("Parser", { agent: "m1", role: "plan" })], "leave out role"],
		["a checker outside the swarm", [asked("Parser", { checkedBy: "Nobody" })], "checkedBy"],
		["a group named like a member", [asked("Parser", { group: "Docs" }), asked("Docs")], "Docs is a member"],
	])("refuses %s and writes nothing", async (_what, members, error) => {
		const swarm = plugin();
		expect(swarm.call("swarm_open", opening(...members))).rejects.toThrow(error);
		expect(existsSync(swarm.path)).toBe(false);
	});

	test("refuses a group named like a retired member", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.call("swarm_close", { retire: [{ name: "Parser", reason: "done" }] });
		expect(swarm.call("swarm_open", opening(asked("Fix1", { group: "Parser" })))).rejects.toThrow(
			"Parser is a member",
		);
	});

	test("refuses names used before in the session, and more members than allowed", async () => {
		const swarm = plugin({ maxMembers: 2 });
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.call("swarm_close", { retire: [{ name: "Parser", reason: "done" }] });
		swarm.agents.set("Task1", { id: "Task1", status: "idle" });
		expect(swarm.call("swarm_open", opening(asked("Parser")))).rejects.toThrow("Parser is already used");
		expect(swarm.call("swarm_open", opening(asked("Task1")))).rejects.toThrow("Task1 is already used");
		expect(swarm.call("swarm_open", opening(asked("A"), asked("B"), asked("C")))).rejects.toThrow("the limit is 2");
	});

	test("an agent the user picked does not get the duty's role", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Shape", { duty: "architect", agent: "m1" })));
		expect(swarm.board()?.members[0]).toMatchObject({ agent: "m1" });
		expect(swarm.board()?.members[0].role).toBeUndefined();
	});

	test("only the coordinator opens a swarm", () => {
		expect(plugin().call("swarm_open", opening(asked("A")), "Task1")).rejects.toThrow("Only the coordinator");
	});
});

describe("fast paths", () => {
	/** Wakes only when all `count` calls started in the same tick; a sequential caller gets an error instead. */
	const gateWake = (swarm: Swarm, count: number): void => {
		let calls = 0;
		swarm.omp.wake = async () => {
			calls++;
			await Promise.resolve();
			if (calls < count) throw new Error("wake calls did not overlap");
			return { deliverIrcMessage: async () => "woken" } as never;
		};
	};
	const eight = Array.from({ length: 8 }, (_, i) => `M${i}`);

	test("tool_call with bash or an eval without agent() does not read the board", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		// A directory where the board was: reading it would throw.
		rmSync(swarm.path);
		mkdirSync(swarm.path);
		expect(await swarm.emit("tool_call", { toolName: "bash", input: { command: "ls" } })).toBeUndefined();
		expect(await swarm.emit("tool_call", { toolName: "eval", input: { code: "print(1)", language: "py" } })).toBeUndefined();
		expect(await swarm.emit("tool_call", { toolName: "read", input: { path: "x" } })).toBeUndefined();
	});

	test("swarm_open asks omp once for each role, however many members share it", async () => {
		const swarm = plugin();
		let calls = 0;
		swarm.omp.isChatRole = async role => {
			calls++;
			return role !== "judge";
		};
		await swarm.call(
			"swarm_open",
			opening(...eight.map(name => asked(name, { role: "plan" }))),
		);
		expect(calls).toBe(1);
	});

	test("swarm_open wakes all reassigned members at once", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(...eight.map(name => asked(name))));
		gateWake(swarm, 8);
		const again = await swarm.call("swarm_open", opening(...eight.map(name => asked(name))));
		for (const name of eight) expect(again).toContain(`Woken with new work: ${name}. Do not spawn them again.`);
	});

	test("swarm_open with eight members opens the board for appending once", async () => {
		const swarm = plugin();
		mkdirSync(dirname(swarm.path), { recursive: true });
		const spy = spyOn(fs, "openSync");
		try {
			await swarm.call("swarm_open", opening(...eight.map(name => asked(name))));
			const opens = spy.mock.calls.filter(call => String(call[0]) === swarm.path && call[1] === "a+").length;
			expect(opens).toBe(1);
		} finally {
			spy.mockRestore();
		}
	});

	test("swarm_close retires and finishes the job in one append", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A"), asked("B")));
		const spy = spyOn(fs, "openSync");
		try {
			await swarm.call("swarm_close", {
				retire: [{ name: "A", reason: "done" }],
				finish: true,
				review: "ok",
			});
			const opens = spy.mock.calls.filter(call => String(call[0]) === swarm.path && call[1] === "a+").length;
			expect(opens).toBe(1);
		} finally {
			spy.mockRestore();
		}
	});

	test("swarm_close wakes all members that can start at once", async () => {
		const swarm = plugin({ maxMembers: 9 });
		await swarm.call(
			"swarm_open",
			opening(asked("Base"), ...eight.map(name => asked(name, { after: ["Base"] }))),
		);
		for (const name of eight) swarm.agents.set(name, { id: name, status: "idle" });
		gateWake(swarm, 8);
		const closed = await swarm.call("swarm_close", { retire: [{ name: "Base", reason: "done" }] });
		for (const name of eight) expect(closed).toContain(`Woken: ${name}.`);
	});

	test("a failed wake does not stop the others in the same call", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A"), asked("B")));
		swarm.omp.wake = async id => {
			if (id === "A") throw new Error("boom");
			return { deliverIrcMessage: async () => "woken" } as never;
		};
		const again = await swarm.call("swarm_open", opening(asked("A"), asked("B")));
		expect(again).toContain("Could not wake (use write agent://A; boom): A.");
		expect(again).toContain("Woken with new work: B. Do not spawn them again.");
	});

	test("two opens at once on an empty room keep both members and briefs", async () => {
		const swarm = plugin();
		await Promise.all([
			swarm.call("swarm_open", opening(asked("Alpha"))),
			swarm.call("swarm_open", opening(asked("Beta"))),
		]);
		const board = swarm.board();
		expect(board?.members.map(({ name }) => name).sort()).toEqual(["Alpha", "Beta"]);
		expect(board?.posts).toHaveLength(2);
		expect(board?.jobs).toHaveLength(1);
	});

	test("a room turned off while an open waits for the configuration is opened again", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Alpha")));
		const gate = Promise.withResolvers<void>();
		const stored = swarm.omp.stored;
		swarm.omp.stored = async cwd => {
			await gate.promise;
			return stored(cwd);
		};
		const pending = swarm.call("swarm_open", opening(asked("Beta")));
		append(swarm.path, { t: "room", ts: Date.now(), on: false });
		gate.resolve();
		await pending;
		const board = swarm.board();
		expect(board?.closed).toBeUndefined();
		expect(board?.members.map(({ name }) => name)).toContain("Beta");
	});

	test("a joined member named constructor keeps its read place", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		const sub = swarm.ctx("constructor", {
			agent: { kind: "sub", id: "constructor", name: "task", depth: 1, parentId: LEAD },
		});
		await swarm.emit(
			"before_agent_start",
			{ type: "before_agent_start", reason: "prompt", prompt: "x", systemPrompt: [] },
			sub,
		);
		await swarm.call("swarm_post", { text: "@constructor hello" }, "Parser");
		expect(await swarm.call("swarm_read", {}, "constructor")).toContain("hello");
		expect(await swarm.call("swarm_read", {}, "constructor")).toContain("No unread posts.");
	});

	test("a quiet reminder is not written to the room the session switched to", async () => {
		const swarm = plugin({ quietMinutes: 1 });
		const old = Date.now() - 3_600_000;
		append(swarm.path, { t: "open", ts: old, title: "T", task: "do it" });
		append(swarm.path, { t: "member", ts: old, ...member("Parser") });
		let monitor: (() => Promise<void>) | undefined;
		const ctx = swarm.ctx(LEAD, {
			setInterval: (fn: () => Promise<void>, ms: number) => {
				if (ms === 30_000) monitor = fn;
				return 1;
			},
		});
		await swarm.emit("session_start", {}, ctx);
		const newFile = join(swarm.dir, "new.jsonl");
		const newBoard = boardPath(newFile, "s1");
		append(newBoard, { t: "open", ts: old, title: "T2", task: "do it" });
		append(newBoard, { t: "member", ts: old, ...member("Other") });
		const gate = Promise.withResolvers<void>();
		const stored = swarm.omp.stored;
		swarm.omp.stored = async cwd => {
			await gate.promise;
			return stored(cwd);
		};
		const running = monitor?.();
		// Switch the main session while monitor waits for the configuration.
		swarm.agents.set(LEAD, {
			id: LEAD,
			status: "running",
			session: { sessionFile: newFile, sessionManager: { getSessionId: () => "s2" } },
		});
		gate.resolve();
		await running;
		expect((load(swarm.path)?.posts ?? []).filter(post => post.from === MONITOR)).toEqual([]);
		expect((load(newBoard)?.posts ?? []).filter(post => post.from === MONITOR)).toEqual([]);
	});
});

describe("member rules and lessons", () => {
	const briefStart = "You are a member of a swarm";

	async function closedWithLesson(swarm: Swarm, lesson = "Run the tests before posting."): Promise<void> {
		await swarm.call("swarm_open", opening(asked("A")));
		await swarm.call("swarm_close", { finish: true, review: "It went well.", lesson });
	}

	test("a batch of members gets the rules in context and wake all", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A"), asked("B")));
		const tasks = [
			{ name: "A", task: "do a" },
			{ name: "B", task: "do b" },
		];
		const once = (await swarm.emit("tool_call", {
			toolName: "task",
			input: { tasks, context: "lead context" },
		})) as { input: Record<string, unknown> };
		expect(once.input.wake).toBe("all");
		expect(String(once.input.context)).toContain(briefStart);
		expect(String(once.input.context)).toContain("lead context");
		expect(String(once.input.context).indexOf(briefStart)).toBe(0);
		// Already there: nothing is added twice, and a given wake stays as it is.
		expect(
			await swarm.emit("tool_call", {
				toolName: "task",
				input: { tasks, context: once.input.context, wake: "first" },
			}),
		).toBeUndefined();
	});

	test("a mixed batch puts the rules before each member's task and leaves others alone", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		const outsider = { name: "Stranger", task: "other", model: "m", effort: "hi", isolated: true };
		const result = (await swarm.emit("tool_call", {
			toolName: "task",
			input: { tasks: [{ name: "A", task: "mine" }, outsider] },
		})) as { input: { tasks: Record<string, unknown>[] } };
		expect(String(result.input.tasks[0].task)).toContain(briefStart);
		expect(String(result.input.tasks[0].task)).toMatch(/mine$/);
		expect(result.input.tasks[1]).toEqual(outsider);
	});

	test("a single member task gets the rules before its task, once", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		const once = (await swarm.emit("tool_call", {
			toolName: "task",
			input: { name: "A", task: "mine", effort: "hi" },
		})) as { input: Record<string, unknown> };
		expect(String(once.input.task)).toContain(briefStart);
		expect(String(once.input.task)).toMatch(/mine$/);
		expect(once.input).not.toHaveProperty("effort");
		expect(await swarm.emit("tool_call", { toolName: "task", input: once.input })).toBeUndefined();
	});

	test("a finished job keeps its lesson on the board as one line", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		await swarm.call("swarm_close", {
			finish: true,
			review: "It went well.",
			lesson: "Run the tests\n  before posting.",
		});
		expect(swarm.board()?.jobs[0].done).toMatchObject({
			review: "It went well.",
			lesson: "Run the tests before posting.",
		});
	});

	test("after a finished job the lesson is offered once the editor is empty", async () => {
		const swarm = plugin();
		await closedWithLesson(swarm);
		const asked = Promise.withResolvers<{ title: string; options: string[] }>();
		swarm.ui.select = async (title, options) => {
			asked.resolve({ title: String(title), options: [...(options as string[])] });
			return "Do not keep";
		};
		const c = swarm.ctx(LEAD, { mode: "tui" });
		await swarm.emit("agent_end", { willContinue: true, messages: [] }, c);
		await Promise.resolve();
		expect(await Promise.race([asked.promise.then(() => true), Promise.resolve(false)])).toBe(false);
		await swarm.emit("agent_end", { willContinue: false, messages: [] }, c);
		expect(await asked.promise).toEqual({
			title: "Keep this for later jobs?\nRun the tests before posting.",
			options: ["Do not keep", "For every project", "For this project (.omp/swarm.yml)"],
		});
	});

	test("a draft in the editor postpones the lesson question", async () => {
		const swarm = plugin();
		await closedWithLesson(swarm);
		let calls = 0;
		swarm.ui.select = async () => {
			calls++;
			return "Do not keep";
		};
		swarm.ui.getEditorText = () => "half written";
		const c = swarm.ctx(LEAD, { mode: "tui" });
		await swarm.emit("agent_end", { willContinue: false, messages: [] }, c);
		await Promise.resolve();
		expect(calls).toBe(0);
		swarm.ui.getEditorText = () => "";
		const asked = Promise.withResolvers<void>();
		swarm.ui.select = async () => {
			calls++;
			asked.resolve();
			return "Do not keep";
		};
		await swarm.emit("agent_end", { willContinue: false, messages: [] }, c);
		await asked.promise;
		expect(calls).toBe(1);
	});

	test("outside the terminal the lesson is not offered", async () => {
		const swarm = plugin();
		await closedWithLesson(swarm);
		let calls = 0;
		swarm.ui.select = async () => {
			calls++;
			return "Do not keep";
		};
		await swarm.emit("agent_end", { willContinue: false, messages: [] }, swarm.ctx(LEAD, { mode: "print" }));
		await Promise.resolve();
		expect(calls).toBe(0);
	});

	test("keeping a lesson for this project writes it and the next /swarm sends it", async () => {
		const swarm = plugin();
		swarm.omp.rewrite = async (_path, _source, target) => JSON.stringify(target);
		await closedWithLesson(swarm, "Check the board before posting.");
		const kept = Promise.withResolvers<void>();
		const notify = swarm.ui.notify;
		swarm.ui.notify = (text, level) => {
			notify(text, level);
			if (text.startsWith("Kept in")) kept.resolve();
		};
		swarm.ui.select = async () => "For this project (.omp/swarm.yml)";
		const c = swarm.ctx(LEAD, { mode: "tui" });
		await swarm.emit("agent_end", { willContinue: false, messages: [] }, c);
		await kept.promise;
		const file = join(swarm.dir, ".omp", "swarm.yml");
		expect(readFileSync(file, "utf8")).toContain("Check the board before posting.");
		expect(swarm.ui.notifications.at(-1)).toEqual({
			text: `Kept in ${file}. Delete it there when it no longer helps.`,
			level: "info",
		});
		await swarm.command("swarm", "next job", swarm.ctx(LEAD));
		expect(swarm.sent.at(-1)).toContain("Check the board before posting.");
	});

	test("a lesson kept for every project goes to the user file", async () => {
		const swarm = plugin();
		swarm.omp.rewrite = async (_path, _source, target) => JSON.stringify(target);
		await closedWithLesson(swarm, "Check the board first.");
		const kept = Promise.withResolvers<void>();
		const notify = swarm.ui.notify;
		swarm.ui.notify = (text, level) => {
			notify(text, level);
			if (text.startsWith("Kept in")) kept.resolve();
		};
		swarm.ui.select = async () => "For every project";
		await swarm.emit("agent_end", { willContinue: false, messages: [] }, swarm.ctx(LEAD, { mode: "tui" }));
		await kept.promise;
		const file = join(swarm.dir, "swarm.yml");
		expect(readFileSync(file, "utf8")).toContain("Check the board first.");
		expect(swarm.ui.notifications.at(-1)?.text).toBe(`Kept in ${file}. Delete it there when it no longer helps.`);
	});

	test("Esc keeps nothing and writes no file", async () => {
		const swarm = plugin();
		swarm.omp.rewrite = async (_path, _source, target) => JSON.stringify(target);
		await closedWithLesson(swarm);
		const asked = Promise.withResolvers<void>();
		swarm.ui.select = async () => {
			asked.resolve();
			return undefined;
		};
		await swarm.emit("agent_end", { willContinue: false, messages: [] }, swarm.ctx(LEAD, { mode: "tui" }));
		await asked.promise;
		await Promise.resolve();
		expect(existsSync(join(swarm.dir, ".omp", "swarm.yml"))).toBe(false);
		expect(existsSync(join(swarm.dir, "swarm.yml"))).toBe(false);
		expect(swarm.ui.notifications).toEqual([]);
	});

	test("an untrusted project is not offered as a place to keep the lesson", async () => {
		const swarm = plugin();
		await closedWithLesson(swarm);
		swarm.omp.projectTrusted = async () => false;
		const asked = Promise.withResolvers<string[]>();
		swarm.ui.select = async (_title, options) => {
			asked.resolve([...(options as string[])]);
			return "Do not keep";
		};
		await swarm.emit("agent_end", { willContinue: false, messages: [] }, swarm.ctx(LEAD, { mode: "tui" }));
		expect(await asked.promise).toEqual(["Do not keep", "For every project"]);
	});

	test("a lesson that could not be saved is reported and stays on the board", async () => {
		const swarm = plugin();
		swarm.omp.rewrite = async () => undefined;
		await closedWithLesson(swarm, "Keep me anyway.");
		const warned = Promise.withResolvers<void>();
		const notify = swarm.ui.notify;
		swarm.ui.notify = (text, level) => {
			notify(text, level);
			if (text.startsWith("The lesson was not kept")) warned.resolve();
		};
		swarm.ui.select = async () => "For every project";
		await swarm.emit("agent_end", { willContinue: false, messages: [] }, swarm.ctx(LEAD, { mode: "tui" }));
		await warned.promise;
		expect(swarm.ui.notifications.at(-1)).toEqual({
			text: "The lesson was not kept: omp cannot rewrite the file. It stays on the board.",
			level: "warning",
		});
		expect(swarm.board()?.jobs[0].done?.lesson).toBe("Keep me anyway.");
	});

	test("a checker is told what it checks, without a mention that would wake it", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Writer", { checkedBy: "Checker" }), asked("Checker", { duty: "verifier" })),
		);
		const briefs = swarm.board()?.posts ?? [];
		const checkerBrief = briefs.find(post => post.text.startsWith("@Checker You own:"))!;
		expect(checkerBrief.text).toContain(
			"You check: Writer. Each one mentions you when it is done; until then, end your turn. Run the check yourself and send problems to the author. When all have passed, run everything once and mention @lead.",
		);
		expect(checkerBrief.to).toEqual(["Checker"]);
		expect(briefs.find(post => post.text.startsWith("@Writer You own:"))?.text).not.toContain("You check:");
	});

	test("a checker already in the room is not told again when it is not in the call", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Checker", { duty: "verifier" })));
		const before = swarm.board()?.posts.length ?? 0;
		await swarm.call("swarm_open", opening(asked("Writer", { checkedBy: "Checker" })));
		const brief = swarm.board()?.posts.at(-1);
		expect(brief?.text.startsWith("@Writer You own:")).toBe(true);
		expect(brief?.text).not.toContain("You check:");
		expect(swarm.board()?.posts).toHaveLength(before + 1);
		expect(swarm.woken).toEqual([]);
	});
});

describe("spawning members", () => {
	const spawn = (swarm: Swarm, spawnKey: string) => swarm.emit("before_subagent_spawn", { spawnKey });

	test("a member runs on its role's models, then the role's fallbacks", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Shape", { duty: "architect" }), asked("Checker", { duty: "verifier" }), asked("Eye", { duty: "viewer" })),
		);
		expect(await spawn(swarm, "Shape")).toMatchObject({ model: ["a/big:high", "b/spare"] });
		expect(await spawn(swarm, "Checker")).toMatchObject({ model: ["a/big:max", "a/other"] });
		// @vision has no model here; Stranger is not on the board.
		expect(await spawn(swarm, "Eye")).toBeUndefined();
		expect(await spawn(swarm, "Stranger")).toBeUndefined();
		expect(await spawn(swarm, "Shape-2")).toMatchObject({ block: true });
		await swarm.call("swarm_close", { retire: [{ name: "Shape", reason: "done" }] });
		expect(await spawn(swarm, "Shape")).toBeUndefined();
	});

	test("members lose model, effort and isolated, and get the member rules", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Shape", { duty: "architect" }), asked("Parser")));
		const tasks = ["Shape", "Parser", "Other"].map(name => ({
			name,
			task: "x",
			model: "m",
			effort: "lo",
			isolated: true,
		}));
		const event = { toolName: "task", input: { context: "c", tasks } };
		const result = (await swarm.emit("tool_call", event)) as { input: Record<string, unknown> };
		const got = result.input.tasks as Record<string, unknown>[];
		expect(got[0]).toMatchObject({ name: "Shape" });
		expect(got[0]).not.toHaveProperty("model");
		expect(got[0]).not.toHaveProperty("effort");
		expect(got[0]).not.toHaveProperty("isolated");
		expect(String(got[0].task)).toContain("You are a member of a swarm");
		expect(String(got[0].task)).toMatch(/x$/);
		expect(got[1]).not.toHaveProperty("effort");
		expect(got[2]).toEqual(tasks[2]);
		expect(result.input.context).toBe("c");
		expect(await swarm.emit("tool_call", { toolName: "task", input: { tasks: [tasks[2]] } })).toBeUndefined();
	});

	test("a revived member gets the model it last ran with, not a fallback", () => {
		const change = (model: string, more = {}) => ({ type: "model_change", model, ...more });
		const entries = [
			change("a/big", { role: "default" }),
			{ type: "thinking_level_change", thinkingLevel: "high" },
			change("a/picked", { role: "temporary" }),
			{ type: "thinking_level_change", thinkingLevel: "low" },
			change("b/spare", { resolvedModelIsFallback: true }),
		];
		expect(lastModel(entries)).toEqual({ model: "a/picked", level: "low" });
		expect(lastModel([])).toEqual({ model: undefined, level: undefined });
	});
});

describe("switching sessions", () => {
	const leave = (swarm: Swarm, event: Record<string, unknown>, more: Record<string, unknown> = {}) =>
		swarm.emit(
			"session_before_switch",
			{ type: "session_before_switch", ...event },
			swarm.ctx(LEAD, { hasUI: true, ...more }),
		);

	test("asks before leaving a session whose members are running", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser"), asked("Store")));
		swarm.agents.set("Parser", { id: "Parser", status: "running" });
		swarm.agents.set("Store", { id: "Store", status: "idle" });
		const prompts: unknown[] = [];
		swarm.ui.confirm = async (title, body) => {
			prompts.push([title, body]);
			return false;
		};
		expect(await leave(swarm, { reason: "new" })).toEqual({ cancel: true });
		expect(prompts).toEqual([
			["The swarm is still working", "Leave this session? omp stops Parser. The board stays with this session."],
		]);
		swarm.ui.confirm = async () => true;
		expect(await leave(swarm, { reason: "new" })).toBeUndefined();
	});

	test("asks above the session picker in the terminal", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser"), asked("Checker"), asked("Store")));
		for (const name of ["Parser", "Checker", "Store"]) swarm.agents.set(name, { id: name, status: "running" });
		const options: unknown[] = [];
		const prompts: { title: string; body: string }[] = [];
		swarm.view.confirmView = ({ title, body, done }) => {
			prompts.push({ title, body });
			done(false);
			return {};
		};
		swarm.ui.custom = async <T>(factory: unknown, opts?: unknown) => {
			options.push(opts);
			const { promise, resolve } = Promise.withResolvers<T>();
			(factory as (ui: unknown, theme: unknown, keys: unknown, done: (result: T) => void) => unknown)(
				{},
				{},
				{},
				resolve,
			);
			return promise;
		};
		const c = swarm.ctx(LEAD, { hasUI: true, mode: "tui" });
		expect(
			await swarm.emit(
				"session_before_switch",
				{ type: "session_before_switch", reason: "resume", targetSessionFile: join(swarm.dir, "other.jsonl") },
				c,
			),
		).toEqual({ cancel: true });
		expect(options).toEqual([{ overlay: true }]);
		expect(prompts).toEqual([
			{
				title: "The swarm is still working",
				body: "Leave this session? omp stops Parser, Checker, Store. The board stays with this session.",
			},
		]);
	});

	test("does not ask when nobody runs, on a fork, on the same session, without UI, or with no open board", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		let count = 0;
		swarm.ui.confirm = async () => {
			count++;
			return false;
		};
		expect(await leave(swarm, { reason: "new" })).toBeUndefined();
		swarm.agents.set("Parser", { id: "Parser", status: "running" });
		expect(await leave(swarm, { reason: "fork" })).toBeUndefined();
		expect(
			await leave(swarm, { reason: "resume", targetSessionFile: join(swarm.dir, "main.jsonl") }),
		).toBeUndefined();
		expect(
			await swarm.emit(
				"session_before_switch",
				{ type: "session_before_switch", reason: "new" },
				swarm.ctx(LEAD),
			),
		).toBeUndefined();
		expect(
			await leave(swarm, { reason: "resume", targetSessionFile: join(swarm.dir, "other.jsonl") }),
		).toEqual({ cancel: true });
		expect(count).toBe(1);
		await swarm.call("swarm_close", { retire: [{ name: "Parser", reason: "done" }] });
		expect(await leave(swarm, { reason: "new" })).toBeUndefined();
		expect(count).toBe(1);
	});
});

describe("members that wait", () => {
	const task = (name: string) => ({ toolName: "task", input: { tasks: [{ name, task: "x" }] } });

	test("a member waits for another, and a mention opens it", async () => {
		const swarm = plugin();
		const opened = await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["Checker"] })),
		);
		expect(opened).toContain("Now spawn them with the task tool");
		expect(opened).toContain("- Checker: agent task");
		expect(opened).toContain("Do not spawn these yet. A post tells you when each one can start:");
		expect(opened).toContain("- Release: agent task, after Checker");
		const posts = swarm.board()?.posts ?? [];
		expect(posts[0].text).toContain(
			"Waiting for you: Release. Mention it as soon as what it needs is ready, not before: that starts it.",
		);
		expect(posts[1].text).toContain("You start after: Checker.");
		expect(await swarm.emit("tool_call", task("Release"))).toEqual({
			block: true,
			reason:
				"Nothing was spawned. Leave out Release: it waits for Checker. A post tells you when it can start. If Checker is done already, ask it to mention @Release.",
		});
		expect(await swarm.emit("tool_call", task("Checker"))).toMatchObject({ input: { wake: "all" } });
		// A member omp already knows is not blocked again.
		swarm.agents.set("Release", { id: "Release", status: "idle" });
		expect(await swarm.emit("tool_call", task("Release"))).toMatchObject({ input: { wake: "all" } });
		swarm.agents.delete("Release");
		await swarm.call("swarm_post", { text: "@all go" }, "Checker");
		await swarm.call("swarm_post", { text: "`@Release` and\n```\n@Release\n```" }, "Checker");
		expect((swarm.board()?.posts ?? []).filter(post => post.from === "Monitor")).toEqual([]);
		expect(await swarm.emit("tool_call", task("Release"))).toMatchObject({ block: true });
		await swarm.call("swarm_post", { text: "@Release ready" }, "Checker");
		const told = (swarm.board()?.posts ?? []).filter(post => post.from === "Monitor");
		expect(told.map(post => post.text)).toEqual([
			"@lead Release can start: everyone it waits for has handed over. Spawn it now with task (agent task).",
		]);
		expect(swarm.woken.some(({ to, body }) => to === LEAD && body.includes("Release can start"))).toBe(true);
		expect(await swarm.emit("tool_call", task("Release"))).toMatchObject({ input: { wake: "all" } });
	});

	test("retiring the member it waits for opens it", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["Checker"] })),
		);
		const closed = await swarm.call("swarm_close", { retire: [{ name: "Checker", reason: "done" }] });
		expect(closed).toContain("Can start now: Release. Spawn it with task.");
		expect(await swarm.emit("tool_call", { toolName: "task", input: { name: "Release" } })).toBeUndefined();
	});

	test("eval agent() for a waiting member is blocked before it takes the name", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["Checker"] })),
		);
		const cell = (code: string) => ({ toolName: "eval", input: { code, language: "py" } });
		const blocked = {
			block: true,
			reason:
				"Nothing was spawned. Leave out Release: it waits for Checker. A post tells you when it can start. If Checker is done already, ask it to mention @Release.",
		};
		expect(await swarm.emit("tool_call", cell('h = agent("say hi", label="Release")\nprint(h.status)'))).toEqual(
			blocked,
		);
		// A cell that spawns nobody, or spawns another agent, is left alone.
		expect(await swarm.emit("tool_call", cell('print("Release is waiting")'))).toBeUndefined();
		expect(await swarm.emit("tool_call", cell('agent("hi", label="Helper")'))).toBeUndefined();
		// After the handover the same cell may spawn it.
		await swarm.call("swarm_post", { text: "@Release ready" }, "Checker");
		expect(await swarm.emit("tool_call", cell('h = agent("say hi", label="Release")'))).toBeUndefined();
	});

	test("a circle is refused and writes nothing", async () => {
		const swarm = plugin();
		expect(
			swarm.call("swarm_open", opening(asked("A", { after: ["B"] }), asked("B", { after: ["A"] }))),
		).rejects.toThrow("A: after goes in a circle (A → B → A).");
		expect(existsSync(swarm.path)).toBe(false);
	});

	test("after names another member, once, with or without @", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["@checker", "Checker"] })),
		);
		expect(swarm.board()?.members.find(member => member.name === "Release")?.after).toEqual(["Checker"]);
	});

	test.each([
		["a stranger", "Nobody"],
		["the lead", "lead"],
		["itself", "Release"],
	])("after refuses %s", async (_what, target) => {
		const swarm = plugin();
		expect(swarm.call("swarm_open", opening(asked("Release", { after: [target] })))).rejects.toThrow(
			`Release: after must name other members, not "${target}".`,
		);
		expect(existsSync(swarm.path)).toBe(false);
	});

	test("an empty after is left out", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Release", { after: [] })));
		expect(swarm.board()?.members[0].after).toBeUndefined();
	});

	test("a member opened later tells the member it waits for", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Checker", { duty: "verifier" })));
		swarm.agents.set("Checker", { id: "Checker", status: "idle" });
		const opened = await swarm.call("swarm_open", opening(asked("Release", { after: ["Checker"] })));
		expect(opened).not.toContain("Now spawn them");
		expect(opened).toContain("Do not spawn these yet.");
		expect(opened).toContain("- Release: agent task, after Checker");
		const last = swarm.board()?.posts.at(-1);
		expect(last?.from).toBe(LEAD);
		expect(last?.text).toBe(
			"@Checker Release waits for you. Mention it as soon as what it needs is ready, not before: that starts it.",
		);
		expect(swarm.woken.some(({ to }) => to === "Checker")).toBe(true);
	});

	test("swarm_read shows who a member waits for", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["Checker"] })),
		);
		const read = await swarm.call("swarm_read", {});
		expect(read).toContain("- @Release (worker): waiting for Checker");
	});

	test("a mention of a waiting member says it waits", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["Checker"] })),
		);
		const said = await swarm.call("swarm_post", { text: "@Release hello" });
		expect(said).toContain("Not started yet: Release (waits for Checker; it reads this when it starts).");
	});

	test("after a resume an old member wakes and a waiting one still waits", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["Checker"] })),
		);
		swarm.agents.set("Checker", { id: "Checker", status: "idle" });
		await swarm.emit("session_switch", { type: "session_switch", reason: "resume", previousSessionFile: undefined });
		const said = await swarm.call("swarm_post", { text: "@Checker @Release hello" });
		expect(said).toContain("Woken: Checker.");
		expect(said).toContain("Not started yet: Release (waits for Checker; it reads this when it starts).");
	});

	test("a second job keeps the room and the names used", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		await swarm.call("swarm_close", { finish: true, review: "x" });
		const again = await swarm.call("swarm_open", opening(asked("B")));
		expect(again).toContain("Now spawn them");
		expect(swarm.board()?.members.map(member => member.name)).toEqual(["A", "B"]);
		expect(swarm.board()?.jobs).toHaveLength(2);
		swarm.agents.set("A", { id: "A", status: "idle" });
		const reassigned = await swarm.call("swarm_open", opening(asked("A")));
		expect(reassigned).toContain("Woken with new work: A. Do not spawn them again.");
	});

	test("replacing the member it waits for opens the waiter", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["Checker"] })),
		);
		await swarm.call("swarm_close", { retire: [{ name: "Checker", reason: "failed" }] });
		const opened = await swarm.call("swarm_open", opening(asked("Checker2", { duty: "verifier" })));
		expect(opened).toContain("Now spawn them");
		expect(swarm.board()?.members.map(member => [member.name, member.retired])).toEqual([
			["Checker", "failed"],
			["Release", undefined],
			["Checker2", undefined],
		]);
	});

	test("a provider error on the member being waited for pauses it and leaves the waiter waiting", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["Checker"] })),
		);
		const error = { role: "assistant", stopReason: "error", errorMessage: "boom" };
		await swarm.emit("agent_end", { willContinue: false, messages: [error] }, swarm.ctx("Checker"));
		expect(swarm.board()?.members.find(member => member.name === "Checker")?.paused).toBe("boom");
		expect(swarm.board()?.posts.at(-1)?.text).toContain("@lead Checker paused: `boom`.");
		expect(await swarm.call("swarm_read", {})).toContain("- @Release (worker): waiting for Checker");
		expect(
			await swarm.emit("tool_call", { toolName: "task", input: { tasks: [{ name: "Release", task: "x" }] } }),
		).toMatchObject({ block: true });
	});

	test("before_subagent_spawn blocks a waiting member too", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["Checker"] })),
		);
		expect(await swarm.emit("before_subagent_spawn", { spawnKey: "Release" })).toEqual({
			block: true,
			reason:
				"Nothing was spawned. Leave out Release: it waits for Checker. A post tells you when it can start. If Checker is done already, ask it to mention @Release.",
		});
	});
});

describe("swarm_post", () => {
	let swarm: Swarm;
	beforeEach(async () => {
		swarm = plugin({ pingPongLimit: 4, postMaxChars: 200 });
		await swarm.call("swarm_open", opening(asked("A"), asked("B"), asked("Late"), asked("Gone")));
		await swarm.call("swarm_close", { retire: [{ name: "Gone", reason: "done" }] });
		swarm.agents.set("A", { id: "A", status: "running" });
		swarm.agents.set("B", { id: "B", status: "idle" });
	});

	test("wakes whoever is mentioned and says how that went", async () => {
		swarm.agents.set("Halted", { id: "Halted", status: "aborted" });
		const said = await swarm.call("swarm_post", { text: "@B @Late @Gone @foo done" }, "A");
		expect(said).toBe(
			"Post #5. Woken: B. Not started: Late. Retired: Gone (mention the replacement). Unknown: @foo.",
		);
		expect(swarm.woken.map(({ to }) => to)).toEqual(["B"]);
		expect(swarm.woken[0].body).toStartWith("Board post #5 from @A: @B @Late");
	});

	test("wakes a member that was stopped", async () => {
		swarm.agents.set("B", { id: "B", status: "aborted" });
		expect(await swarm.call("swarm_post", { text: "@B go" })).toContain("Woken: B.");
		expect(swarm.woken.map(({ to }) => to)).toEqual(["B"]);
	});

	test("two members that only answer each other are handed to the coordinator", async () => {
		for (const [from, to] of ["AB", "BA", "AB"]) await swarm.call("swarm_post", { text: `@${to} no` }, from);
		swarm.woken.length = 0;
		const said = await swarm.call("swarm_post", { text: "@A no" }, "B");
		expect(said).toContain("A was not woken");
		expect(swarm.woken.map(({ to }) => to)).toEqual([LEAD]);
		expect(swarm.board()?.posts.at(-1)?.text).toContain("exchanged 4 posts; decide.");
		// The coordinator's answer starts the count again.
		await swarm.call("swarm_post", { text: "@A @B do it A's way" });
		swarm.woken.length = 0;
		await swarm.call("swarm_post", { text: "@B fine" }, "A");
		expect(swarm.woken.map(({ to }) => to)).toEqual(["B"]);
	});

	test("refuses long posts and agents that are not members", async () => {
		expect(swarm.call("swarm_post", { text: "x".repeat(201) }, "A")).rejects.toThrow("Post too long");
		expect(swarm.call("swarm_post", { text: "hi" }, "Stranger")).rejects.toThrow("not a member");
		expect(swarm.call("swarm_post", { text: "hi" }, "Gone")).rejects.toThrow("You were retired: done. End your turn.");
		expect(swarm.board()?.posts).toHaveLength(4);
	});

	test("after the handoff, more posts between the pair do not wake the coordinator again", async () => {
		const swarm = plugin({ pingPongLimit: 2 });
		await swarm.call("swarm_open", opening(asked("A"), asked("B")));
		await swarm.call("swarm_post", { text: "@B one" }, "A");
		await swarm.call("swarm_post", { text: "@A two" }, "B");
		swarm.woken.length = 0;
		const said = await swarm.call("swarm_post", { text: "@A three" }, "B");
		expect(said).toContain("A was not woken");
		expect(swarm.woken).toEqual([]);
	});

	test("a second exchange after other work is handed over again", async () => {
		const swarm = plugin({ pingPongLimit: 4 });
		await swarm.call("swarm_open", opening(asked("A"), asked("B"), asked("C")));
		const talk = async (n: number) => {
			for (let i = 0; i < n; i++) {
				await swarm.call("swarm_post", { text: `@${i % 2 ? "A" : "B"} no ${i}` }, i % 2 ? "B" : "A");
			}
		};
		const told = () => (swarm.board()?.posts ?? []).filter(post => post.from === "Monitor");
		await talk(4);
		expect(told()).toHaveLength(1);
		await swarm.call("swarm_post", { text: "@C please look" }, "A");
		await talk(4);
		expect(told()).toHaveLength(2);
	});

	test("names that share a prefix are not one pair", async () => {
		const swarm = plugin({ pingPongLimit: 4 });
		await swarm.call("swarm_open", opening(asked("Parser"), asked("Fix1"), asked("Fix10")));
		const talk = async (a: string, b: string) => {
			for (let i = 0; i < 4; i++) {
				await swarm.call("swarm_post", { text: `@${i % 2 ? a : b} no ${i}` }, i % 2 ? b : a);
			}
		};
		await talk("Fix10", "Parser");
		await talk("Fix1", "Parser");
		const told = (swarm.board()?.posts ?? []).filter(post => post.from === "Monitor").map(post => post.text);
		expect(
			told.some(
				text =>
					text.startsWith("@lead Fix1 and Parser have exchanged ") ||
					text.startsWith("@lead Parser and Fix1 have exchanged "),
			),
		).toBe(true);
	});
});

describe("author", () => {
	test("a retired member and a closed board are told so", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A"), asked("B")));
		await swarm.call("swarm_close", { retire: [{ name: "A", reason: "done" }] });
		expect(swarm.call("swarm_post", { text: "hi" }, "A")).rejects.toThrow("You were retired: done. End your turn.");
		expect(swarm.call("swarm_read", {}, "A")).rejects.toThrow("You were retired: done. End your turn.");
		await swarm.call("swarm_close", { finish: true, review: "x" });
		expect(await swarm.call("swarm_post", { text: "hi" }, "B")).toContain("Post #");
		await swarm.command("swarm", "off");
		expect(swarm.call("swarm_post", { text: "hi" }, "B")).rejects.toThrow("The swarm is closed. End your turn.");
		expect(swarm.call("swarm_read", {}, "B")).rejects.toThrow("The swarm is closed. End your turn.");
		expect(await swarm.call("swarm_read", {})).toContain("Members:");
		expect(swarm.call("swarm_post", { text: "hi" })).rejects.toThrow("No open swarm.");
	});
});

describe("swarm_read", () => {
	test("a long board comes in parts, oldest first, with the reader's own brief", async () => {
		const swarm = plugin({ readMaxChars: 1000 });
		const long = "y".repeat(700);
		await swarm.call("swarm_open", opening(asked("A", { owns: long }), asked("B", { owns: long })));
		await swarm.call("swarm_post", { text: "third" }, "A");
		const first = await swarm.call("swarm_read", {}, "B");
		expect(first).toContain("Your assignment, #2:");
		expect(first).toContain("#1 @lead → @A");
		expect(first).toContain("2 more post(s)");
		const second = await swarm.call("swarm_read", {}, "B");
		expect(second).not.toContain("#1 @lead");
		expect(second).toContain("#2 @lead → @B");
		expect(second).toContain("#3 @A\nthird");
		expect(await swarm.call("swarm_read", {}, "B")).toContain("No unread posts.");
	});

	test("a first unread post longer than the limit is shown, and left counts unread posts", async () => {
		const swarm = plugin({ readMaxChars: 1000 });
		const long = "y".repeat(1200);
		await swarm.call("swarm_open", opening(asked("A"), asked("B")));
		await swarm.call("swarm_read", {}, "B");
		await swarm.call("swarm_post", { text: long }, "A");
		await swarm.call("swarm_post", { text: "second" }, "A");
		const read = await swarm.call("swarm_read", {}, "B");
		expect(read).toContain(`#3 @A\n${long}`);
		expect(read).not.toContain("#4 @A");
		expect(read).toContain("1 more post(s)");
	});

	test("the assignment brief is found for hyphen, underscore, and dotted names", async () => {
		for (const name of ["A-b_1", "A.b"]) {
			const swarm = plugin({ readMaxChars: 1000 });
			append(swarm.path, { t: "open", ts: 1, title: "T", task: "do it" });
			append(swarm.path, { t: "member", ts: 1, ...member(name) });
			append(swarm.path, { t: "post", ts: 1, uid: "u1", from: "Other", text: "x".repeat(1200) });
			append(swarm.path, { t: "post", ts: 1, uid: "u2", from: LEAD, text: `@${name} You own: files` });
			const read = await swarm.call("swarm_read", {}, name);
			expect(read).toContain("Your assignment, #2:");
		}
	});

	test("a member's own posts are not unread", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A"), asked("B")));
		await swarm.call("swarm_read", {}, "A");
		await swarm.call("swarm_post", { text: "mine" }, "A");
		expect(await swarm.call("swarm_read", {}, "A")).toContain("No unread posts.");
		expect(await swarm.call("swarm_read", {}, "B")).toContain("#3 @A\nmine");
	});

	test("looking back with from says how to continue", async () => {
		const swarm = plugin({ readMaxChars: 1000 });
		await swarm.call("swarm_open", opening(asked("A"), asked("B")));
		await swarm.call("swarm_post", { text: "x".repeat(700) }, "A");
		await swarm.call("swarm_post", { text: "y".repeat(700) }, "A");
		const first = await swarm.call("swarm_read", { from: "@A" }, "B");
		expect(first).toContain("1 more post(s): call swarm_read again with since: 3.");
		const second = await swarm.call("swarm_read", { from: "@A", since: 3 }, "B");
		expect(second).toContain("y".repeat(700));
	});

	test("looking back does not move the reader's place", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A"), asked("B")));
		await swarm.call("swarm_post", { text: "news" }, "A");
		expect(await swarm.call("swarm_read", { from: "@a" }, "B")).toContain("#3 @A\nnews");
		expect(await swarm.call("swarm_read", { since: 2 }, "B")).toContain("#3 @A\nnews");
		expect(swarm.board()?.reads.B).toBeUndefined();
		expect(await swarm.call("swarm_read", {}, "B")).toContain("#1 @lead → @A");
		expect(swarm.board()?.reads.B).toBe(3);
	});
});

test("retiring stops the retired members; finishing leaves the others running", async () => {
	const swarm = plugin();
	await swarm.call("swarm_open", opening(asked("A"), asked("B")));
	swarm.jobs.push({ id: "job1", agentId: "A", status: "running" }, { id: "job2", agentId: "B", status: "running" });
	swarm.agents.set("B", { id: "B", status: "running" });
	await swarm.call("swarm_close", { retire: [{ name: "A", reason: "done" }] });
	expect(swarm.cancelled).toEqual(["job1"]);
	const done = await swarm.call("swarm_close", { finish: true, review: "x" });
	expect(swarm.cancelled).toEqual(["job1"]);
	expect(done).toContain("The job is done. The room stays open and its members sleep.");
	expect(done).toContain("Still working: B. Retire it if it is not needed.");
});

test("swarm_close asks for a review only while `retro` is on", async () => {
	const rated = plugin();
	await rated.call("swarm_open", opening(asked("A")));
	expect(rated.call("swarm_close", { finish: true })).rejects.toThrow("say in `review` how the job went");
	expect(rated.call("swarm_close", {})).rejects.toThrow("Pass `retire`");
	const plain = plugin({ retro: false });
	await plain.call("swarm_open", opening(asked("A")));
	expect(await plain.call("swarm_close", { finish: true })).toContain("The job is done");
	expect(plain.board()?.closed).toBeUndefined();
	expect(plain.board()?.jobs[0].done).toBeDefined();
});

describe("board screen", () => {
	test("two quick opens show one screen", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		const stored = Promise.withResolvers<Record<string, unknown>>();
		swarm.omp.stored = () => stored.promise;
		let opened = 0;
		swarm.setOpenScreen(async () => {
			opened++;
		});
		const c = swarm.ctx(LEAD, { mode: "tui" });
		const first = swarm.command("swarm", "board", c);
		const second = swarm.command("swarm", "board", c);
		await Promise.resolve();
		stored.resolve({});
		await Promise.all([first, second]);
		expect(opened).toBe(1);
	});
});

describe("compaction and rewind", () => {
	test("compacting the session puts the rules back for the next turn", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		swarm.messages.length = 0;
		await swarm.emit("session_compact", { type: "session_compact" });
		expect(swarm.messages).toHaveLength(1);
		const { message, options } = swarm.messages[0];
		expect(message).toMatchObject({ customType: "omp-swarm-rules", display: false });
		expect(message.content).toContain("Rules for running this swarm:");
		expect(message.content).toContain("1. ");
		expect(options).toEqual({ deliverAs: "nextTurn" });
	});

	test("compacting with no open board lets the next swarm carry the rules again", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		await swarm.command("swarm", "off");
		swarm.messages.length = 0;
		await swarm.emit("session_compact", { type: "session_compact" });
		expect(swarm.messages).toEqual([]);
		const again = await swarm.call("swarm_open", opening(asked("B")));
		expect(again).toContain("Rules for running this swarm");
	});

	test("rewinding the session puts the rules back too", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		swarm.messages.length = 0;
		await swarm.emit("session_branch", { type: "session_branch", reason: "branch" });
		expect(swarm.messages).toHaveLength(1);
		expect(swarm.messages[0].message).toMatchObject({ customType: "omp-swarm-rules", display: false });
		swarm.messages.length = 0;
		await swarm.emit("session_tree", { type: "session_tree" });
		expect(swarm.messages).toHaveLength(1);
		expect(swarm.messages[0].message).toMatchObject({ customType: "omp-swarm-rules", display: false });
	});

	test("clearing the session puts the rules back too", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		swarm.messages.length = 0;
		await swarm.emit("session_clear", { type: "session_clear" });
		expect(swarm.messages).toHaveLength(1);
		expect(swarm.messages[0].message).toMatchObject({ customType: "omp-swarm-rules", display: false });
	});

	test("compacting mid-turn delivers the rules as an aside", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		swarm.messages.length = 0;
		const entries = [{ type: "message", message: { role: "toolResult", content: [] } }];
		await swarm.emit(
			"session_compact",
			{ type: "session_compact" },
			swarm.ctx(LEAD, {
				isIdle: () => false,
				sessionManager: {
					getSessionId: () => "s1",
					getSessionFile: () => join(swarm.dir, "main.jsonl"),
					getEntries: () => entries,
				},
			}),
		);
		expect(swarm.messages).toHaveLength(1);
		expect(swarm.messages[0].options).toEqual({ deliverAs: "aside" });
	});

	test("compacting at the end of a turn queues the rules for the next turn", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		swarm.messages.length = 0;
		const entries = [{ type: "message", message: { role: "assistant", stopReason: "stop", content: [] } }];
		await swarm.emit(
			"session_compact",
			{ type: "session_compact" },
			swarm.ctx(LEAD, {
				isIdle: () => false,
				sessionManager: {
					getSessionId: () => "s1",
					getSessionFile: () => join(swarm.dir, "main.jsonl"),
					getEntries: () => entries,
				},
			}),
		);
		expect(swarm.messages).toHaveLength(1);
		expect(swarm.messages[0].options).toEqual({ deliverAs: "nextTurn" });
	});

	test("a compaction that fires before the final reply is saved still queues the rules", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		swarm.messages.length = 0;
		const entries = [
			{ type: "message", id: "u1", message: { role: "user", content: [] } },
			{ type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [] } },
		];
		await swarm.emit(
			"session_compact",
			{ type: "session_compact", compactionEntry: { firstKeptEntryId: "a1" } },
			swarm.ctx(LEAD, {
				isIdle: () => false,
				sessionManager: {
					getSessionId: () => "s1",
					getSessionFile: () => join(swarm.dir, "main.jsonl"),
					getEntries: () => entries,
				},
			}),
		);
		expect(swarm.messages[0].options).toEqual({ deliverAs: "nextTurn" });
		swarm.messages.length = 0;
		const tool = [
			{ type: "message", id: "u1", message: { role: "user", content: [] } },
			{ type: "message", id: "a2", message: { role: "assistant", stopReason: "toolUse", content: [] } },
		];
		await swarm.emit(
			"session_compact",
			{ type: "session_compact", compactionEntry: { firstKeptEntryId: "a2" } },
			swarm.ctx(LEAD, {
				isIdle: () => false,
				sessionManager: {
					getSessionId: () => "s1",
					getSessionFile: () => join(swarm.dir, "main.jsonl"),
					getEntries: () => tool,
				},
			}),
		);
		expect(swarm.messages[0].options).toEqual({ deliverAs: "aside" });
	});
});

describe("commands", () => {
	test("/swarm refuses while plan mode is active", async () => {
		const swarm = plugin();
		const state = {
			plan: { status: "active" },
			vibe: { status: "inactive" },
			precise: { status: "inactive" },
			goal: { status: "inactive" },
			loop: { status: "inactive" },
		};
		const c = swarm.ctx(LEAD, {
			sessionModes: { getState: () => state, set: async () => ({ ok: true, changed: true, state }) },
		});
		await swarm.command("swarm", "do it", c);
		expect(swarm.sent).toEqual([]);
		expect(swarm.ui.notifications.at(-1)).toEqual({ text: "Exit plan mode first.", level: "error" });
	});

	test("a failed /swarm send does not swallow the rules", async () => {
		const swarm = plugin();
		swarm.setSendUserMessage(async () => {
			throw new Error("dropped");
		});
		await expect(swarm.command("swarm", "do it")).rejects.toThrow("dropped");
		const opened = await swarm.call("swarm_open", opening(asked("A")));
		expect(opened).toContain("Rules for running this swarm");
	});
});

describe("untrusted project", () => {
	test("the project's swarm.yml is ignored and /swarm config offers only the user file", async () => {
		const swarm = plugin();
		mkdirSync(join(swarm.dir, ".omp"), { recursive: true });
		writeFileSync(join(swarm.dir, ".omp", "swarm.yml"), "prompts:\n  start: PROJECT START {{task}}\n");
		swarm.omp.projectTrusted = async () => false;
		await swarm.command("swarm", "do it");
		expect(swarm.sent.at(-1)).not.toContain("PROJECT START");
		const choices: string[][] = [];
		swarm.ui.select = async (_title, options) => {
			choices.push(options as string[]);
			return undefined;
		};
		await swarm.command("swarm", "config", swarm.ctx(LEAD, { hasUI: true }));
		expect(choices[0]).toEqual(["For me (all projects)"]);
		swarm.omp.projectTrusted = async () => true;
		const fresh = swarm.ctx(LEAD, {
			sessionManager: {
				getSessionId: () => "s2",
				getSessionFile: () => join(swarm.dir, "main.jsonl"),
				getEntries: () => [],
			},
		});
		await swarm.command("swarm", "do it", fresh);
		expect(swarm.sent.at(-1)).toContain("PROJECT START");
	});
});

describe("swarm_ambiguity", () => {
	const ask = { request: "r", facts: [], answers: [] };

	test("lists what is not settled, lowest first, by the configured mark", async () => {
		const swarm = plugin({ settledAt: 0.5 });
		swarm.omp.judge = async (_state, questions) =>
			Object.fromEntries(questions.map(({ id }) => [id, { goal: 0.4, scope: 0.1, done: 0.55 }[id] ?? 0.9]));
		const said = await swarm.call("swarm_ambiguity", { ...ask, extra: [{ id: "login", question: "Login?" }] });
		expect(said.split("\n").map(line => line.slice(0, 13))).toEqual(["Settled 6/8.", "- scope 0.10:", "- goal 0.40: "]);
		const confirmed = await swarm.call("swarm_ambiguity", { ...ask, confirmed: ["goal", "scope"] });
		expect(confirmed).toBe("Settled 7/7. Write the plan.");
	});

	test("without a judge the model gets the questions instead", async () => {
		const swarm = plugin();
		swarm.omp.judge = async () => {
			throw new Error("no key");
		};
		const said = await swarm.call("swarm_ambiguity", ask);
		expect(said).toStartWith("Judge unavailable (no key).");
		expect(said).toContain("- goal: ");
	});

	test("refuses an extra point with a taken id", () => {
		const extra = [{ id: "goal", question: "?" }];
		expect(plugin().call("swarm_ambiguity", { ...ask, extra })).rejects.toThrow('"goal" is already used');
	});
});

describe("swarm mode and rooms", () => {
	test("a room stays open across two jobs and gives old members new work", async () => {
		const swarm = plugin();
		const first = await swarm.call(
			"swarm_open",
			opening(asked("Parser", { checkedBy: "Checker" }), asked("Checker", { duty: "verifier" })),
		);
		expect(first).toContain("Now spawn them");
		await swarm.call("swarm_post", { text: "job one done" }, "Parser");
		await swarm.call("swarm_close", { finish: true, review: "good" });
		expect(swarm.board()?.closed).toBeUndefined();
		expect(swarm.board()?.jobs).toHaveLength(1);
		expect(swarm.board()?.jobs[0].done).toMatchObject({ review: "good" });
		swarm.agents.set("Parser", { id: "Parser", status: "idle" });
		swarm.agents.set("Checker", { id: "Checker", status: "idle" });
		const second = await swarm.call(
			"swarm_open",
			opening(asked("Parser", { checkedBy: "Checker", owns: "new files" }), asked("Checker", { duty: "verifier" })),
		);
		expect(second).toContain("Woken with new work: Parser. Do not spawn them again.");
		expect(second).toContain("Woken with new work: Checker. Do not spawn them again.");
		expect(second).not.toContain("Now spawn them");
		expect(swarm.board()?.jobs).toHaveLength(2);
		expect(swarm.board()?.posts.some(post => post.text === "job one done")).toBe(true);
		expect(swarm.board()?.members.find(member => member.name === "Parser")?.owns).toBe("new files");
		expect(swarm.board()?.members.find(member => member.name === "Parser")?.agent).toBe("task");
		expect(await swarm.call("swarm_read", {}, "Parser")).toContain("new files");
	});

	test("turning the room off and on keeps posts and members", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.call("swarm_post", { text: "hello" }, "Parser");
		const before = swarm.board()?.posts.length;
		const c = swarm.ctx(LEAD, { mode: "tui" });
		await swarm.command("swarm", "off", c);
		expect(swarm.board()?.closed).toBeDefined();
		expect(swarm.ui.notifications.at(-1)).toEqual({
			text: "Swarm mode is off. /swarm brings the room back.",
			level: "info",
		});
		await swarm.command("swarm", "off");
		expect(swarm.ui.notifications.at(-1)).toEqual({ text: "Swarm mode is already off.", level: "info" });
		await swarm.command("swarm", "");
		expect(swarm.board()?.closed).toBeUndefined();
		expect(swarm.board()?.posts).toHaveLength(before!);
		expect(swarm.board()?.members.map(member => member.name)).toEqual(["Parser"]);
		expect(swarm.sent).toEqual([]);
		expect(swarm.messages.at(-1)?.message).toMatchObject({ customType: "omp-swarm-rules", display: false });
	});

	test("reassigning a member with another duty is refused; a joined member takes it", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		expect(swarm.call("swarm_open", opening(asked("Parser", { duty: "verifier" })))).rejects.toThrow(
			"Parser is a worker in this room; give it worker work, or open a member with another name.",
		);
		await swarm.emit(
			"before_agent_start",
			{ type: "before_agent_start", reason: "prompt", prompt: "Complete assignment thoroughly:\n\nDo X", systemPrompt: [] },
			swarm.ctx("Helper", { agent: { kind: "sub", id: "Helper", name: "task", depth: 1, parentId: LEAD } }),
		);
		swarm.agents.set("Helper", { id: "Helper", status: "idle" });
		const reassigned = await swarm.call("swarm_open", opening(asked("Helper", { duty: "verifier" })));
		expect(reassigned).toContain("Woken with new work: Helper. Do not spawn them again.");
		expect(swarm.board()?.members.find(member => member.name === "Helper")?.duty).toBe("verifier");
	});

	test("a handover from an earlier job does not unlock new work", async () => {
		const swarm = plugin();
		await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["Checker"] })),
		);
		await swarm.call("swarm_post", { text: "@Release ready" }, "Checker");
		expect(swarm.board()?.posts.at(-1)?.text).toContain("Release can start");
		await swarm.call("swarm_close", { finish: true, review: "x" });
		await swarm.call(
			"swarm_open",
			opening(asked("Checker", { duty: "verifier" }), asked("Release", { after: ["Checker"] })),
		);
		expect(swarm.board()?.members.find(member => member.name === "Release")?.after).toEqual(["Checker"]);
		expect(
			await swarm.emit("tool_call", { toolName: "task", input: { tasks: [{ name: "Release", task: "x" }] } }),
		).toMatchObject({ block: true });
		await swarm.call("swarm_post", { text: "@Release new work" }, "Checker");
		expect(swarm.board()?.posts.at(-1)?.text).toContain("Release can start");
	});

	test("a new member does not see the old job's posts as unread", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.call("swarm_post", { text: "old news" }, "Parser");
		await swarm.call("swarm_close", { finish: true, review: "x" });
		await swarm.call("swarm_open", opening(asked("Newbie")));
		expect(swarm.board()?.posts.some(post => post.text === "old news")).toBe(true);
		const read = await swarm.call("swarm_read", {}, "Newbie");
		expect(read).not.toContain("old news");
		expect(read).toContain("You own:");
	});

	test("@You is the user: a post to @You is shown, not woken", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		const said = await swarm.call("swarm_post", { text: "@You done" }, "Parser");
		expect(said).toBe("Post #2. Shown to the user.");
		expect(swarm.woken).toEqual([]);
		expect(swarm.board()?.posts.at(-1)?.to).toEqual(["You"]);
	});

	test("finish with no job is an error", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.call("swarm_close", { finish: true, review: "x" });
		expect(swarm.call("swarm_close", { finish: true, review: "x" })).rejects.toThrow("No job is running.");
	});

	test("an agent started by the lead joins the room", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		const sub = swarm.ctx("Scout", { agent: { kind: "sub", id: "Scout", name: "scout", depth: 1, parentId: LEAD } });
		const result = await swarm.emit(
			"before_agent_start",
			{
				type: "before_agent_start",
				reason: "prompt",
				prompt: "Complete assignment thoroughly:\n\nLook at the tests",
				systemPrompt: [],
			},
			sub,
		);
		expect(result).toMatchObject({
			message: {
				customType: "omp-swarm-joined",
				display: false,
				content:
					"You are also in this thread's room as @Scout. Your assignment and the way you report stay as they are. Use swarm_post only when another member must know or do something, and swarm_read to see what they posted.",
			},
		});
		expect(swarm.board()?.members.find(member => member.name === "Scout")).toMatchObject({
			joined: true,
			duty: "helper",
			agent: "scout",
			owns: "Look at the tests",
			avoid: "Files other members own",
			done: "Its answer to the lead",
		});
		await swarm.emit(
			"before_agent_start",
			{ type: "before_agent_start", reason: "prompt", prompt: "again", systemPrompt: [] },
			sub,
		);
		expect(swarm.board()?.members.filter(member => member.name === "Scout")).toHaveLength(1);
		await swarm.command("swarm", "off");
		const other = swarm.ctx("Other", { agent: { kind: "sub", id: "Other", name: "task", depth: 1, parentId: LEAD } });
		expect(
			await swarm.emit(
				"before_agent_start",
				{ type: "before_agent_start", reason: "prompt", prompt: "x", systemPrompt: [] },
				other,
			),
		).toBeUndefined();
		expect(swarm.board()?.members.some(member => member.name === "Other")).toBe(false);
	});

	test("a member stopped by /swarm off can be given new work when the room is back", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		swarm.agents.set("Parser", { id: "Parser", status: "running" });
		await swarm.command("swarm", "off");
		swarm.agents.set("Parser", { id: "Parser", status: "aborted" });
		await swarm.command("swarm", "");
		swarm.woken.length = 0;
		expect(await swarm.call("swarm_open", opening(asked("Parser")))).toContain(
			"Woken with new work: Parser. Do not spawn them again.",
		);
		expect(swarm.woken.map(({ to }) => to)).toEqual(["Parser"]);
	});

	test("a reassigned member that was never spawned goes to the spawn list, and a failed wake is reported", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser"), asked("Checker")));
		swarm.agents.set("Checker", { id: "Checker", status: "idle" });
		const again = await swarm.call("swarm_open", opening(asked("Parser"), asked("Checker")));
		expect(again).toContain("Now spawn them with the task tool");
		expect(again).toContain("- Parser: agent task");
		expect(again).not.toContain("Woken with new work: Parser");
		expect(again).toContain("Woken with new work: Checker. Do not spawn them again.");
		// A wake that fails says so and does not claim the member was woken.
		swarm.omp.wake = async id => {
			if (id === "Parser") throw new Error("boom");
			return { deliverIrcMessage: async () => "woken" } as never;
		};
		const failed = await swarm.call("swarm_open", opening(asked("Parser")));
		expect(failed).toContain("Could not wake (use write agent://Parser; boom): Parser.");
		expect(failed).not.toContain("Woken with new work: Parser");
	});

	test("a sleeping reassigned member waits for every dependency before it is woken", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A"), asked("B"), asked("X", { after: ["A", "B"] })));
		swarm.agents.set("X", { id: "X", status: "idle" });
		await swarm.call("swarm_close", { finish: true, review: "x" });
		await swarm.call("swarm_open", opening(asked("A"), asked("B"), asked("X", { after: ["A", "B"] })));
		swarm.woken.length = 0;
		const first = await swarm.call("swarm_post", { text: "@X first" }, "A");
		expect(first).toContain("Not started yet: X (waits for B; it reads this when it starts).");
		expect(swarm.woken.filter(({ to }) => to === "X")).toEqual([]);
		const second = await swarm.call("swarm_post", { text: "@X second" }, "B");
		expect(second).toContain("Woken: X.");
		expect(swarm.woken.filter(({ to }) => to === "X")).toHaveLength(1);
		expect(
			(swarm.board()?.posts ?? []).filter(post => post.from === MONITOR && post.text.includes("Spawn it now")),
		).toEqual([]);
	});

	test("a never-spawned member is woken by the last handover through the lead", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A"), asked("B"), asked("Y", { after: ["A", "B"] })));
		swarm.woken.length = 0;
		const first = await swarm.call("swarm_post", { text: "@Y first" }, "A");
		expect(first).toContain("Not started yet: Y (waits for B; it reads this when it starts).");
		const second = await swarm.call("swarm_post", { text: "@Y second" }, "B");
		expect(second).toContain("Not started: Y.");
		expect(swarm.woken.filter(({ to }) => to === "Y")).toEqual([]);
		expect(
			(swarm.board()?.posts ?? []).some(
				post => post.from === MONITOR && post.text.includes("Y can start") && post.text.includes("Spawn it now with task"),
			),
		).toBe(true);
	});

	test("a post from @You is delivered to a waiting member", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A"), asked("B"), asked("X", { after: ["A", "B"] })));
		swarm.agents.set("X", { id: "X", status: "idle" });
		swarm.woken.length = 0;
		await swarm.command("swarm", "post @X hello");
		expect(swarm.woken.filter(({ to }) => to === "X")).toHaveLength(1);
	});

	test("a second ordinary agent with a joined member's name is not blocked", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.emit(
			"before_agent_start",
			{ type: "before_agent_start", reason: "prompt", prompt: "x", systemPrompt: [] },
			swarm.ctx("Scout", { agent: { kind: "sub", id: "Scout", name: "scout", depth: 1, parentId: LEAD } }),
		);
		expect(await swarm.emit("before_subagent_spawn", { spawnKey: "Scout-2" })).toBeUndefined();
		expect(await swarm.emit("before_subagent_spawn", { spawnKey: "Parser-2" })).toMatchObject({ block: true });
	});

	test("/new clears the Swarm status mark", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		swarm.agents.set(LEAD, {
			id: LEAD,
			status: "running",
			session: {
				sessionFile: join(swarm.dir, "new.jsonl"),
				sessionManager: { getSessionId: () => "s2" },
			},
		});
		await swarm.emit("session_switch", { type: "session_switch" }, swarm.ctx(LEAD, { mode: "tui" }));
		expect(swarm.statuses.some(status => status.text === undefined)).toBe(true);
	});

	test("retiring a dependency wakes a sleeping member that waited for it", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A"), asked("X", { after: ["A"] })));
		swarm.agents.set("X", { id: "X", status: "idle" });
		swarm.woken.length = 0;
		const said = await swarm.call("swarm_close", { retire: [{ name: "A", reason: "done" }] });
		expect(said).toContain("Woken: X.");
		expect(swarm.woken.filter(({ to }) => to === "X")).toHaveLength(1);
	});

	test("swarm_open lists a reassigned member that still waits", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A"), asked("X", { after: ["A"] })));
		swarm.agents.set("X", { id: "X", status: "idle" });
		const again = await swarm.call("swarm_open", opening(asked("A"), asked("X", { after: ["A"] })));
		expect(again).toContain("Already in the room, waiting:");
		expect(again).toContain("- X: waits for A; it will be woken when they hand over. Do not spawn it again.");
		const other = plugin();
		await other.call("swarm_open", opening(asked("A"), asked("Y", { after: ["A"] })));
		const again2 = await other.call("swarm_open", opening(asked("A"), asked("Y", { after: ["A"] })));
		expect(again2).toContain("- Y: waits for A; spawn it after they hand over.");
	});

	test("members can be retired while the room is off", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("A")));
		await swarm.command("swarm", "off");
		const said = await swarm.call("swarm_close", { retire: [{ name: "A", reason: "done" }] });
		expect(said).toContain("Retired: A.");
		expect(swarm.board()?.members.find(member => member.name === "A")?.retired).toBe("done");
		expect(swarm.call("swarm_close", { finish: true, review: "x" })).rejects.toThrow("No open swarm.");
	});

	test("a joined member cannot be given a duty that does not exist", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.emit(
			"before_agent_start",
			{ type: "before_agent_start", reason: "prompt", prompt: "x", systemPrompt: [] },
			swarm.ctx("Helper", { agent: { kind: "sub", id: "Helper", name: "task", depth: 1, parentId: LEAD } }),
		);
		expect(swarm.call("swarm_open", opening(asked("Helper", { duty: "nonsense" })))).rejects.toThrow(
			'Helper: no duty "nonsense".',
		);
	});

	test.each([
		["You", "reserved"],
		["user", "reserved"],
		["LEAD", "reserved"],
		["parser", "case clash"],
		["Core", "group clash"],
		["1bad", "not a mention"],
		["bad-", "not a mention"],
	])("a self-joining agent named %s does not join", async (name, _why) => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser", { group: "Core" })));
		const before = readFileSync(swarm.path, "utf8");
		const result = await swarm.emit(
			"before_agent_start",
			{ type: "before_agent_start", reason: "prompt", prompt: "x", systemPrompt: [] },
			swarm.ctx(name, { agent: { kind: "sub", id: name, name: "task", depth: 1, parentId: LEAD } }),
		);
		expect(result).toBeUndefined();
		expect(readFileSync(swarm.path, "utf8")).toBe(before);
	});

	test("a self-joining agent with a hyphenated name joins and can be mentioned", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Scout")));
		for (const name of ["Scout-2", "my-label"]) {
			const result = await swarm.emit(
				"before_agent_start",
				{ type: "before_agent_start", reason: "prompt", prompt: "x", systemPrompt: [] },
				swarm.ctx(name, { agent: { kind: "sub", id: name, name: "task", depth: 1, parentId: LEAD } }),
			);
			expect(result).toBeDefined();
		}
		expect(swarm.board()?.members.map(member => member.name)).toEqual(["Scout", "Scout-2", "my-label"]);
		const said = await swarm.call("swarm_post", { text: "@Scout-2 hi" });
		expect(said).toContain("Not started: Scout-2.");
		expect(said).not.toContain("Scout.");
		expect(await swarm.call("swarm_post", { text: "@my-label hi" })).toContain("Not started: my-label.");
	});

	test("swarm_post from a reserved name is refused", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		expect(swarm.call("swarm_post", { text: "hi" }, "You")).rejects.toThrow("not a member");
	});

	test("joined members do not count toward maxMembers", async () => {
		const swarm = plugin({ maxMembers: 1 });
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.emit(
			"before_agent_start",
			{ type: "before_agent_start", reason: "prompt", prompt: "x", systemPrompt: [] },
			swarm.ctx("Helper", { agent: { kind: "sub", id: "Helper", name: "task", depth: 1, parentId: LEAD } }),
		);
		swarm.agents.set("Parser", { id: "Parser", status: "idle" });
		expect(await swarm.call("swarm_open", opening(asked("Parser")))).toContain("Woken with new work");
		expect(swarm.call("swarm_open", opening(asked("Second")))).rejects.toThrow("the limit is 1");
	});
});

describe("writing as the user", () => {
	test("/swarm post writes as You, wakes members and prepends @lead", async () => {
		const swarm = plugin({ postMaxChars: 200 });
		await swarm.call("swarm_open", opening(asked("Parser")));
		swarm.agents.set("Parser", { id: "Parser", status: "idle" });
		await swarm.command("swarm", "post @Parser run the tests");
		expect(swarm.ui.notifications.at(-1)).toEqual({ text: "Posted #2. Woken: Parser.", level: "info" });
		expect(swarm.board()?.posts.at(-1)).toMatchObject({ from: "You", text: "@Parser run the tests", to: ["Parser"] });
		expect(swarm.woken.at(-1)?.body).toContain(
			"The user wrote this post. Answer on the board with swarm_post and mention @You.",
		);
		await swarm.command("swarm", "post hello room");
		expect(swarm.board()?.posts.at(-1)).toMatchObject({ from: "You", text: "@lead hello room", to: [LEAD] });
		await swarm.command("swarm", "post @You note");
		expect(swarm.ui.notifications.at(-1)).toEqual({ text: "Posted #4. Shown to the user.", level: "info" });
	});

	test("/swarm post refuses empty, long, unknown and retired names", async () => {
		const swarm = plugin({ postMaxChars: 200 });
		await swarm.call("swarm_open", opening(asked("Parser"), asked("Old")));
		await swarm.call("swarm_close", { retire: [{ name: "Old", reason: "done" }] });
		swarm.agents.set("Parser", { id: "Parser", status: "idle" });
		const count = swarm.board()?.posts.length;
		await swarm.command("swarm", "post");
		expect(swarm.ui.notifications.at(-1)).toEqual({ text: "Write something first.", level: "error" });
		await swarm.command("swarm", `post ${"x".repeat(201)}`);
		expect(swarm.ui.notifications.at(-1)).toEqual({ text: "Too long: 201 of 200 characters.", level: "error" });
		await swarm.command("swarm", "post @Parsr hi");
		expect(swarm.ui.notifications.at(-1)).toEqual({ text: "No member called @Parsr.", level: "error" });
		await swarm.command("swarm", "post @Old hi");
		expect(swarm.ui.notifications.at(-1)).toEqual({ text: "@Old is retired.", level: "error" });
		expect(swarm.board()?.posts).toHaveLength(count!);
		await swarm.command("swarm", "post @Parser @Parsr hi");
		expect(swarm.ui.notifications.at(-1)).toEqual({
			text: "Posted #3. Woken: Parser. Unknown: @Parsr.",
			level: "info",
		});
	});

	test("mode off refuses posts, and a task that starts with post is still a task", async () => {
		const swarm = plugin();
		await swarm.command("swarm", "post @Parser hi");
		expect(swarm.ui.notifications.at(-1)).toEqual({
			text: "Swarm mode is off. Turn it on with /swarm.",
			level: "error",
		});
		await swarm.command("swarm", "post the notes to Slack");
		expect(swarm.sent.at(-1)).toContain("post the notes to Slack");
	});

	test("the board screen gets post and seen, and seen moves when it closes", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		const seen: unknown[] = [];
		let post: ((text: string) => Promise<{ ok: boolean; text: string }>) | undefined;
		swarm.setOpenScreen(async (_ctx, options) => {
			const o = options as { post: typeof post; seen: number };
			post = o.post;
			seen.push(o.seen);
			await o.post!("@Parser hi");
		});
		const c = swarm.ctx(LEAD, { mode: "tui" });
		await swarm.command("swarm", "board", c);
		expect(seen).toEqual([0]);
		expect(swarm.board()?.posts.at(-1)?.from).toBe("You");
		await swarm.command("swarm", "board", c);
		expect(seen).toEqual([0, 2]);
	});
});

describe("swarm commands", () => {
	test("/swarm turns mode on and opens the board when already on", async () => {
		const swarm = plugin();
		const c = swarm.ctx(LEAD, { mode: "tui" });
		await swarm.command("swarm", "", c);
		expect(swarm.board()?.closed).toBeUndefined();
		expect(swarm.ui.notifications.at(-1)).toEqual({
			text: "Swarm mode is on. Give the lead a task, or press /swarm board for the board.",
			level: "info",
		});
		expect(swarm.messages.at(-1)?.message).toMatchObject({ customType: "omp-swarm-rules", display: false });
		let opened = 0;
		swarm.setOpenScreen(async () => {
			opened++;
		});
		await swarm.command("swarm", "", c);
		expect(opened).toBe(1);
	});

	test("/swarm <task> sends nextTask once the session has the rules", async () => {
		const swarm = plugin();
		await swarm.command("swarm", "first task");
		expect(swarm.sent.at(-1)).toContain("first task");
		expect(swarm.sent.at(-1)).toContain("Run this task as a swarm");
		expect(swarm.sent.at(-1)).toContain("Swarm mode is on");
		await swarm.command("swarm", "second task");
		expect(swarm.sent.at(-1)).toContain("second task");
		expect(swarm.sent.at(-1)).not.toContain("Run this task as a swarm");
		expect(swarm.sent.at(-1)).toContain("New job for this room");
	});

	test("/swarm refuses while vibe mode is active", async () => {
		const swarm = plugin();
		const state = {
			plan: { status: "inactive" },
			vibe: { status: "active" },
			precise: { status: "inactive" },
			goal: { status: "inactive" },
			loop: { status: "inactive" },
		};
		const c = swarm.ctx(LEAD, { sessionModes: { getState: () => state, set: async () => ({ ok: true }) } });
		await swarm.command("swarm", "do it", c);
		expect(swarm.sent).toEqual([]);
		expect(swarm.ui.notifications.at(-1)).toEqual({ text: "Exit vibe mode first.", level: "error" });
	});

	test("/swarm off asks before stopping running members", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser"), asked("Store")));
		swarm.agents.set("Parser", { id: "Parser", status: "running" });
		swarm.agents.set("Store", { id: "Store", status: "idle" });
		swarm.jobs.push({ id: "job1", agentId: "Parser", status: "running" });
		const prompts: unknown[] = [];
		swarm.ui.confirm = async (title, body) => {
			prompts.push([title, body]);
			return false;
		};
		await swarm.command("swarm", "off");
		expect(prompts).toEqual([
			["Turn swarm mode off?", "This stops Parser. The posts and the members stay; /swarm brings the room back."],
		]);
		expect(swarm.board()?.closed).toBeUndefined();
		swarm.ui.confirm = async () => true;
		await swarm.command("swarm", "off", swarm.ctx(LEAD, { mode: "tui" }));
		expect(swarm.cancelled).toEqual(["job1"]);
		expect(swarm.board()?.closed).toBeDefined();
		expect(swarm.ui.notifications.at(-1)).toEqual({
			text: "Swarm mode is off. /swarm brings the room back.",
			level: "info",
		});
		expect(swarm.messages.at(-1)?.message).toMatchObject({
			customType: "omp-swarm-rules",
			display: false,
			content:
				"Swarm mode is off. The swarm rules above no longer apply: do not call swarm tools until the user turns it on again.",
		});
	});

	test("/swarm help opens the overlay in the terminal and notifies elsewhere", async () => {
		const swarm = plugin();
		let shown: string | undefined;
		swarm.view.helpView = (text: string, done: () => void) => {
			shown = text;
			done();
			return {};
		};
		swarm.ui.custom = async <T>(factory: unknown) => {
			const { promise, resolve } = Promise.withResolvers<T>();
			(factory as (ui: unknown, theme: unknown, keys: unknown, done: (result: T) => void) => unknown)(
				{},
				{},
				{},
				resolve,
			);
			return promise;
		};
		await swarm.command("swarm", "help", swarm.ctx(LEAD, { mode: "tui" }));
		expect(shown).toContain("# Swarm mode");
		await swarm.command("swarm", "help");
		expect(swarm.ui.notifications.at(-1)?.text).toContain("# Swarm mode");
	});

	test("/swarm-plan asks for the task and stops on escape", async () => {
		const swarm = plugin();
		const state = {
			plan: { status: "inactive" },
			vibe: { status: "inactive" },
			precise: { status: "inactive" },
			goal: { status: "inactive" },
			loop: { status: "inactive" },
		};
		let entered = 0;
		const c = swarm.ctx(LEAD, {
			sessionModes: {
				getState: () => state,
				set: async () => {
					entered++;
					return { ok: true, changed: true, state };
				},
			},
		});
		swarm.ui.input = async () => undefined;
		await swarm.command("swarm-plan", "", c);
		expect(entered).toBe(0);
		expect(swarm.sent).toEqual([]);
		swarm.ui.input = async () => "";
		await swarm.command("swarm-plan", "", c);
		expect(entered).toBe(1);
		expect(swarm.sent.at(-1)).toContain("Plan the work discussed in this conversation.");
	});

	test("plan approval carries an open room to the new session", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.call("swarm_close", { finish: true, review: "x" });
		swarm.agents.set("Parser", { id: "Parser", status: "idle" });
		const oldFile = join(swarm.dir, "main.jsonl");
		const newFile = join(swarm.dir, "new.jsonl");
		const result = await approve(swarm, oldFile, newFile, "s1");
		expect(result).toMatchObject({ message: { customType: "omp-swarm-rules", display: false } });
		const newBoard = boardPath(newFile, "s1");
		expect(readFileSync(newBoard, "utf8")).toContain('"t":"link"');
		expect(readFileSync(newBoard, "utf8")).toContain(swarm.path);
		const opened = await swarm.call("swarm_open", opening(asked("Parser")));
		expect(opened).toContain("Woken with new work: Parser. Do not spawn them again.");
		expect(opened).not.toContain("Rules for running this swarm");
		expect(swarm.board()?.jobs).toHaveLength(2);
	});

	test("plan approval carries a closed room as closed", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.command("swarm", "off");
		const oldFile = join(swarm.dir, "main.jsonl");
		const newFile = join(swarm.dir, "new.jsonl");
		expect(await approve(swarm, oldFile, newFile, "s2")).toBeUndefined();
		expect(swarm.board()?.closed).toBeDefined();
		await swarm.command("swarm", "");
		expect(swarm.board()?.closed).toBeUndefined();
		expect(swarm.board()?.members.map(member => member.name)).toEqual(["Parser"]);
	});

	test("plan approval with no room starts clean", async () => {
		const swarm = plugin();
		const oldFile = join(swarm.dir, "main.jsonl");
		const newFile = join(swarm.dir, "new.jsonl");
		expect(await approve(swarm, oldFile, newFile, "s2")).toBeUndefined();
		expect(existsSync(boardPath(newFile, "s2"))).toBe(false);
		await swarm.command("swarm", "");
		expect(load(boardPath(newFile, "s2"))?.members).toEqual([]);
	});

	test("a plain /new does not carry the room", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		const oldFile = join(swarm.dir, "main.jsonl");
		const newFile = join(swarm.dir, "new.jsonl");
		const c = await switchTo(swarm, newFile, "s2", "new", oldFile);
		const result = await swarm.emit(
			"before_agent_start",
			{ type: "before_agent_start", reason: "prompt", prompt: "hi", systemPrompt: [] },
			c,
		);
		expect(result).toBeUndefined();
		expect(existsSync(boardPath(newFile, "s2"))).toBe(false);
		expect(swarm.board()?.members.map(member => member.name)).toEqual(["Parser"]);
	});

	test("resuming the new session still follows the link", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.call("swarm_close", { finish: true, review: "x" });
		const oldFile = join(swarm.dir, "main.jsonl");
		const newFile = join(swarm.dir, "new.jsonl");
		await approve(swarm, oldFile, newFile, "s1");
		await switchTo(swarm, newFile, "s1", "resume", undefined);
		expect(await swarm.call("swarm_read", {})).toContain("Members:");
		expect(swarm.board()?.members.map(member => member.name)).toEqual(["Parser"]);
		swarm.agents.set("Parser", { id: "Parser", status: "idle" });
		await swarm.call("swarm_open", opening(asked("Parser")));
		expect(swarm.board()?.jobs).toHaveLength(2);
	});

	test("two approvals in a row keep pointing at the same room", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.call("swarm_close", { finish: true, review: "x" });
		const oldFile = join(swarm.dir, "main.jsonl");
		const newFile = join(swarm.dir, "new.jsonl");
		const newFile2 = join(swarm.dir, "new2.jsonl");
		await approve(swarm, oldFile, newFile, "s1");
		await approve(swarm, newFile, newFile2, "s1");
		const link = readFileSync(boardPath(newFile2, "s1"), "utf8");
		expect(link).toContain(swarm.path);
		expect(link).not.toContain(boardPath(newFile, "s1"));
		swarm.agents.set("Parser", { id: "Parser", status: "idle" });
		await swarm.call("swarm_open", opening(asked("Parser")));
		expect(swarm.board()?.jobs).toHaveLength(2);
	});

	test("a missing old board starts a new room without an error", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		const oldFile = join(swarm.dir, "main.jsonl");
		const newFile = join(swarm.dir, "new.jsonl");
		rmSync(swarm.path);
		expect(await approve(swarm, oldFile, newFile, "s2")).toBeUndefined();
		expect(existsSync(boardPath(newFile, "s2"))).toBe(false);
		await swarm.command("swarm", "");
		expect(load(boardPath(newFile, "s2"))?.members).toEqual([]);
	});

	test("an old member can be given new work after approval", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.call("swarm_close", { finish: true, review: "x" });
		swarm.agents.set("Parser", { id: "Parser", status: "idle" });
		const oldFile = join(swarm.dir, "main.jsonl");
		const newFile = join(swarm.dir, "new.jsonl");
		await approve(swarm, oldFile, newFile, "s1");
		const opened = await swarm.call("swarm_open", opening(asked("Parser")));
		expect(opened).toContain("Woken with new work: Parser. Do not spawn them again.");
		swarm.agents.delete("Parser");
		const again = await swarm.call("swarm_open", opening(asked("Parser")));
		expect(again).toContain("- Parser: agent task");
		expect(again).not.toContain("Woken with new work: Parser");
	});

	test("a keep-context approval in the same session does not attach the old room", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		await swarm.call("swarm_close", { finish: true, review: "x" });
		const file = join(swarm.dir, "main.jsonl");
		const approval = [{ type: "mode_change", mode: "none", data: { approvedPlanFilePath: "local://plan.md" } }];
		const c = sessionCtx(swarm, file, "s1", approval);
		swarm.agents.set(LEAD, {
			id: LEAD,
			status: "running",
			session: { sessionFile: file, sessionManager: { getSessionId: () => "s1" } },
		});
		const result = await swarm.emit(
			"before_agent_start",
			{ type: "before_agent_start", reason: "prompt", prompt: "plan", systemPrompt: [] },
			c,
		);
		expect(result).toBeUndefined();
		expect(readFileSync(swarm.path, "utf8")).not.toContain('"t":"link"');
		expect(swarm.board()?.jobs).toHaveLength(1);
	});

	test("a later compact approval in a plain /new session does not attach the old room", async () => {
		const swarm = plugin();
		await swarm.call("swarm_open", opening(asked("Parser")));
		const oldFile = join(swarm.dir, "main.jsonl");
		const newFile = join(swarm.dir, "new.jsonl");
		const c = await switchTo(swarm, newFile, "s2", "new", oldFile);
		expect(
			await swarm.emit(
				"before_agent_start",
				{ type: "before_agent_start", reason: "prompt", prompt: "hi", systemPrompt: [] },
				c,
			),
		).toBeUndefined();
		const approval = [{ type: "mode_change", mode: "none", data: { approvedPlanFilePath: "local://plan.md" } }];
		const c2 = sessionCtx(swarm, newFile, "s2", approval);
		expect(
			await swarm.emit(
				"before_agent_start",
				{ type: "before_agent_start", reason: "prompt", prompt: "plan", systemPrompt: [] },
				c2,
			),
		).toBeUndefined();
		expect(existsSync(boardPath(newFile, "s2"))).toBe(false);
		expect(swarm.board()?.members.map(member => member.name)).toEqual(["Parser"]);
		// A room of its own stays its own.
		await swarm.command("swarm", "", c);
		expect(
			await swarm.emit(
				"before_agent_start",
				{ type: "before_agent_start", reason: "prompt", prompt: "plan", systemPrompt: [] },
				c2,
			),
		).toBeUndefined();
		expect(load(boardPath(newFile, "s2"))?.members).toEqual([]);
	});

	test("completions list the commands", () => {
		const swarm = plugin();
		const completions = swarm.commands.get("swarm")?.getArgumentCompletions?.("") ?? [];
		expect(completions.map(({ value }) => value)).toEqual(["board", "post", "off", "config", "help"]);
	});

	test.each([
		["plan", "Exit plan mode first."],
		["vibe", "Exit vibe mode first."],
	])("bare /swarm in %s mode refuses before opening a room", async (mode, text) => {
		const state = {
			plan: { status: mode === "plan" ? "active" : "inactive" },
			vibe: { status: mode === "vibe" ? "active" : "inactive" },
			precise: { status: "inactive" },
			goal: { status: "inactive" },
			loop: { status: "inactive" },
		};
		const c = (swarm: Swarm) =>
			swarm.ctx(LEAD, { mode: "tui", sessionModes: { getState: () => state, set: async () => ({ ok: true }) } });
		const fresh = plugin();
		await fresh.command("swarm", "", c(fresh));
		expect(fresh.ui.notifications.at(-1)).toEqual({ text, level: "error" });
		expect(existsSync(fresh.path)).toBe(false);
		expect(fresh.messages).toEqual([]);
		const closed = plugin();
		await closed.call("swarm_open", opening(asked("Parser")));
		await closed.command("swarm", "off");
		closed.messages.length = 0;
		const before = readFileSync(closed.path, "utf8");
		await closed.command("swarm", "", c(closed));
		expect(closed.ui.notifications.at(-1)).toEqual({ text, level: "error" });
		expect(readFileSync(closed.path, "utf8")).toBe(before);
		expect(closed.messages).toEqual([]);
		const open = plugin();
		await open.call("swarm_open", opening(asked("Parser")));
		let opened = 0;
		open.setOpenScreen(async () => {
			opened++;
		});
		await open.command("swarm", "", c(open));
		expect(opened).toBe(1);
	});
});

describe("room sessions after a carry-over", () => {
	/** A room in A, approval to B, approval to C; Alpha in A, Beta in B, Gamma in C. */
	const threeSessions = async () => {
		const swarm = plugin();
		const a = join(swarm.dir, "main.jsonl");
		const b = join(swarm.dir, "b.jsonl");
		const c = join(swarm.dir, "c.jsonl");
		touchSession(a);
		await swarm.call("swarm_open", opening(asked("Alpha")));
		await swarm.call("swarm_close", { finish: true, review: "x" });
		transcript(a, "Alpha");
		await approve(swarm, a, b, "s1");
		touchSession(b);
		await swarm.call("swarm_open", opening(asked("Beta")));
		await swarm.call("swarm_close", { finish: true, review: "x" });
		transcript(b, "Beta");
		await approve(swarm, b, c, "s1");
		touchSession(c);
		await swarm.call("swarm_open", opening(asked("Gamma")));
		await swarm.call("swarm_close", { finish: true, review: "x" });
		transcript(c, "Gamma");
		return { swarm, a, b, c };
	};

	test("a member spawned after each approval is woken after a cold resume, newest session first", async () => {
		const { swarm, a, b, c } = await threeSessions();
		coldResume(swarm, c, "s1");
		await swarm.call("swarm_post", { text: "@Gamma hi" });
		expect(swarm.woken.map(({ to }) => to)).toEqual(["Gamma"]);
		expect(swarm.scanned).toEqual([c]);
		coldResume(swarm, c, "s1");
		await swarm.call("swarm_post", { text: "@Beta hi" });
		expect(swarm.woken.map(({ to }) => to)).toEqual(["Gamma", "Beta"]);
		expect(swarm.scanned).toEqual([c, b]);
		coldResume(swarm, c, "s1");
		await swarm.call("swarm_post", { text: "@Alpha hi" });
		expect(swarm.woken.map(({ to }) => to)).toEqual(["Gamma", "Beta", "Alpha"]);
		expect(swarm.scanned).toEqual([c, b, a]);
	});

	test("resuming the old session wakes a member spawned later", async () => {
		const { swarm, a, c } = await threeSessions();
		coldResume(swarm, a, "s1");
		await swarm.call("swarm_post", { text: "@Gamma hi" });
		expect(swarm.woken.map(({ to }) => to)).toEqual(["Gamma"]);
		expect(swarm.scanned).toEqual([a, c]);
	});

	test("a name used in any of the room's sessions is refused", async () => {
		const { swarm, a, b, c } = await threeSessions();
		transcript(a, "GhostA");
		transcript(b, "GhostB");
		transcript(c, "GhostC");
		for (const name of ["GhostA", "GhostB", "GhostC"]) {
			await expect(swarm.call("swarm_open", opening(asked(name)))).rejects.toThrow(
				`${name} is already used in this session`,
			);
		}
	});

	test("a session folder that is gone is skipped", async () => {
		const { swarm, a, b, c } = await threeSessions();
		rmSync(b, { force: true });
		rmSync(b.replace(/\.jsonl$/, ""), { recursive: true, force: true });
		coldResume(swarm, c, "s1");
		await swarm.call("swarm_post", { text: "@Alpha hi" });
		expect(swarm.woken.map(({ to }) => to)).toEqual(["Alpha"]);
		expect(swarm.scanned).toEqual([c, a]);
		await swarm.call("swarm_open", opening(asked("Delta")));
		expect(swarm.board()?.members.map(member => member.name)).toContain("Delta");
	});
});

describe("findInSessions", () => {
	test("scans in order, skips a missing session file, and stops at the first folder that has the agent", async () => {
		const dir = freshDir();
		const files = ["one.jsonl", "gone.jsonl", "two.jsonl", "three.jsonl"].map(name => join(dir, name));
		for (const file of [files[0], files[2], files[3]]) writeFileSync(file, "");
		const scanned: string[] = [];
		const findInSessions = swarmModule.findInSessions;
		expect(typeof findInSessions).toBe("function");
		const found = await findInSessions(
			files,
			() => scanned.includes(files[2]),
			async file => void scanned.push(file),
		);
		expect(found).toBe(true);
		expect(scanned).toEqual([files[0], files[2]]);
	});
});
