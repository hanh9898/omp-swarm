// Agent swarms for omp: /swarm splits a task between named agents that talk on
// one board, /swarm-plan interviews the user first and plans the split.
//
// Tools and hooks run in every agent of a session. Everything they share is in
// the board file (store.ts); only the main session keeps state of its own.

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type * as BoardView from "./board";
import type * as CardsView from "./cards";
import {
	type AgentInfo,
	agentExists,
	bareRole,
	type Config,
	type HostFacts,
	isTaggedAgent,
	loadConfig,
	memberBrief,
	memberLimit,
	planPrompt,
	projectFile,
	type RoleInfo,
	rulesText,
	swarmPrompt,
	usableDuties,
	userFile,
	type Values,
} from "./config";
import { editConfig, saveLesson } from "./config-menu";
import { COMPLETIONS, HELP, NEXT } from "./help";
import {
	activeJob,
	append,
	appendAll,
	type Board,
	type BoardMember,
	boardPath,
	type Entry,
	forgetBoards,
	forgetLink,
	handoversTo,
	hasPosted,
	LEAD,
	linkedBoard,
	load,
	type Member,
	mentions,
	memberState,
	MONITOR,
	pingPong,
	type Post,
	postByUid,
	roomFacts,
	unreadCount,
	USER,
	waitsFor,
} from "./store";

const PLUGIN = "omp-swarm";
const MONITOR_EVERY_MS = 30_000;

type Session = NonNullable<AgentRef["session"]>;
type IrcMessage = Parameters<Session["deliverIrcMessage"]>[0];

interface Question {
	id: string;
	question: string;
}

/** What the plugin takes from omp's internal modules. */
export interface Omp {
	/** The user's and the project's plugin settings, without defaults. */
	stored(cwd: string): Promise<Record<string, unknown>>;
	/** Agent types a member can have; `undefined` when omp cannot list them. */
	agents(cwd: string): Promise<AgentInfo[] | undefined>;
	/** The chat roles omp knows. */
	roles(): Promise<RoleInfo[]>;
	/** Whether a model of this role can run an agent. */
	isChatRole(role: string): Promise<boolean>;
	maxConcurrency(): Promise<number>;
	/** The user's fallback models for a role. */
	fallbacks(role: string): Promise<string[]>;
	/** Whether the project's own configuration may be read. */
	projectTrusted(): Promise<boolean>;
	/**
	 * The agent's live session, revived if it was asleep; `undefined` when omp does not know the agent.
	 * `sessionFiles` are searched in order: the current session first, then the room's other sessions from newest to oldest.
	 */
	wake(id: string, sessionFiles?: readonly string[]): Promise<Session | undefined>;
	/** Scores from 0 to 1 by question id. */
	judge(
		state: { request: string; facts: string[]; answers: { q: string; a: string }[] },
		questions: Question[],
		ctx: ExtensionContext,
		signal: AbortSignal,
	): Promise<Record<string, number>>;
	/** Rewrites a YAML file keeping its comments; `undefined` when omp cannot do it. */
	rewrite(path: string, source: string, target: Record<string, unknown>): Promise<string | undefined>;
}

/**
 * Looks for an agent in the given session files, in order. A session file that
 * is gone is skipped, and the scan stops as soon as the agent is found: omp
 * warns that scanning another root can replace an id that both roots have.
 */
export async function findInSessions(
	files: readonly string[],
	found: () => boolean,
	scan: (file: string) => Promise<void>,
): Promise<boolean> {
	for (const file of files) {
		if (!file || !existsSync(file)) continue;
		await scan(file);
		if (found()) return true;
	}
	return false;
}

/**
 * The internal modules are imported on use, not at the top: they are not part
 * of the extension API, and a static import of a module that moved would stop
 * the whole plugin from loading instead of one feature.
 */
function ompInternals(pi: ExtensionAPI): Omp {
	const settings = pi.pi.settings;
	const orElse = async <T>(fallback: T, read: () => Promise<T>): Promise<T> => {
		try {
			return await read();
		} catch (error) {
			pi.logger.warn("omp-swarm: an omp module is not available", { error: String(error) });
			return fallback;
		}
	};
	const setting = <T>(id: string, fallback: T): Promise<T> =>
		orElse(fallback, async () => {
			const { lookup } = await import("@oh-my-pi/pi-coding-agent/config/registry");
			return (lookup(id)?.get(settings) as T | undefined) ?? fallback;
		});
	return {
		stored: cwd =>
			orElse({}, async () => {
				const { getPluginSettings } = await import("@oh-my-pi/pi-coding-agent/extensibility/plugins");
				return getPluginSettings(PLUGIN, cwd);
			}),
		agents: cwd =>
			orElse<AgentInfo[] | undefined>(undefined, async () => {
				const { discoverAgents } = await import("@oh-my-pi/pi-coding-agent/task/discovery");
				const disabled = await setting<readonly string[]>("task.disabledAgents", []);
				const { agents } = await discoverAgents(cwd);
				return agents.filter(agent => !disabled.includes(agent.name));
			}),
		roles: () => {
			const models = settings.getModelRoles();
			const configured = Object.keys(models).map(id => ({ id, model: models[id], builtIn: false }));
			return orElse(configured, async () => {
				const { getKnownRoleIds, getRoleInfo, MODEL_ROLE_IDS } = await import(
					"@oh-my-pi/pi-coding-agent/config/model-roles"
				);
				const builtIn: readonly string[] = MODEL_ROLE_IDS;
				return getKnownRoleIds(settings)
					.filter(id => getRoleInfo(id, settings).section === "chat")
					.map(id => ({ id, model: models[id], builtIn: builtIn.includes(id) }));
			});
		},
		isChatRole: role =>
			orElse(true, async () => {
				const { getRoleInfo } = await import("@oh-my-pi/pi-coding-agent/config/model-roles");
				return getRoleInfo(role, settings).section === "chat";
			}),
		maxConcurrency: () => setting("task.maxConcurrency", 0),
		fallbacks: async role => (await setting<Record<string, string[]>>("retry.fallbackChains", {}))[role] ?? [],
		projectTrusted: () =>
			orElse(process.env.OMP_UNTRUSTED_PROJECT !== "1", async () => {
				const { isProjectTrusted } = await import("@oh-my-pi/pi-utils");
				return isProjectTrusted();
			}),
		wake: async (id, sessionFiles) => {
			const registry = pi.pi.AgentRegistry.global();
			if (id === LEAD) return registry.get(LEAD)?.session ?? undefined;
			if (!registry.get(id)) {
				// After a resume, omp has not looked at the session's old agents yet.
				const { ensurePersistedRoster } = await import("@oh-my-pi/pi-coding-agent/registry/persisted-agents");
				const files = sessionFiles ?? [registry.get(LEAD)?.session?.sessionFile ?? ""];
				await findInSessions(
					files,
					() => !!registry.get(id),
					file => ensurePersistedRoster(registry, file).then(() => {}),
				);
			}
			if (!registry.get(id)) return undefined;
			const { AgentLifecycleManager } = await import("@oh-my-pi/pi-coding-agent/registry/agent-lifecycle");
			return AgentLifecycleManager.global().ensureLive(id);
		},
		judge: async (state, questions, ctx, signal) => {
			const { resolveJudge } = await import("@oh-my-pi/pi-coding-agent/judgment");
			const judge = resolveJudge({
				settings,
				registry: ctx.modelRegistry,
				sessionModel: ctx.model,
				sessionId: ctx.sessionManager.getSessionId(),
				purpose: "swarm-plan",
			});
			const { answers } = await judge.judge(
				{
					state,
					questions: Object.fromEntries(
						questions.map(({ id, question }) => [
							id,
							{
								type: "noul" as const,
								instructions: `Judging only what is written in the state: ${question}`,
								criteria: {
									true: "The state settles this explicitly, or says it does not apply",
									false:
										"The state is silent, vague, or contradicts itself on this, or only `facts` says it does not apply",
								},
							},
						]),
					),
				},
				{ signal },
			);
			return Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, answer.noul]));
		},
		rewrite: (path, source, target) =>
			orElse<string | undefined>(undefined, async () => {
				const { reconcileYamlConfig } = await import("@oh-my-pi/pi-coding-agent/config/yaml-reconcile");
				return reconcileYamlConfig(path, source, target);
			}),
	};
}

// ─── Tool parameters ────────────────────────────────────────────────────────

const string = (description: string) => ({ type: "string", description });

const OPEN_PARAMS = {
	type: "object",
	properties: {
		title: string("A few words naming the job"),
		task: string("The user's request, word for word"),
		members: {
			type: "array",
			minItems: 1,
			items: {
				type: "object",
				properties: {
					name: string("CamelCase, unique in this session, e.g. Parser. Also the name to spawn it with"),
					group: string("Optional CamelCase name of a group; @Group mentions all of it"),
					duty: string("A duty from the rules, e.g. worker"),
					agent: string("Agent type, only if the user asked for another one than the duty's"),
					role: string("Model role, only if the user asked for another one than the duty's"),
					owns: string("What this member makes or answers: files, questions, exact scope"),
					avoid: string("What it must not touch, and who owns that"),
					done: string("Observable check that tells the work is finished: a command, a test, a rubric"),
					checkedBy: string(
						"Name of the member that checks it; set it for every piece worth checking. Absent: @lead",
					),
					checkout: string("Folder of its own copy, if it has one"),
					after: {
						type: "array",
						items: { type: "string" },
						description:
							"Members whose result this one needs before it can start. Name the verifier when the result must be checked first. Leave out members that are already done",
					},
				},
				required: ["name", "duty", "owns", "avoid", "done"],
			},
		},
	},
	required: ["title", "task", "members"],
};

const CLOSE_PARAMS = {
	type: "object",
	properties: {
		retire: {
			type: "array",
			description: "Members that have nothing left to do or are being replaced",
			items: {
				type: "object",
				properties: { name: { type: "string" }, reason: { type: "string" } },
				required: ["name", "reason"],
			},
		},
		finish: { type: "boolean", description: "Finish the current job: the work is done" },
		review: string("How the job went, judged from the board: whether the request was met, and what cost the most time"),
		lesson: string(
			"One rule for later jobs that would have helped here and will matter again. The user decides whether to keep it. Leave it out when there is none, or when the rules already say it",
		),
	},
};

const AMBIGUITY_PARAMS = {
	type: "object",
	properties: {
		request: string("The user's request, word for word"),
		facts: { type: "array", items: { type: "string" }, description: "What you found in the repository or sources" },
		answers: {
			type: "array",
			items: {
				type: "object",
				properties: { q: { type: "string" }, a: string("The user's own words") },
				required: ["q", "a"],
			},
		},
		extra: {
			type: "array",
			description: "Points only this task has",
			items: {
				type: "object",
				properties: { id: string("Short id, e.g. login"), question: string("A yes/no question: is … stated?") },
				required: ["id", "question"],
			},
		},
		confirmed: {
			type: "array",
			items: { type: "string" },
			description:
				"Ids of points where the user agreed to your own written reading. Use it for a point that is still unclear after asking twice",
		},
	},
	required: ["request", "facts", "answers"],
};

interface OpenMember extends Omit<Member, "agent"> {
	agent?: string;
}
export interface OpenDetails {
	title: string;
	members: Member[];
	again?: string[];
}
export type PostDetails = Pick<Post, "n" | "from" | "to" | "text"> & { outcome?: string };
export interface ReadDetails {
	count: number;
	first?: number;
	last?: number;
	left: number;
}
export interface CloseDetails {
	title: string;
	review?: string;
	lesson?: string;
	ms?: number;
	retired: { name: string; reason: string }[];
	finish: boolean;
}
export interface ClarityDetails {
	settled: number;
	total: number;
	open: { id: string; question: string; score: number }[];
	judged: boolean;
}

const said = <T>(text: string, details?: T) => ({ content: [{ type: "text" as const, text }], details });
const handle = (name: string): string => (name === LEAD ? "@lead" : `@${name}`);
const message = (error: unknown): string =>
	(error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();

/** Asks a yes/no question above any open overlay, such as the session picker. */
async function confirmOverlay(
	ctx: ExtensionContext,
	view: typeof BoardView & typeof CardsView,
	title: string,
	body: string,
): Promise<boolean> {
	if (ctx.mode !== "tui") return ctx.ui.confirm(title, body);
	return ctx.ui.custom<boolean>(
		(_ui, _theme, _keybindings, done) => view.confirmView({ title, body, done }),
		{ overlay: true },
	);
}

/** Why a waiting member cannot be spawned yet, and how to unblock it. */
function blockedReason(name: string, waiting: readonly string[]): string {
	const targets = waiting.join(", ");
	const done = waiting.length === 1 ? `If ${targets} is done already, ask it` : `If ${targets} are done already, ask them`;
	return `Nothing was spawned. Leave out ${name}: it waits for ${targets}. A post tells you when it can start. ${done} to mention @${name}.`;
}

const NAME = /^[A-Z][A-Za-z0-9]{0,31}$/;
/** A name that can be written as a mention: a letter, then letters, digits, `_` or `-`, not ending in `-`. */
const MENTION_NAME = /^[A-Za-z](?:[A-Za-z0-9_-]*[A-Za-z0-9_])?$/;
/** Mentions with a meaning of their own, and folders omp and this plugin keep next to the agents' transcripts. */
const RESERVED = ["main", "lead", "all", "monitor", "swarm", "local", "changes", "blobs", "mcp", "you", "user"];

/** The model and thinking level an agent last ran with, from its transcript. Switches made by a provider fallback do not count. */
export function lastModel(entries: readonly { type: string }[]): { model?: string; level?: string } {
	const models = entries.filter(entry => entry.type === "model_change") as {
		type: string;
		model: string;
		resolvedModelIsFallback?: boolean;
	}[];
	const levels = entries.filter(entry => entry.type === "thinking_level_change") as {
		type: string;
		thinkingLevel?: string | null;
	}[];
	return {
		model: models.findLast(entry => !entry.resolvedModelIsFallback)?.model,
		level: levels.at(-1)?.thinkingLevel ?? undefined,
	};
}

/** Whether the plugin already handed this pair to the coordinator since the coordinator last posted to either. */
function handedToLead(posts: readonly Post[], [a, b]: [string, string]): boolean {
	for (let i = posts.length - 1; i >= 0; i--) {
		const { from, to, text } = posts[i];
		if ((from === LEAD || from === USER) && (to.includes(a) || to.includes(b))) return false;
		if (from === a || from === b) {
			const other = from === a ? b : a;
			if (to.length !== 1 || to[0] !== other) return false;
		}
		if (
			from === MONITOR &&
			to.includes(LEAD) &&
			(text.startsWith(`@lead ${a} and ${b} have exchanged `) ||
				text.startsWith(`@lead ${b} and ${a} have exchanged `))
		) {
			return true;
		}
	}
	return false;
}

export function register(
	pi: ExtensionAPI,
	omp: Omp,
	view: typeof BoardView & typeof CardsView,
	keys: Pick<Values, "boardKey" | "dismissKey">,
): void {
	const registry = () => pi.pi.AgentRegistry.global();

	/** The main session's own file; `/new`, `/resume` and forks change it. */
	function currentSessionFile(): string | undefined {
		const main = registry().get(LEAD);
		return (main?.session ? main.session.sessionFile : main?.sessionFile) ?? undefined;
	}

	/** Asked for on every use: `/new`, `/resume` and forks change the main session's file. */
	function currentPath(): string {
		const main = registry().get(LEAD);
		const session = main?.session;
		return linkedBoard(
			boardPath(session ? session.sessionFile : main?.sessionFile, session?.sessionManager.getSessionId() ?? ""),
		);
	}

	/** The session file a board belongs to: `<session dir>/swarm/board.jsonl` → `<session dir>.jsonl`. */
	function sessionFileOfBoard(path: string): string {
		return `${dirname(dirname(path))}.jsonl`;
	}

	/** Session files of a room: the one that owns its board, then every session that linked to it. */
	function roomSessions(board: string): string[] {
		const files: string[] = [];
		for (const file of [sessionFileOfBoard(board), ...roomFacts(board).sessions]) {
			if (!files.includes(file)) files.push(file);
		}
		return files;
	}

	/** The current session first, then the room's other sessions from newest to oldest. */
	function wakeOrder(): string[] {
		const current = currentSessionFile();
		const files: string[] = current ? [current] : [];
		const room = roomSessions(currentPath());
		for (let i = room.length - 1; i >= 0; i--) {
			if (!files.includes(room[i])) files.push(room[i]);
		}
		return files;
	}

	function openBoard(): Board | undefined {
		const board = load(currentPath());
		return board?.closed ? undefined : board;
	}

	/** Read on every use, so that an edit applies at once. */
	async function readConfig(cwd: string): Promise<Config> {
		currentCwd = cwd;
		const config = await loadConfig(
			cwd,
			pi.pi.getAgentDir(),
			await omp.stored(cwd),
			await omp.projectTrusted(),
		);
		statusLine = config.values.statusLine;
		return config;
	}

	/** Turns swarm mode on: opens a room if there is none, or brings back a closed one. */
	function openRoom(path: string): void {
		const board = load(path);
		if (!board) append(path, { t: "open", ts: Date.now(), title: "Room", task: "" });
		else if (board.closed) append(path, { t: "room", ts: Date.now(), on: true });
	}

	/** Shows a hint about what to do next, in the terminal only. */
	function notifyNext(ctx: ExtensionContext, template: string, path = ""): void {
		if (ctx.mode !== "tui") return;
		ctx.ui
			.notify(template.replace("{key}", keys.boardKey || "/swarm board").replace("{path}", path), "info");
	}

	/** Writes a post as the user, waking whoever it mentions. */
	async function postAsUser(text: string): Promise<{ ok: boolean; text: string }> {
		const path = currentPath();
		const board = openBoard();
		if (!board) return { ok: false, text: "Swarm mode is off. Turn it on with /swarm." };
		if (text.trim() === "") return { ok: false, text: "Write something first." };
		const { postMaxChars } = (await readConfig(mainCtx?.cwd ?? currentCwd)).values;
		if (text.length > postMaxChars) {
			return { ok: false, text: `Too long: ${text.length} of ${postMaxChars} characters.` };
		}
		const { to, unknown, retired } = mentions(text, board.members);
		let body = text;
		if (to.length === 0) {
			if (unknown.length > 0) return { ok: false, text: `No member called @${unknown[0]}.` };
			if (retired.length > 0) return { ok: false, text: `@${retired[0]} is retired.` };
			body = `@lead ${text}`;
		}
		const { post, board: after } = writePost(path, USER, body);
		const outcome = await announce(post, after);
		if (outcome.length === 0 && to.length === 1 && to[0] === USER) outcome.push("Shown to the user.");
		lead.stopped = false;
		refresh();
		return { ok: true, text: [`Posted #${post.n}.`, ...outcome].join(" ") };
	}

	async function hostFacts(cwd: string): Promise<HostFacts> {
		const [agents, roles, maxConcurrency] = await Promise.all([omp.agents(cwd), omp.roles(), omp.maxConcurrency()]);
		return { agents, roles, maxConcurrency };
	}

	/** The caller's name on the board. `posting` makes the coordinator's closed board an error. */
	function author(ctx: ExtensionContext, board: Board | undefined, posting = false): string {
		if (ctx.agent.kind === "main") {
			if (!board || (posting && board.closed)) throw new Error("No open swarm.");
			return LEAD;
		}
		const member = board?.members.find(known => known.name === ctx.agent.id);
		if (!member) throw new Error("You are not a member of the open swarm.");
		if (RESERVED.includes(member.name.toLowerCase())) {
			throw new Error(`"${member.name}" is a reserved name and cannot post.`);
		}
		if (member.retired !== undefined) throw new Error(`You were retired: ${member.retired}. End your turn.`);
		if (board?.closed) throw new Error("The swarm is closed. End your turn.");
		return member.name;
	}

	/** Appends a post and returns it with its number and the names it mentions. */
	function writePost(path: string, from: string, text: string): { post: Post; board: Board } {
		const uid = randomUUID();
		append(path, { t: "post", ts: Date.now(), uid, from, text });
		const board = load(path);
		const post = board && postByUid(board, uid);
		if (!board || !post) throw new Error("The post could not be read back from the board.");
		return { post, board };
	}

	// ─── Waking agents ─────────────────────────────────────────────────────

	async function deliver(from: string, to: string, body: string, sessionFiles?: readonly string[]): Promise<string> {
		let session: Session | undefined;
		try {
			session = await omp.wake(to, sessionFiles ?? wakeOrder());
			if (!session) return "Not started";
			const irc: IrcMessage = { id: randomUUID(), from, to, body, ts: Date.now() };
			// Without a flag omp would also send the woken member's last words back as a private message. A relay
			// interrupts a member's `wait` when it comes from a peer, a broadcast when it comes from its parent.
			if (to !== LEAD) irc[from === LEAD ? "broadcast" : "wakeRelay"] = true;
			return (await session.deliverIrcMessage(irc)) === "woken" ? "Woken" : "Working already";
		} catch (error) {
			if (session) return `Failed (${message(error)})`;
			return `Could not wake (use write agent://${to}; ${message(error)})`;
		}
	}

	/** The message a member receives for a post. */
	function postBody({ n, from, text }: Pick<Post, "n" | "from" | "text">): string {
		const hint =
			from === MONITOR
				? "The plugin wrote this post, not an agent: act on it, but do not answer it."
				: from === USER
					? "The user wrote this post. Answer on the board with swarm_post and mention @You."
					: "Answer on the board with swarm_post. Read earlier posts with swarm_read.";
		return `Board post #${n} from ${handle(from)}: ${text}\n(${hint})`;
	}

	/** Wakes everyone the post mentions; the result says how that went, by outcome. */
	async function announce({ n, from, to, text, unknown, retired }: Post, board: Board): Promise<string[]> {
		const body = postBody({ n, from, text });
		const targets = to.filter(name => name !== USER);
		const files = targets.length > 0 ? wakeOrder() : [];
		const outcomes = await Promise.all(
			targets.map(async name => {
				const member = board.members.find(known => known.name === name && known.retired === undefined);
				const running = registry().get(name)?.status === "running";
				const waiting = member && from !== USER && !running ? waitsFor(board, member) : [];
				if (waiting.length > 0) return { name, how: "Not started", waiting };
				const how = await deliver(from, name, body, files);
				return { name, how, waiting: [] };
			}),
		);
		const lines: string[] = [];
		const byHow = new Map<string, string[]>();
		for (const { name, how, waiting } of outcomes) {
			if (waiting.length > 0) {
				lines.push(`Not started yet: ${name} (waits for ${waiting.join(", ")}; it reads this when it starts).`);
				continue;
			}
			const group = byHow.get(how) ?? [];
			group.push(name === LEAD ? "lead" : name);
			byHow.set(how, group);
		}
		for (const [how, group] of byHow) lines.push(`${how}: ${group.join(", ")}.`);
		if (retired.length > 0) lines.push(`Retired: ${retired.join(", ")} (mention the replacement).`);
		if (unknown.length > 0) lines.push(`Unknown: ${unknown.map(name => `@${name}`).join(", ")}.`);
		if (lines.length === 0 && to.includes(USER)) lines.push("Shown to the user.");
		return lines;
	}

	const monitorPost = async (path: string, text: string): Promise<void> => {
		const { post, board } = writePost(path, MONITOR, text);
		await announce(post, board);
	};

	// ─── The main session ──────────────────────────────────────────────────

	/** Session that already has the coordinator's rules in its conversation. */
	let ruledSession: string | undefined;
	/** Session file a plan approval's new session came from, until its first prompt. */
	let previousSessionFile: string | undefined;
	/** Lesson of the job just finished, waiting for a quiet moment to ask whether to keep it. */
	let pendingLesson: string | undefined;
	const feed = view.createFeed({ path: currentPath, agent: id => registry().get(id) });
	const lead = { stopped: false, sawWork: false, reminded: false };
	let mainCtx: ExtensionContext | undefined;
	let timer: Timer | undefined;
	let screen: AbortController | undefined;
	let statusLine = true;
	let dismissedAt = -1;
	let widgetShown = false;
	let statusShown: string | undefined;
	let seen = 0;
	let currentCwd = process.cwd();

	/** Brings the status line and an open board up to date, and stops the clock when neither needs it. */
	function refresh(): void {
		const ctx = mainCtx;
		if (!ctx) return;
		feed.refresh();
		const board = feed.board();
		const open = board !== undefined && !board.closed;
		if (ctx.mode === "tui") {
			const label = open ? "Swarm" : undefined;
			if (label !== statusShown) {
				statusShown = label;
				ctx.ui.setStatus(PLUGIN, label);
			}
		}
		const show = open && statusLine && board.posts.length !== dismissedAt;
		if (show !== widgetShown && ctx.mode === "tui") {
			widgetShown = show;
			const row = () => view.statusRow({ feed, keys, onOpen: () => showBoard(ctx), onDismiss: dismiss });
			ctx.ui.setWidget(PLUGIN, show ? row : undefined, { placement: "belowEditor" });
		}
		if ((open || screen) && !timer) timer = ctx.setInterval(refresh, view.REFRESH_MS);
		else if (!open && !screen && timer) {
			ctx.clearTimer(timer);
			timer = undefined;
		}
	}

	function dismiss(): void {
		dismissedAt = feed.board()?.posts.length ?? -1;
		refresh();
	}

	async function showBoard(ctx: ExtensionContext): Promise<void> {
		if (screen || ctx.mode !== "tui") return;
		const closing = new AbortController();
		screen = closing;
		try {
			const { lists } = await readConfig(ctx.cwd);
			feed.refresh();
			if (!feed.board()) {
				ctx.ui.notify("No swarm in this session yet. Start one with /swarm <task>.", "info");
				return;
			}
			refresh();
			await view.openScreen(ctx, {
				feed,
				keys: lists.keys,
				boardKey: keys.boardKey,
				signal: closing.signal,
				post: postAsUser,
				seen,
			});
		} catch (error) {
			if (!closing.signal.aborted) throw error;
		} finally {
			if (screen === closing) screen = undefined;
			seen = feed.board()?.posts.length ?? 0;
			refresh();
		}
	}

	/** Reminds the coordinator of a swarm in which nobody works or writes any more. */
	async function monitor(): Promise<void> {
		const ctx = mainCtx;
		const path = currentPath();
		const board = openBoard();
		if (!ctx || !board || !activeJob(board) || lead.reminded || lead.stopped || !ctx.isIdle()) return;
		if (ctx.getAsyncJobSnapshot()?.running.length) return;
		const { quietMinutes } = (await readConfig(ctx.cwd)).values;
		if (quietMinutes === 0 || currentPath() !== path) return;
		const quietSince = Date.now() - quietMinutes * 60_000;
		if ((board.posts.at(-1)?.ts ?? board.openedAt) > quietSince) return;
		const states = board.members.map(member => {
			const waiting = waitsFor(board, member);
			return {
				member,
				waiting,
				state: memberState(
					member,
					registry().get(member.name)?.status,
					hasPosted(board, member.name),
					waiting.length > 0,
				),
			};
		});
		const names = (wanted: string) => states.filter(({ state }) => state === wanted).map(({ member }) => member.name);
		if (names("active").length > 0) return;
		// A resumed session stays quiet until its members work again, unless they were never spawned.
		const forgotten = states.some(({ member, state }) => state === "not started" && member.openedAt < quietSince);
		if (!lead.sawWork && !forgotten) return;
		lead.reminded = true;
		const lists = [
			["Paused", names("paused")],
			["Never started", names("not started")],
		] as const;
		const details = lists.flatMap(([label, who]) => (who.length > 0 ? [`${label}: ${who.join(", ")}.`] : []));
		const waiting = states.filter(({ state }) => state === "waiting");
		if (waiting.length > 0) {
			details.push(
				`Waiting: ${waiting.map(({ member, waiting }) => `${member.name} (for ${waiting.join(", ")})`).join(", ")}.`,
			);
		}
		await monitorPost(
			path,
			[
				`@lead Everyone has been quiet for ${quietMinutes} minutes and the swarm is still open. Finish it, or wake whoever is missing.`,
				...details,
			].join(" "),
		);
	}

	async function startMain(ctx: ExtensionContext): Promise<void> {
		mainCtx = ctx;
		screen?.abort(new Error("The session changed"));
		// A new session starts without widgets, a branch keeps those of the session it left.
		if (ctx.mode === "tui") {
			ctx.ui.setWidget(PLUGIN, undefined);
			ctx.ui.setStatus(PLUGIN, undefined);
		}
		widgetShown = false;
		statusShown = undefined;
		dismissedAt = -1;
		ruledSession = undefined;
		previousSessionFile = undefined;
		pendingLesson = undefined;
		forgetLink();
		forgetBoards();
		Object.assign(lead, { stopped: false, sawWork: false, reminded: false });
		await readConfig(ctx.cwd);
		refresh();
		seen = feed.board()?.posts.length ?? 0;
	}

	/**
	 * Whether a compaction cut a turn in half. The last message decides when it is already
	 * persisted; otherwise the compaction's first kept entry does. A compaction at the end of a
	 * turn still sees the prompt in flight, but an aside there would start a turn nobody asked for.
	 */
	function compactionMidTurn(ctx: ExtensionContext, compaction?: { firstKeptEntryId?: string }): boolean {
		const entries = ctx.sessionManager.getEntries();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role === "assistant") return message.stopReason === "toolUse";
			if (message.role === "toolResult") return true;
			break;
		}
		if (!compaction?.firstKeptEntryId) return false;
		const kept = entries.find(entry => entry.type === "message" && entry.id === compaction.firstKeptEntryId);
		return kept?.type === "message" && kept.message.role === "assistant" && kept.message.stopReason === "toolUse";
	}

	/** Puts the coordinator's rules back into the conversation after a compaction or a rewind. */
	async function restoreRules(ctx: ExtensionContext, compaction?: { firstKeptEntryId?: string }): Promise<void> {
		const session = ctx.sessionManager.getSessionId();
		if (!openBoard()) {
			ruledSession = undefined;
			return;
		}
		const [config, host] = await Promise.all([readConfig(ctx.cwd), hostFacts(ctx.cwd)]);
		const deliverAs = ctx.isIdle() || !compactionMidTurn(ctx, compaction) ? "nextTurn" : "aside";
		pi.sendMessage(
			{
				customType: "omp-swarm-rules",
				content: `Rules for running this swarm:\n\n${rulesText(config, host)}`,
				display: false,
			},
			{ deliverAs },
		);
		ruledSession = session;
	}

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind === "sub") {
			const member = openBoard()?.members.find(known => known.name === ctx.agent.id);
			if (member?.role) await restoreModel(ctx);
			return;
		}
		await startMain(ctx);
		ctx.setInterval(monitor, MONITOR_EVERY_MS);
		const stopListening = registry().onChange(({ ref }) => {
			if (ref.status !== "running" || !feed.board()?.members.some(member => member.name === ref.id)) return;
			lead.sawWork = true;
			lead.reminded = false;
		});
		pi.on("session_shutdown", () => {
			stopListening();
			screen?.abort(new Error("The session ended"));
		});
		if (ctx.mode !== "tui") return;
		for (const setting of ["boardKey", "dismissKey"] as const) {
			const key = keys[setting] as Parameters<ExtensionAPI["getShortcutConflict"]>[0];
			const conflict = key ? pi.getShortcutConflict(key) : undefined;
			if (!conflict) continue;
			const holder =
				conflict.kind === "extension"
					? conflict.extensionPath
					: conflict.kind === "keybinding"
						? conflict.keybindings.join(", ")
						: "omp";
			const instead = setting === "boardKey" ? ", or use /swarm board" : "";
			ctx.ui.notify(`${key} is already used by ${holder}. Change ${setting} in /settings${instead}.`, "warning");
		}
	});
	pi.on("session_before_switch", async (event, ctx) => {
		if (ctx.agent.kind !== "main" || event.reason === "fork" || !ctx.hasUI) return undefined;
		const board = openBoard();
		if (!board) return undefined;
		const current = ctx.sessionManager.getSessionFile();
		if (event.targetSessionFile && current && resolve(event.targetSessionFile) === resolve(current)) return undefined;
		const running = board.members.filter(
			member => member.retired === undefined && registry().get(member.name)?.status === "running",
		);
		if (running.length === 0) return undefined;
		const leave = await confirmOverlay(
			ctx,
			view,
			"The swarm is still working",
			`Leave this session? omp stops ${running.map(({ name }) => name).join(", ")}. The board stays with this session.`,
		);
		return leave ? undefined : { cancel: true };
	});
	pi.on("session_compact", async (event, ctx) => {
		if (ctx.agent.kind === "main") await restoreRules(ctx, event.compactionEntry);
	});
	pi.on("session_clear", async (_event, ctx) => {
		if (ctx.agent.kind === "main") await restoreRules(ctx);
	});
	pi.on("session_switch", async (event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		await startMain(ctx);
		previousSessionFile = event.reason === "new" ? event.previousSessionFile : undefined;
	});
	pi.on("session_branch", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		await startMain(ctx);
		await restoreRules(ctx);
	});
	pi.on("session_tree", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		await startMain(ctx);
		await restoreRules(ctx);
	});
	const approvals = (_event: unknown, ctx: ExtensionContext): void =>
		feed.approvals.set(ctx.getPendingToolApprovals().length);
	pi.on("tool_approval_requested", approvals);
	pi.on("tool_approval_resolved", approvals);

	// ─── Models of members ─────────────────────────────────────────────────

	/**
	 * omp revives an agent on its agent type's model. This puts back the one it
	 * last ran with, which is its role's, or what the user moved it to since.
	 */
	async function restoreModel(ctx: ExtensionContext): Promise<void> {
		const { model, level } = lastModel(ctx.sessionManager.getEntries());
		if (model && model !== `${ctx.model?.provider}/${ctx.model?.id}`) {
			const resolved = ctx.models.resolve(model);
			if (!resolved || !(await pi.setModel(resolved))) return;
		}
		type Level = Parameters<ExtensionAPI["setThinkingLevel"]>[0];
		if (level && level !== pi.getThinkingLevel()) pi.setThinkingLevel(level as Level);
	}

	/** After a plan approval that started a new session, points its board at the old room. */
	async function carryRoom(ctx: ExtensionContext): Promise<{ message: Record<string, unknown> } | undefined> {
		const previous = previousSessionFile;
		previousSessionFile = undefined;
		if (!previous) return undefined;
		const entries = ctx.sessionManager.getEntries() as { type?: string; data?: { approvedPlanFilePath?: unknown } }[];
		if (!entries.some(entry => entry.type === "mode_change" && entry.data?.approvedPlanFilePath)) return undefined;
		const oldBoard = linkedBoard(boardPath(previous, ""));
		if (!existsSync(oldBoard)) return undefined;
		const current = currentSessionFile();
		const raw = boardPath(current, registry().get(LEAD)?.session?.sessionManager.getSessionId() ?? "");
		if (linkedBoard(raw) !== oldBoard) {
			append(raw, { t: "link", ts: Date.now(), path: oldBoard });
			forgetLink(raw);
		}
		// The room remembers every session that links to it, so its agents can be found after a resume.
		if (current && !roomSessions(oldBoard).includes(current)) {
			append(oldBoard, { t: "session", ts: Date.now(), path: current });
		}
		refresh();
		const loaded = load(oldBoard);
		seen = loaded?.posts.length ?? 0;
		if (!loaded || loaded.closed) return undefined;
		const id = ctx.sessionManager.getSessionId();
		if (ruledSession === id) return undefined;
		ruledSession = id;
		const [config, host] = await Promise.all([readConfig(ctx.cwd), hostFacts(ctx.cwd)]);
		return {
			message: {
				customType: "omp-swarm-rules",
				content: `Rules for running this swarm:\n\n${rulesText(config, host)}`,
				display: false,
			},
		};
	}

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.reason !== "prompt") return undefined;
		if (ctx.agent.kind === "main") return carryRoom(ctx);
		if (ctx.agent.parentId !== LEAD || ctx.agent.depth <= 0) return undefined;
		const board = openBoard();
		if (!board) return undefined;
		const id = ctx.agent.id;
		const key = id.toLowerCase();
		if (RESERVED.includes(key) || !MENTION_NAME.test(id)) return undefined;
		if (board.members.some(member => member.name.toLowerCase() === key)) return undefined;
		if (board.members.some(member => member.group?.toLowerCase() === key)) return undefined;
		const prompt = event.prompt.replace(/^Complete assignment thoroughly:[ \t]*\r?\n?/m, "").trim();
		append(currentPath(), {
			t: "member",
			ts: Date.now(),
			name: id,
			duty: "helper",
			agent: ctx.agent.name,
			owns: prompt.slice(0, 300),
			avoid: "Files other members own",
			done: "Its answer to the lead",
			joined: true,
		});
		refresh();
		return {
			message: {
				customType: "omp-swarm-joined",
				content: `You are also in this thread's room as @${id}. Your assignment and the way you report stay as they are. Use swarm_post only when another member must know or do something, and swarm_read to see what they posted.`,
				display: false,
			},
		};
	});

	pi.on("before_subagent_spawn", async (event, ctx) => {
		const board = ctx.agent.kind === "main" ? openBoard() : undefined;
		if (!board || !event.spawnKey) return undefined;
		// omp numbers a name that is taken; the board knows only the name without the number.
		const taken = /^(.+)-\d+$/.exec(event.spawnKey)?.[1];
		if (taken && board.members.some(member => member.name === taken && !member.joined)) {
			return {
				block: true,
				reason: `${taken} is already used in this session. Mention it to wake it, or open a member with another name.`,
			};
		}
		const waitingMember = board.members.find(
			member => member.name === event.spawnKey && member.retired === undefined,
		);
		if (waitingMember && !registry().get(waitingMember.name)) {
			const waiting = waitsFor(board, waitingMember);
			if (waiting.length > 0) {
				return { block: true, reason: blockedReason(waitingMember.name, waiting) };
			}
		}
		const role = board.members.find(
			member => member.name === event.spawnKey && member.retired === undefined,
		)?.role;
		const model = role && pi.pi.settings.getModelRoles()[role];
		if (!model) return undefined;
		// The configured text, not "@role": with an alias omp keeps the agent type's thinking level.
		const models = [...model.split(",").map(part => part.trim()), ...(await omp.fallbacks(role))];
		return { model: models, note: `swarm role @${role}` };
	});

	pi.on("tool_call", async (event, ctx) => {
		if (ctx.agent.kind !== "main") return undefined;
		if (event.toolName !== "eval" && event.toolName !== "task") return undefined;
		const asked = event.input as Record<string, unknown>;
		const code = event.toolName === "eval" && typeof asked.code === "string" ? asked.code : "";
		// eval's agent() reserves the name before before_subagent_spawn runs, so blocking there
		// would leave the member's name taken and the later task would be numbered Release-2.
		if (event.toolName === "eval" && !/\b(?:agent|workpool)\s*\(/.test(code)) return undefined;
		const board = openBoard();
		if (!board) return undefined;
		if (event.toolName === "eval") {
			for (const member of board.members) {
				if (member.retired !== undefined || registry().get(member.name)) continue;
				const waiting = waitsFor(board, member);
				if (waiting.length === 0) continue;
				if (new RegExp(`(?<![A-Za-z0-9])${member.name}(?![A-Za-z0-9])`, "i").test(code)) {
					return { block: true, reason: blockedReason(member.name, waiting) };
				}
			}
			return undefined;
		}
		const items: unknown[] = Array.isArray(asked.tasks) ? asked.tasks : [asked];
		for (const item of items) {
			const name = (item as Record<string, unknown> | undefined)?.name;
			if (typeof name !== "string") continue;
			const member = board.members.find(known => known.name === name && known.retired === undefined);
			if (!member || registry().get(name)) continue;
			const waiting = waitsFor(board, member);
			if (waiting.length > 0) {
				return { block: true, reason: blockedReason(name, waiting) };
			}
		}
		const isMember = (item: unknown): item is Record<string, unknown> => {
			const name = (item as Record<string, unknown> | undefined)?.name;
			return (
				typeof name === "string" &&
				board.members.some(known => known.name === name && known.retired === undefined && !known.joined)
			);
		};
		if (!items.some(isMember)) return undefined;
		const [config, host] = await Promise.all([readConfig(ctx.cwd), hostFacts(ctx.cwd)]);
		const rules = memberBrief(config, host);
		const strip = (item: Record<string, unknown>): Record<string, unknown> => {
			if (!isMember(item)) return item;
			if (!("model" in item) && !("effort" in item) && !("isolated" in item)) return item;
			const { model: _model, effort: _effort, isolated: _isolated, ...rest } = item;
			return rest;
		};
		const batch = Array.isArray(asked.tasks);
		if (batch && items.length > 0 && items.every(isMember)) {
			let changed = false;
			const next: Record<string, unknown> = { ...asked };
			const context = typeof asked.context === "string" ? asked.context : "";
			if (!context.includes(rules)) {
				next.context = context === "" ? rules : `${rules}\n\n${context}`;
				changed = true;
			}
			if (asked.wake === undefined) {
				next.wake = "all";
				changed = true;
			}
			const old = asked.tasks as unknown[];
			const tasks = old.map(item => strip(item as Record<string, unknown>));
			if (tasks.some((item, i) => item !== old[i])) {
				next.tasks = tasks;
				changed = true;
			}
			return changed ? { input: next } : undefined;
		}
		const rewrite = (item: unknown): unknown => {
			if (!isMember(item)) return item;
			let next = strip(item);
			const task = next.task;
			if (typeof task === "string" && !task.includes(rules)) {
				next = { ...next, task: `${rules}\n\n${task}` };
			}
			return next;
		};
		if (batch) {
			const old = asked.tasks as unknown[];
			const tasks = old.map(rewrite);
			return tasks.some((item, i) => item !== old[i]) ? { input: { ...asked, tasks } } : undefined;
		}
		const next = rewrite(asked);
		return next !== asked ? { input: next as Record<string, unknown> } : undefined;
	});

	// ─── Provider errors ───────────────────────────────────────────────────

	/** Asks whether to keep the lesson of a finished job, once the reply has been shown. */
	async function keepLesson(ctx: ExtensionContext, lesson: string): Promise<void> {
		const userPath = userFile(pi.pi.getAgentDir());
		const projectPath = projectFile(ctx.cwd);
		const choices = ["Do not keep", "For every project"];
		if (await omp.projectTrusted()) choices.push("For this project (.omp/swarm.yml)");
		const choice = await ctx.ui.select(`Keep this for later jobs?\n${lesson}`, choices);
		if (choice === undefined || choice === "Do not keep") return;
		const path = choice === "For every project" ? userPath : choice === "For this project (.omp/swarm.yml)" ? projectPath : undefined;
		if (path === undefined) return;
		const failure = await saveLesson(path, lesson, (file, source, target) => omp.rewrite(file, source, target));
		if (failure === undefined) {
			ruledSession = undefined;
			ctx.ui.notify(`Kept in ${path}. Delete it there when it no longer helps.`, "info");
		} else {
			ctx.ui.notify(`The lesson was not kept: ${failure}. It stays on the board.`, "warning");
		}
	}

	pi.on("agent_end", async (event, ctx) => {
		if (event.willContinue) return;
		const last = event.messages.at(-1);
		const stop = last?.role === "assistant" ? last : undefined;
		if (ctx.agent.kind === "main") {
			lead.stopped = stop?.stopReason === "aborted";
			if (pendingLesson !== undefined) {
				if (ctx.mode === "tui" && ctx.ui.getEditorText() === "") {
					const lesson = pendingLesson;
					pendingLesson = undefined;
					void keepLesson(ctx, lesson);
				} else if (ctx.mode !== "tui") {
					pendingLesson = undefined;
				}
			}
			return;
		}
		if (stop?.stopReason !== "error") return;
		const member = openBoard()?.members.find(known => known.name === ctx.agent.id && known.retired === undefined);
		if (!member) return;
		const reason = message(stop.errorMessage ?? "provider error").slice(0, 300);
		const path = currentPath();
		append(path, { t: "state", ts: Date.now(), name: member.name, paused: reason });
		// In code quotes: an error text must not mention anyone.
		await monitorPost(
			path,
			`@lead ${member.name} paused: \`${reason.replaceAll("`", "'")}\`. Mention it to retry, or replace it.`,
		);
	});

	pi.on("agent_start", (_event, ctx) => {
		if (ctx.agent.kind === "main") return;
		const member = openBoard()?.members.find(known => known.name === ctx.agent.id);
		if (member?.paused !== undefined) append(currentPath(), { t: "state", ts: Date.now(), name: member.name });
	});

	// ─── Tools ─────────────────────────────────────────────────────────────

	/** Checks new members against the board, the session and the configuration; an empty `errors` means they can join. */
	async function admit(asked: OpenMember[], board: Board | undefined, path: string, config: Config, host: HostFacts) {
		const duties = Object.fromEntries(usableDuties(config.lists, host.agents));
		const errors: string[] = [];
		const notes: string[] = [];
		const members: Member[] = [];

		const taken = new Set([
			...roomFacts(path).names,
			...registry()
				.list()
				.map(ref => ref.id.toLowerCase()),
		]);
		const transcripts = await Promise.all(
			roomSessions(path).map(file => readdir(file.replace(/\.jsonl$/, "")).catch(() => [] as string[])),
		);
		for (const names of transcripts) {
			for (const name of names) {
				if (name.endsWith(".jsonl")) taken.add(name.slice(0, -6).toLowerCase());
			}
		}
		const active = board?.members.filter(member => member.retired === undefined) ?? [];
		const activeByName = new Map(active.map(member => [member.name.toLowerCase(), member]));
		const names = new Map([...active, ...asked].map(member => [member.name.toLowerCase(), member.name]));
		const memberNames = new Set([...(board?.members ?? []), ...asked].map(member => member.name.toLowerCase()));
		const groups = new Set(active.map(member => member.group?.toLowerCase()));
		const again: string[] = [];
		const chatRoles = new Map<string, boolean>();
		const rolesToCheck = new Set<string>();
		for (const { name, duty: dutyName, agent: askedAgent, role: askedRole } of asked) {
			if (activeByName.has(name.toLowerCase())) continue;
			const duty = duties[dutyName];
			const agent = askedAgent ?? duty?.agent ?? "";
			const role = askedRole !== undefined ? bareRole(askedRole) : askedAgent !== undefined ? undefined : duty?.role;
			if (role && !isTaggedAgent(agent)) rolesToCheck.add(role);
		}
		if (rolesToCheck.size > 0) {
			const roles = [...rolesToCheck];
			const checked = await Promise.all(roles.map(role => omp.isChatRole(role)));
			for (let i = 0; i < roles.length; i++) chatRoles.set(roles[i], checked[i]);
		}

		for (const { name, group, checkedBy, after: askedAfter, ...rest } of asked) {
			const key = name.toLowerCase();
			const existing = activeByName.get(key);
			if (!NAME.test(name) || RESERVED.includes(key)) {
				errors.push(`"${name}" cannot be a name: use CamelCase letters and digits, and none of omp's own names.`);
			} else if (members.some(member => member.name.toLowerCase() === key)) {
				errors.push(`${name} is in the list twice.`);
			} else if (existing) {
				if (existing.duty !== rest.duty) {
					if (!existing.joined) {
						errors.push(
							`${existing.name} is a ${existing.duty} in this room; give it ${existing.duty} work, or open a member with another name.`,
						);
					} else if (!duties[rest.duty]) {
						errors.push(`${name}: no duty "${rest.duty}". Duties: ${Object.keys(duties).join(", ")}.`);
					}
				}
			} else if (taken.has(key)) errors.push(`${name} is already used in this session; pick another name.`);
			else if (groups.has(key)) errors.push(`${name} is a group; a member needs a name of its own.`);
			if (group !== undefined) {
				const groupKey = group.toLowerCase();
				if (!NAME.test(group) || RESERVED.includes(groupKey)) errors.push(`"${group}" cannot be a group name.`);
				else if (memberNames.has(groupKey)) errors.push(`${group} is a member; a group needs a name of its own.`);
			}

			const checker = checkedBy?.replace(/^@/, "").toLowerCase();
			const checks = checker && checker !== "lead" && checker !== LEAD.toLowerCase() ? names.get(checker) : undefined;
			if (checker && checker !== "lead" && checker !== LEAD.toLowerCase() && (!checks || checks === name)) {
				errors.push(`${name}: checkedBy must name another member, not "${checkedBy}".`);
			}

			const after: string[] = [];
			for (const raw of Array.isArray(askedAfter) ? askedAfter : []) {
				const written = String(raw);
				const named = names.get(written.replace(/^@/, "").toLowerCase());
				if (!named || named === name) {
					errors.push(`${name}: after must name other members, not "${written}".`);
				} else if (!after.includes(named)) after.push(named);
			}

			if (existing) {
				again.push(existing.name);
				members.push({
					...rest,
					name: existing.name,
					agent: existing.agent,
					role: existing.role,
					group: group ?? existing.group,
					checkedBy: checks,
					...(after.length > 0 ? { after } : {}),
				});
				continue;
			}

			const duty = duties[rest.duty];
			if (!duty) errors.push(`${name}: no duty "${rest.duty}". Duties: ${Object.keys(duties).join(", ")}.`);
			// An agent type the user picked keeps its own model: the duty's role would replace it.
			const agent = rest.agent ?? duty?.agent ?? "";
			const role = rest.role !== undefined ? bareRole(rest.role) : rest.agent !== undefined ? undefined : duty?.role;
			if (duty && !agentExists(agent, host.agents)) {
				errors.push(`${name}: no agent "${agent}". Agents: ${host.agents?.map(known => known.name).join(", ")}.`);
			}
			if (role && isTaggedAgent(agent)) {
				errors.push(`${name}: ${agent} already is a model the user picked; leave out role.`);
			} else if (role && !chatRoles.get(role)) {
				errors.push(`${name}: @${role} is not a chat role; no member can run on it.`);
			} else if (role && !pi.pi.settings.getModelRoles()[role]) {
				notes.push(`@${role} is not configured: ${name} runs on the default model of agent "${agent}".`);
			}
			members.push({ ...rest, name, agent, role, group, checkedBy: checks, ...(after.length > 0 ? { after } : {}) });
		}

		const afterOf = new Map<string, string[]>();
		for (const member of [...active, ...members]) {
			if (member.after?.length) afterOf.set(member.name, member.after);
		}
		const cycles: string[][] = [];
		const mark = new Map<string, "visiting" | "done">();
		const chain: string[] = [];
		const visit = (node: string): void => {
			const state = mark.get(node);
			if (state === "visiting") {
				cycles.push([...chain.slice(chain.indexOf(node)), node]);
				return;
			}
			if (state === "done") return;
			mark.set(node, "visiting");
			chain.push(node);
			for (const next of afterOf.get(node) ?? []) visit(next);
			chain.pop();
			mark.set(node, "done");
		};
		for (const member of [...active, ...members]) visit(member.name);
		for (const cycle of cycles) {
			const first = cycle.find(name => members.some(member => member.name === name)) ?? cycle[0];
			errors.push(`${first}: after goes in a circle (${cycle.join(" → ")}).`);
		}

		const limit = memberLimit(config.values, host.maxConcurrency);
		const counted = active.filter(member => !member.joined).length;
		const fresh = new Set(asked.map(member => member.name.toLowerCase()).filter(key => !activeByName.has(key))).size;
		if (limit > 0 && counted + fresh > limit) {
			errors.push(`${counted + fresh} members, and the limit is ${limit}. Use fewer, or retire members that are done.`);
		}
		return { members, errors, notes, host, again };
	}

	pi.registerTool({
		name: "swarm_open",
		label: "Open swarm",
		description:
			"Open the swarm's board, or give work on the open one: writes each member's brief as a post. A member already in the room gets new work by its old name and duty, and is woken instead of spawned again. Only the coordinator (main agent) can call it, before spawning new members with `task`.",
		parameters: OPEN_PARAMS,
		approval: "read",
		loadMode: "essential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { title, task, members: asked } = params as { title: string; task: string; members: OpenMember[] };
			if (ctx.agent.kind !== "main") throw new Error("Only the coordinator can open a swarm.");
			const path = currentPath();
			const existing = load(path);
			const [config, host] = await Promise.all([readConfig(ctx.cwd), hostFacts(ctx.cwd)]);
			const { members, errors, notes, again } = await admit(asked, existing, path, config, host);
			if (errors.length > 0) throw new Error(`Nothing was written:\n${errors.map(line => `- ${line}`).join("\n")}`);
			const ts = Date.now();
			const entries: Entry[] = [];
			// Read again after the awaits above: another open, or a room turned off meanwhile, changes what to write.
			const current = load(path);
			if (!current) entries.push({ t: "open", ts, title: "Room", task: "" });
			else if (current.closed) entries.push({ t: "room", ts, on: true });
			if (!current || !activeJob(current)) entries.push({ t: "job", ts, title, task });
			// All members first: a brief mentions members that come later in the list.
			for (const member of members) entries.push({ t: "member", ts, ...member });
			const activeAfter = new Map<string, Member>();
			for (const known of current?.members ?? []) {
				if (known.retired === undefined) activeAfter.set(known.name, known);
			}
			for (const member of members) activeAfter.set(member.name, member);
			const checkers = new Map<string, string[]>();
			for (const member of activeAfter.values()) {
				if (!member.checkedBy) continue;
				const list = checkers.get(member.checkedBy) ?? [];
				list.push(member.name);
				checkers.set(member.checkedBy, list);
			}
			const waiters = new Map<string, string[]>();
			for (const member of members) {
				for (const target of member.after ?? []) {
					const list = waiters.get(target) ?? [];
					list.push(member.name);
					waiters.set(target, list);
				}
			}
			const briefUids = new Map<string, string>();
			for (const { name, owns, avoid, done, checkout, checkedBy, after } of members) {
				const lines = [`@${name} You own: ${owns}`, `Do not touch: ${avoid}`, `Done when: ${done}`];
				if (checkout) lines.push(`Work in: ${checkout}`);
				lines.push(`When done, mention: @${checkedBy ?? "lead"}`);
				if (after?.length) lines.push(`You start after: ${after.join(", ")}.`);
				const waiting = waiters.get(name);
				if (waiting?.length) {
					lines.push(
						`Waiting for you: ${waiting.join(", ")}. Mention it as soon as what it needs is ready, not before: that starts it.`,
					);
				}
				const checking = checkers.get(name);
				if (checking?.length) {
					lines.push(
						`You check: ${checking.join(", ")}. Each one mentions you when it is done; until then, end your turn. Run the check yourself and send problems to the author. When all have passed, run everything once and mention @lead.`,
					);
				}
				const uid = randomUUID();
				entries.push({ t: "post", ts: Date.now(), uid, from: LEAD, text: lines.join("\n") });
				briefUids.set(name, uid);
			}
			appendAll(path, entries);
			const openedBoard = load(path);
			const last = openedBoard?.posts.length ?? 0;
			const first = last - members.length + 1;
			const againSet = new Set(again);
			const wokenAgain: string[] = [];
			const unstartedAgain: string[] = [];
			const failedAgain: string[] = [];
			const waitingAgain: { name: string; waits: string[]; exists: boolean }[] = [];
			const toWake: { name: string; post: Post }[] = [];
			for (const name of again) {
				const member = openedBoard?.members.find(known => known.name === name);
				if (!openedBoard || !member) continue;
				const waits = waitsFor(openedBoard, member);
				if (waits.length > 0) {
					waitingAgain.push({ name, waits, exists: registry().get(name) !== undefined });
					continue;
				}
				const uid = briefUids.get(name);
				const post = uid && postByUid(openedBoard, uid);
				if (!post) continue;
				toWake.push({ name, post });
			}
			const files = toWake.length > 0 ? wakeOrder() : [];
			const hows = await Promise.all(
				toWake.map(({ name, post }) => deliver(LEAD, name, postBody(post), files)),
			);
			for (let i = 0; i < toWake.length; i++) {
				const name = toWake[i].name;
				const how = hows[i];
				if (how === "Woken" || how === "Working already") wokenAgain.push(name);
				else if (how === "Not started") unstartedAgain.push(name);
				else failedAgain.push(`${how}: ${name}.`);
			}
			const openedNames = new Set(members.map(member => member.name));
			const existingWaiters = new Map<string, string[]>();
			for (const member of members) {
				for (const target of member.after ?? []) {
					if (openedNames.has(target)) continue;
					const list = existingWaiters.get(target) ?? [];
					list.push(member.name);
					existingWaiters.set(target, list);
				}
			}
			if (existingWaiters.size > 0) {
				const uids: string[] = [];
				const notices: Entry[] = [];
				for (const [target, list] of existingWaiters) {
					const uid = randomUUID();
					uids.push(uid);
					notices.push({
						t: "post",
						ts: Date.now(),
						uid,
						from: LEAD,
						text: `@${target} ${list.join(", ")} ${list.length === 1 ? "waits" : "wait"} for you. Mention it as soon as what it needs is ready, not before: that starts it.`,
					});
				}
				appendAll(path, notices);
				const after = load(path);
				if (!after) throw new Error("The post could not be read back from the board.");
				const posts = uids.map(uid => {
					const post = postByUid(after, uid);
					if (!post) throw new Error("The post could not be read back from the board.");
					return post;
				});
				await Promise.all(posts.map(post => announce(post, after)));
			}
			Object.assign(lead, { stopped: false, reminded: false });
			refresh();

			const fresh = members.filter(member => !againSet.has(member.name));
			const openedMembers = new Map((openedBoard?.members ?? []).map(member => [member.name, member]));
			const waitingFor = new Map(
				fresh.map(member => {
					const known = openedMembers.get(member.name);
					return [member.name, openedBoard && known ? waitsFor(openedBoard, known) : []] as const;
				}),
			);
			const ready = fresh.filter(member => (waitingFor.get(member.name) ?? []).length === 0);
			const waiting = fresh.filter(member => (waitingFor.get(member.name) ?? []).length > 0);
			const spawnable = [
				...ready.map(({ name, agent, role }) => ({ name, agent, role })),
				...unstartedAgain.map(name => {
					const member = openedMembers.get(name);
					return { name, agent: member?.agent ?? "", role: member?.role };
				}),
			];
			const lines = [`Posted ${members.length === 1 ? `brief #${last}` : `briefs #${first} to #${last}`}.`];
			if (spawnable.length > 0) {
				lines[0] +=
					" Now spawn them with the task tool, using these exact names and agent types. The board has their briefs and the plugin adds the member rules, so a task only has to point to the board.";
				lines.push(
					...spawnable.map(({ name, agent, role }) => `- ${name}: agent ${agent}${role ? ` (@${role}, set for you)` : ""}`),
				);
			}
			if (waiting.length > 0) {
				lines.push("Do not spawn these yet. A post tells you when each one can start:");
				lines.push(
					...waiting.map(
						({ name, agent, role }) =>
							`- ${name}: agent ${agent}${role ? ` (@${role}, set for you)` : ""}, after ${(waitingFor.get(name) ?? []).join(", ")}`,
					),
				);
			}
			if (waitingAgain.length > 0) {
				lines.push("Already in the room, waiting:");
				lines.push(
					...waitingAgain.map(({ name, waits, exists }) =>
						exists
							? `- ${name}: waits for ${waits.join(", ")}; it will be woken when they hand over. Do not spawn it again.`
							: `- ${name}: waits for ${waits.join(", ")}; spawn it after they hand over.`,
					),
				);
			}
			for (const name of wokenAgain) lines.push(`Woken with new work: ${name}. Do not spawn them again.`);
			lines.push(...failedAgain);
			lines.push(...notes);
			const session = ctx.sessionManager.getSessionId();
			if (ruledSession !== session) {
				ruledSession = session;
				lines.push("", "Rules for running this swarm:", "", rulesText(config, host));
			}
			return said<OpenDetails>(lines.join("\n"), {
				title: openedBoard?.title ?? title,
				members,
				...(again.length > 0 ? { again } : {}),
			});
		},
		renderResult: ({ content, details }, { expanded }) =>
			details
				? view.openedView(details as OpenDetails, () => mainCtx && showBoard(mainCtx), expanded)
				: view.answerView(content),
	});

	pi.registerTool({
		name: "swarm_post",
		label: "Post to the board",
		description:
			"Write a post on the swarm's board. Whoever it mentions (@Name, @Group, @lead, @You, @all) is woken with it; without a mention nobody is. @You is the user: a member mentions @You only to answer.",
		parameters: { type: "object", properties: { text: string("Markdown") }, required: ["text"] },
		approval: "read",
		loadMode: "essential",
		// The result is drawn in place of the call. omp's own tools use this flag; the type leaves it out.
		...{ mergeCallAndResult: true },
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { text } = params as { text: string };
			const path = currentPath();
			const from = author(ctx, load(path), true);
			const { postMaxChars, pingPongLimit } = (await readConfig(ctx.cwd)).values;
			if (text.length > postMaxChars) {
				throw new Error("Post too long: put details in a file and post its path.");
			}
			const { post, board } = writePost(path, from, text);
			const startable: BoardMember[] = [];
			for (const member of board.members) {
				if (member.retired !== undefined || registry().get(member.name)) continue;
				if (waitsFor(board, member, post.n - 1).length === 0) continue;
				if (waitsFor(board, member, post.n).length > 0) continue;
				startable.push(member);
			}
			if (startable.length > 0) {
				const ts = Date.now();
				const uids = startable.map(() => randomUUID());
				appendAll(
					path,
					startable.map((member, i) => ({
						t: "post" as const,
						ts,
						uid: uids[i],
						from: MONITOR,
						text: `@lead ${member.name} can start: everyone it waits for has handed over. Spawn it now with task (agent ${member.agent}).`,
					})),
				);
				const after = load(path);
				if (!after) throw new Error("The post could not be read back from the board.");
				for (const uid of uids) {
					const notice = postByUid(after, uid);
					if (!notice) throw new Error("The post could not be read back from the board.");
					await announce(notice, after);
				}
			}
			const pair = pingPong(board.posts, pingPongLimit);
			let outcome: string[];
			if (pair) {
				const [a, b] = pair;
				if (!handedToLead(board.posts, pair)) {
					await monitorPost(path, `@lead ${a} and ${b} have exchanged ${pingPongLimit} posts; decide.`);
				}
				outcome = [`${b} was not woken: you two have exchanged ${pingPongLimit} posts, so @lead decides. End your turn.`];
			} else outcome = await announce(post, board);
			if (from === LEAD) refresh();
			const summary = outcome.length > 0 ? outcome.join(" ") : "Nobody was mentioned, so nobody was woken.";
			return said<PostDetails>(`Post #${post.n}. ${summary}`, {
				n: post.n,
				from,
				to: post.to,
				text,
				outcome: summary,
			});
		},
		renderCall: args => view.postView({ from: undefined, to: [], text: (args as { text?: string }).text ?? "" }, false),
		renderResult: ({ content, details }, { expanded }) =>
			details ? view.postView(details as PostDetails, expanded) : view.answerView(content),
	});

	pi.registerTool({
		name: "swarm_read",
		label: "Read the board",
		description:
			"Read the swarm's board: the posts you have not read yet, oldest first, and what every member is doing. `since` or `from` looks back without moving your place.",
		parameters: {
			type: "object",
			properties: {
				since: { type: "number", description: "Posts after this number, read or not" },
				from: string("Only posts by this member"),
			},
		},
		approval: "read",
		loadMode: "essential",
		// The result is drawn in place of the call. omp's own tools use this flag; the type leaves it out.
		...{ mergeCallAndResult: true },
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { since, from } = params as { since?: number; from?: string };
			const path = currentPath();
			const board = load(path);
			// The coordinator may look back at a board it has closed.
			const me = author(ctx, board);
			if (!board) throw new Error("No open swarm.");
			const writer = from?.replace(/^@/, "").toLowerCase();
			const read = Object.hasOwn(board.reads, me) ? board.reads[me] : undefined;
			const after = since ?? (from === undefined ? (read ?? 0) : 0);
			const moved = since === undefined && from === undefined;
			const { readMaxChars } = (await readConfig(ctx.cwd)).values;
			const shown: string[] = [];
			let size = 0;
			let first: number | undefined;
			let last = 0;
			let total: number;
			const blockOf = (post: Post) =>
				`#${post.n} ${handle(post.from)}${post.to.length > 0 ? ` → ${post.to.map(handle).join(", ")}` : ""}\n${post.text}`;
			if (moved) {
				const member = board.members.findLast(known => known.name === me);
				const start = Math.max(0, Math.floor(read ?? member?.since ?? 0));
				total = unreadCount(board, me);
				for (let i = start; i < board.posts.length; i++) {
					const post = board.posts[i];
					if (post.from === me) continue;
					const block = blockOf(post);
					if (shown.length > 0 && size + block.length > readMaxChars) break;
					if (shown.length === 0) first = post.n;
					shown.push(block);
					size += block.length;
					last = post.n;
				}
				if (last > (read ?? 0)) append(path, { t: "read", ts: Date.now(), name: me, n: last });
			} else {
				const writerName = writer === "lead" ? LEAD.toLowerCase() : writer;
				const wanted: Post[] = [];
				const start = Math.max(0, Math.min(board.posts.length, Math.floor(after)));
				for (let i = start; i < board.posts.length; i++) {
					const post = board.posts[i];
					if (post.n <= after) continue;
					if (writerName !== undefined && post.from.toLowerCase() !== writerName) continue;
					wanted.push(post);
				}
				total = wanted.length;
				for (const post of wanted) {
					const block = blockOf(post);
					if (shown.length > 0 && size + block.length > readMaxChars) break;
					if (shown.length === 0) first = post.n;
					shown.push(block);
					size += block.length;
					last = post.n;
				}
			}
			const left = total - shown.length;

			const lines: string[] = [];
			const floor = Math.max(read ?? 0, last);
			let brief: Post | undefined;
			if (MENTION_NAME.test(me)) {
				// A brief starts with `@me `, so `namesIn` sees `me` and the handover index holds its number.
				const list = handoversTo(board, LEAD, me);
				for (let i = list.length - 1; i >= 0; i--) {
					const n = list[i];
					if (n <= floor) break;
					const post = board.posts[n - 1];
					if (post.text.startsWith(`@${me} You own:`)) {
						brief = post;
						break;
					}
				}
			} else {
				// A name with `.` or letters outside ASCII never matches `namesIn`; scan as before.
				for (let i = board.posts.length - 1; i >= 0; i--) {
					const post = board.posts[i];
					if (post.n <= floor) break;
					if (post.from === LEAD && post.text.startsWith(`@${me} You own:`)) {
						brief = post;
						break;
					}
				}
			}
			if (brief) lines.push(`Your assignment, #${brief.n}:\n${brief.text}`);
			lines.push(...(shown.length > 0 ? shown : ["No unread posts."]));
			if (left > 0) lines.push(`${left} more post(s): call swarm_read again${moved ? "" : ` with since: ${last}`}.`);
			const members = board.members.map(member => {
				const about = [
					member.duty,
					member.group && `group ${member.group}`,
					member.role && `@${member.role}`,
					member.checkedBy && `checked by @${member.checkedBy}`,
				].filter(Boolean);
				const waiting = waitsFor(board, member);
				const state = memberState(
					member,
					registry().get(member.name)?.status,
					hasPosted(board, member.name),
					waiting.length > 0,
				);
				const label = state === "waiting" ? `waiting for ${waiting.join(", ")}` : state;
				return `- @${member.name} (${about.join(", ")}): ${label}`;
			});
			const details: ReadDetails = {
				count: shown.length,
				first,
				last: shown.length > 0 ? last : undefined,
				left,
			};
			return said<ReadDetails>([...lines, `Members:\n${members.join("\n")}`].join("\n\n"), details);
		},
		renderCall: () => view.answerView([{ type: "text", text: "Read the board" }]),
		renderResult: ({ content, details }, { expanded }) =>
			details ? view.readView(details as ReadDetails, content, expanded) : view.answerView(content),
	});

	pi.registerTool({
		name: "swarm_close",
		label: "Close swarm",
		description:
			"Finish the current job (`finish`), or retire members (`retire`). Retiring stops a member, so keep it for one that is stuck or that no later job needs: a sleeping member costs nothing. Its replacement needs a new name. Only the coordinator (main agent) can call it.",
		parameters: CLOSE_PARAMS,
		approval: "read",
		loadMode: "essential",
		// The result is drawn in place of the call. omp's own tools use this flag; the type leaves it out.
		...{ mergeCallAndResult: true },
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const { retire = [], finish, review, lesson } = params as {
				retire?: { name: string; reason: string }[];
				finish?: boolean;
				review?: string;
				lesson?: string;
			};
			if (ctx.agent.kind !== "main") throw new Error("Only the coordinator can close a swarm.");
			const path = currentPath();
			const loaded = load(path);
			if (!loaded) throw new Error("No open swarm.");
			const board = loaded.closed && finish ? undefined : loaded;
			if (!board) throw new Error("No open swarm.");
			if (retire.length === 0 && !finish) throw new Error("Pass `retire`, `finish: true`, or both.");
			const job = activeJob(board);
			if (finish && !job) throw new Error("No job is running.");
			const members = retire.map(({ name, reason }) => {
				const wanted = name.replace(/^@/, "").toLowerCase();
				const member = board.members.find(known => known.name.toLowerCase() === wanted && known.retired === undefined);
				if (!member) throw new Error(`Nothing was written: ${name} is not a member, or is retired already.`);
				return { name: member.name, reason };
			});
			const { retro } = (await readConfig(ctx.cwd)).values;
			if (finish && retro && !review?.trim()) {
				throw new Error("Nothing was written: say in `review` how the job went.");
			}
			const lessonLine = lesson?.replace(/\s+/g, " ").trim() || undefined;

			const ts = Date.now();
			const closing: Entry[] = members.map(({ name, reason }) => ({ t: "retire", ts, name, reason }));
			if (finish) closing.push({ t: "done", ts, review, ...(lessonLine !== undefined ? { lesson: lessonLine } : {}) });
			appendAll(path, closing);
			if (finish && lessonLine !== undefined) pendingLesson = lessonLine;
			stopJobs(
				ctx,
				members.map(({ name }) => name),
			);
			refresh();
			const lines = members.length > 0 ? [`Retired: ${members.map(({ name }) => name).join(", ")}.`] : [];
			if (!finish && !board.closed && members.length > 0) {
				const after = load(path);
				if (after) {
					const ready = after.members.filter(
						member =>
							member.retired === undefined &&
							waitsFor(board, member).length > 0 &&
							waitsFor(after, member).length === 0,
					);
					const files = ready.length > 0 ? wakeOrder() : [];
					const hows = await Promise.all(
						ready.map(member =>
							registry().get(member.name)
								? deliver(LEAD, member.name, "Everyone you waited for has handed over. Start your work.", files)
								: Promise.resolve(undefined),
						),
					);
					for (let i = 0; i < ready.length; i++) {
						const name = ready[i].name;
						const how = hows[i];
						if (how === undefined) lines.push(`Can start now: ${name}. Spawn it with task.`);
						else if (how === "Woken" || how === "Working already") lines.push(`Woken: ${name}.`);
						else if (how === "Not started") lines.push(`Can start now: ${name}. Spawn it with task.`);
						else lines.push(`${how}: ${name}.`);
					}
				}
			}
			if (finish) {
				lines.push("The job is done. The room stays open and its members sleep.");
				const retired = new Set(members.map(({ name }) => name));
				const still = board.members
					.filter(
						member =>
							member.retired === undefined &&
							!retired.has(member.name) &&
							registry().get(member.name)?.status === "running",
					)
					.map(({ name }) => name);
				if (still.length > 0) {
					lines.push(
						`Still working: ${still.join(", ")}. Retire ${still.length === 1 ? "it" : "them"} if ${still.length === 1 ? "it is" : "they are"} not needed.`,
					);
				}
			}
			const details: CloseDetails = {
				title: job?.title ?? board.title,
				review,
				lesson: lessonLine,
				ms: finish && job ? ts - job.openedAt : undefined,
				retired: members,
				finish: !!finish,
			};
			return said<CloseDetails>(lines.join(" "), details);
		},
		renderCall: () => view.answerView([{ type: "text", text: "Close swarm" }]),
		renderResult: ({ content, details }, { expanded }) =>
			details ? view.closedView(details as CloseDetails, expanded) : view.answerView(content),
	});

	pi.registerTool({
		name: "swarm_ambiguity",
		label: "Check for ambiguity",
		description:
			"Score how clear a request is, point by point, before a plan is written (/swarm-plan). Returns the points the user has not settled, lowest first. Call it again after each round of answers. In `ask`, give every option its visible text as value, so the answers come back in the user's words.",
		parameters: AMBIGUITY_PARAMS,
		approval: "read",
		loadMode: "essential",
		// The result is drawn in place of the call. omp's own tools use this flag; the type leaves it out.
		...{ mergeCallAndResult: true },
		async execute(_id, params, signal, _onUpdate, ctx) {
			const { request, facts, answers, extra = [], confirmed = [] } = params as {
				request: string;
				facts: string[];
				answers: { q: string; a: string }[];
				extra?: Question[];
				confirmed?: string[];
			};
			const { values, lists } = await readConfig(ctx.cwd);
			if (extra.length > values.maxExtraQuestions) {
				throw new Error(`Too many extra questions: at most ${values.maxExtraQuestions}.`);
			}
			const questions = Object.entries(lists.checks).map(([id, question]) => ({ id, question }));
			for (const { id, question } of extra) {
				if (questions.some(known => known.id === id)) throw new Error(`The id "${id}" is already used.`);
				questions.push({ id, question });
			}
			const stray = confirmed.find(id => !questions.some(known => known.id === id));
			if (stray !== undefined) throw new Error(`confirmed: there is no point "${stray}".`);
			const asked = questions.filter(({ id }) => !confirmed.includes(id));

			let scores: Record<string, number> = {};
			if (asked.length > 0) {
				const timeout = AbortSignal.timeout(values.judgeTimeoutSeconds * 1000);
				try {
					const either = signal ? AbortSignal.any([signal, timeout]) : timeout;
					scores = await omp.judge({ request, facts, answers }, asked, ctx, either);
				} catch (error) {
					if (signal?.aborted) throw error;
					const reason = timeout.aborted ? `no answer in ${values.judgeTimeoutSeconds} seconds` : message(error);
					const list = asked.map(({ id, question }) => `- ${id}: ${question}`).join("\n");
					const details: ClarityDetails = {
						settled: questions.length - asked.length,
						total: questions.length,
						open: asked.map(point => ({ ...point, score: 0 })),
						judged: false,
					};
					return said<ClarityDetails>(
						`Judge unavailable (${reason}). Score these yourself against the same questions, and tell the user the judge was not used.\n${list}`,
						details,
					);
				}
			}
			const open = asked
				.map(point => ({ ...point, score: scores[point.id] ?? 0 }))
				.filter(({ score }) => score < values.settledAt)
				.sort((a, b) => a.score - b.score);
			const settled = `Settled ${questions.length - open.length}/${questions.length}.`;
			const details: ClarityDetails = {
				settled: questions.length - open.length,
				total: questions.length,
				open,
				judged: true,
			};
			if (open.length === 0) return said<ClarityDetails>(`${settled} Write the plan.`, details);
			const list = open.map(({ id, question, score }) => `- ${id} ${score.toFixed(2)}: ${question}`);
			return said<ClarityDetails>([settled, ...list].join("\n"), details);
		},
		renderCall: () => view.answerView([{ type: "text", text: "Check for ambiguity" }]),
		renderResult: ({ content, details }, { expanded }) =>
			details ? view.clarityView(details as ClarityDetails, content, expanded) : view.answerView(content),
	});

	// ─── Commands ──────────────────────────────────────────────────────────

	/** Sends the prompt `build` makes from the configuration, and shows what is wrong with that configuration. */
	async function send(
		ctx: ExtensionCommandContext,
		build: (config: Config, host: HostFacts) => string,
	): Promise<void> {
		const [config, host] = await Promise.all([readConfig(ctx.cwd), hostFacts(ctx.cwd)]);
		const text = build(config, host);
		if (config.warnings.length > 0) ctx.ui.notify(config.warnings.join("\n"), "warning");
		const turn = pi.sendUserMessage(text, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		// It resolves when the turn ends. `omp -p` must wait for that; the terminal must take input meanwhile.
		if (ctx.mode !== "tui") await turn;
	}

	/** Cancels the running jobs of the named members, and stops members that are still running without one. */
	function stopJobs(ctx: ExtensionContext, names: readonly string[]): void {
		const wanted = new Set(names);
		const cancelled = new Set<string>();
		for (const job of ctx.getAsyncJobSnapshot()?.running ?? []) {
			if (wanted.has(job.id) || (job.agentId !== undefined && wanted.has(job.agentId))) {
				ctx.cancelAsyncJob(job.id);
				cancelled.add(job.id);
				if (job.agentId !== undefined) cancelled.add(job.agentId);
			}
		}
		for (const name of wanted) {
			if (cancelled.has(name)) continue;
			const ref = registry().get(name);
			if (ref?.status !== "running" || !ref.session) continue;
			try {
				void ref.session.abort().catch(error => {
					pi.logger.warn("omp-swarm: could not stop a member", { name, error: String(error) });
				});
			} catch (error) {
				pi.logger.warn("omp-swarm: could not stop a member", { name, error: String(error) });
			}
		}
	}

	/** Turns swarm mode off, stopping whoever is running after asking. */
	async function turnOff(ctx: ExtensionCommandContext): Promise<void> {
		const board = openBoard();
		if (!board) {
			ctx.ui.notify("Swarm mode is already off.", "info");
			return;
		}
		const running = board.members.filter(
			member => member.retired === undefined && registry().get(member.name)?.status === "running",
		);
		if (running.length > 0) {
			const yes = await ctx.ui.confirm(
				"Turn swarm mode off?",
				`This stops ${running.map(({ name }) => name).join(", ")}. The posts and the members stay; /swarm brings the room back.`,
			);
			if (!yes) return;
		}
		stopJobs(
			ctx,
			running.map(({ name }) => name),
		);
		append(currentPath(), { t: "room", ts: Date.now(), on: false });
		pi.sendMessage(
			{
				customType: "omp-swarm-rules",
				content:
					"Swarm mode is off. The swarm rules above no longer apply: do not call swarm tools until the user turns it on again.",
				display: false,
			},
			{ deliverAs: ctx.isIdle() ? "nextTurn" : "aside" },
		);
		ruledSession = undefined;
		refresh();
		notifyNext(ctx, NEXT.off);
	}

	pi.registerCommand("swarm", {
		description: "Split a task between agents that talk on one board (board, config, or a task)",
		getArgumentCompletions: prefix =>
			Object.entries(COMPLETIONS)
				.map(([value, description]) => ({ value, label: value, description }))
				.filter(({ value }) => value.startsWith(prefix.trim())),
		handler: async (args, ctx) => {
			const task = args.trim();
			if (task === "board") return showBoard(ctx);
			if (task === "config") {
				return editConfig(ctx, {
					agentDir: pi.pi.getAgentDir(),
					trusted: await omp.projectTrusted(),
					host: () => hostFacts(ctx.cwd),
					rewrite: (path, source, target) => omp.rewrite(path, source, target),
				});
			}
			if (task === "off") return turnOff(ctx);
			if (task === "help") {
				if (ctx.mode === "tui") {
					await ctx.ui.custom<void>((_ui, _theme, _keybindings, done) => view.helpView(HELP, done), {
						overlay: true,
					});
				} else {
					ctx.ui.notify(HELP, "info");
				}
				return;
			}
			const postText = task === "post" ? "" : task.startsWith("post ") ? task.slice(5) : undefined;
			if (postText !== undefined && (openBoard() || postText.trimStart().startsWith("@"))) {
				const result = await postAsUser(postText);
				ctx.ui.notify(result.text, result.ok ? "info" : "error");
				return;
			}
			if (task === "") {
				if (openBoard()) return showBoard(ctx);
				const modes = ctx.sessionModes?.getState();
				if (modes?.plan.status === "active") {
					ctx.ui.notify("Exit plan mode first.", "error");
					return;
				}
				if (modes?.vibe.status === "active") {
					ctx.ui.notify("Exit vibe mode first.", "error");
					return;
				}
				openRoom(currentPath());
				await restoreRules(ctx);
				refresh();
				notifyNext(ctx, NEXT.on);
				return;
			}
			const modes = ctx.sessionModes?.getState();
			if (modes?.plan.status === "active") {
				ctx.ui.notify("Exit plan mode first.", "error");
				return;
			}
			if (modes?.vibe.status === "active") {
				ctx.ui.notify("Exit vibe mode first.", "error");
				return;
			}
			openRoom(currentPath());
			const session = ctx.sessionManager.getSessionId();
			const previous = ruledSession;
			const ruled = ruledSession === session;
			ruledSession = session;
			try {
				await send(ctx, (config, host) => swarmPrompt(task, config, host, ruled));
			} catch (error) {
				if (ruledSession === session) ruledSession = previous;
				throw error;
			}
			notifyNext(ctx, NEXT.task);
		},
	});

	pi.registerCommand("swarm-plan", {
		description: "Interview you until the task is clear, then plan it for a swarm",
		handler: async (args, ctx) => {
			if (!ctx.sessionModes) {
				ctx.ui.notify("/swarm-plan needs the interactive omp terminal", "error");
				return;
			}
			let task = args.trim();
			if (task === "") {
				const answer = await ctx.ui.input("What should the swarm plan?", "Empty: what this conversation is about");
				if (answer === undefined) return;
				task = answer.trim();
			}
			const entered = await ctx.sessionModes.set({ mode: "plan", action: "enter" });
			if (!entered.ok) {
				ctx.ui.notify(entered.message, "error");
				return;
			}
			await send(ctx, (config, host) => planPrompt(task, config, host));
			notifyNext(ctx, NEXT.plan);
		},
	});

	type Chord = Parameters<ExtensionAPI["registerShortcut"]>[0];
	if (keys.boardKey) {
		pi.registerShortcut(keys.boardKey as Chord, { description: "Open the swarm's board", handler: showBoard });
	}
	if (keys.dismissKey) {
		pi.registerShortcut(keys.dismissKey as Chord, { description: "Hide the swarm's status line", handler: dismiss });
	}
}

export default async function ompSwarm(pi: ExtensionAPI): Promise<void> {
	const omp = ompInternals(pi);
	const cwd = process.cwd();
	const { values } = await loadConfig(cwd, pi.pi.getAgentDir(), await omp.stored(cwd), await omp.projectTrusted());
	// Imported here so that the tests, which have no omp to draw with, can load this file.
	register(pi, omp, { ...(await import("./board")), ...(await import("./cards")) }, values);
}
