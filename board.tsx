/** @jsxImportSource @oh-my-pi/pi-tui */
// What the swarm looks like: the board screen, the status line under the
// composer and the cards of the swarm tools. All of it is omp's own nodes, so
// Tern draws it natively and any other terminal gets omp's look.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import {
	type Accessor,
	computed,
	For,
	type JSXNode,
	type KeyEvent,
	nativeRendering,
	type ScrollRequest,
	type Signal,
	signal,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import { scrollWindow } from "@oh-my-pi/pi-tui/term/painters/picker";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { Values } from "./config";
import type { OpenDetails, PostDetails } from "./index";
import {
	type Board,
	BoardFile,
	type BoardMember,
	LEAD,
	type MemberState,
	memberState,
	mentionGraph,
	type Post,
} from "./store";

/** How often the board file and the agents' activity are read. */
export const REFRESH_MS = 500;
/** Below this width the board shows one column at a time. */
const WIDE = 110;
const ROSTER_WIDTH = 24;
/** Cells of the gap `md` in a terminal. */
const COLUMN_GAP = 2;
/** Header, rule and footer. */
const CHROME_ROWS = 3;
const REPLAY_MS = 700;
const CHAT_MESSAGES = 50;
const CHAT_TAIL_BYTES = 256 * 1024;

type AgentStatus = "pending" | "running" | "failed" | "aborted" | "idle" | "parked";
const LOOK: Record<MemberState, { status: AgentStatus; glyph: string; style: string }> = {
	active: { status: "running", glyph: "●", style: "accent" },
	"standing by": { status: "idle", glyph: "○", style: "muted" },
	paused: { status: "failed", glyph: "▲", style: "warning" },
	stopped: { status: "aborted", glyph: "■", style: "error" },
	"not started": { status: "pending", glyph: "◌", style: "dim" },
	retired: { status: "parked", glyph: "·", style: "dim" },
};

const shownName = (name: string): string => (name === LEAD ? "Lead" : name);
const receivers = (to: readonly string[]): string => (to.length > 0 ? ` → ${to.map(shownName).join(", ")}` : "");
const clock = (ts: number): string => new Date(ts).toTimeString().slice(0, 5);
/** The first line of a post that says something, as plain text. */
const gist = (text: string): string =>
	(text.split("\n").find(line => line.trim() !== "") ?? "").replace(/[*_`#>]+/g, "").trim();

// ─── Data ───────────────────────────────────────────────────────────────────

/** What omp knows about a member now. */
interface AgentNow {
	status?: string;
	activity?: string;
	model?: string;
}

export interface Feed {
	board: Accessor<Board | undefined>;
	/** By agent id. */
	agents: Accessor<Readonly<Record<string, AgentNow>>>;
	/** Tool approvals waiting for the user. */
	approvals: Signal<number>;
	agent(id: string): AgentRef | undefined;
	refresh(): void;
}

export function createFeed(source: { path(): string; agent(id: string): AgentRef | undefined }): Feed {
	const board = signal<Board | undefined>(undefined);
	const agents = signal<Readonly<Record<string, AgentNow>>>({}, { equals: (a, b) => Bun.deepEquals(a, b) });
	let file: BoardFile | undefined;
	return {
		board,
		agents,
		approvals: signal(0),
		agent: source.agent,
		refresh() {
			const path = source.path();
			if (file?.path !== path) {
				file = new BoardFile(path);
				board.set(file.refresh());
			} else {
				const next = file.refresh();
				if (next) board.set(next);
			}
			const now: Record<string, AgentNow> = {};
			for (const id of [LEAD, ...(board()?.members ?? []).map(member => member.name)]) {
				const ref = source.agent(id);
				if (!ref) continue;
				const model = ref.session?.model;
				// omp counts the main agent as running for as long as its session is open.
				const idle = id === LEAD && !ref.session?.isStreaming;
				now[id] = {
					status: idle ? "idle" : ref.status,
					activity: ref.activity,
					model: model ? `${model.provider}/${model.id}` : ref.history?.resolvedModel,
				};
			}
			agents.set(now);
		},
	};
}

interface ChatMessage {
	role: string;
	content?: unknown;
	isError?: boolean;
	toolName?: string;
}

/** The end of an agent's conversation as Markdown: what it said, and one line per tool call. */
export function chatMarkdown(messages: readonly ChatMessage[]): string {
	const parts: string[] = [];
	const quote = (text: string): void => {
		const lines = text.trim().split("\n");
		const cut = lines.length > 12 ? [...lines.slice(0, 12), "…"] : lines;
		if (text.trim() !== "") parts.push(cut.map(line => `> ${line}`).join("\n"));
	};
	for (const { role, content, isError, toolName } of messages.slice(-CHAT_MESSAGES)) {
		const blocks: { type?: string; text?: string; name?: string; arguments?: Record<string, unknown> }[] =
			typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
		const text = blocks.flatMap(block => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
		if (role === "toolResult") {
			if (isError) parts.push(`- ✗ \`${toolName}\` ${gist(text).slice(0, 200)}`);
			continue;
		}
		if (role !== "assistant") {
			quote(text);
			continue;
		}
		for (const block of blocks) {
			if (block.type === "text" && block.text?.trim()) parts.push(block.text.trim());
			if (block.type !== "toolCall") continue;
			const { i: intent, ...args } = block.arguments ?? {};
			const about = typeof intent === "string" && intent ? intent : JSON.stringify(args);
			parts.push(`- \`${block.name}\` ${about.replace(/\s+/g, " ").replaceAll("`", "'").slice(0, 160)}`);
		}
	}
	return parts.join("\n\n");
}

/** Messages at the end of a transcript whose agent is asleep. */
function transcriptTail(path: string): ChatMessage[] {
	const file = openSync(path, "r");
	try {
		const { size } = fstatSync(file);
		const from = Math.max(0, size - CHAT_TAIL_BYTES);
		const buffer = Buffer.alloc(size - from);
		readSync(file, buffer, 0, buffer.length, from);
		const messages: ChatMessage[] = [];
		for (const line of buffer.toString("utf8").split("\n")) {
			try {
				const entry = JSON.parse(line) as { type?: string; message?: ChatMessage };
				if (entry.type === "message" && entry.message) messages.push(entry.message);
			} catch {
				// The first line of the tail is usually cut.
			}
		}
		return messages;
	} finally {
		closeSync(file);
	}
}

function chatOf(ref: AgentRef | undefined): string {
	const live = ref?.session?.messages;
	if (live?.length) return chatMarkdown(live as readonly ChatMessage[]);
	try {
		return ref?.sessionFile ? chatMarkdown(transcriptTail(ref.sessionFile)) : "";
	} catch {
		return "";
	}
}

// ─── Cards and status line ──────────────────────────────────────────────────

/** What a tool answered when it has nothing to draw, such as its error. */
export function answerView(content: readonly { type: string; text?: string }[]): JSXNode {
	return <text text={content.map(({ text }) => text ?? "").join("\n")} wrap="word" />;
}

/** A post in the transcript; cut to three lines until it is expanded. */
export function postView({ n, from, to = [], text }: Partial<PostDetails>, expanded: boolean): JSXNode {
	const head = from ? `#${n} ${shownName(from)}${receivers(to)}` : "Post to the board";
	return (
		<col>
			<text spans={[{ t: head, s: "toolTitle strong" }]} truncate="end" />
			{expanded ? <md text={text} /> : <text text={text} wrap="word" lines={3} />}
		</col>
	);
}

/** The members a call of swarm_open added; a button opens the member's own session. */
export function openedView({ title, members }: OpenDetails, onOpen: () => void): JSXNode {
	return (
		<col>
			<text spans={[{ t: `Swarm: ${title}`, s: "toolTitle strong" }]} truncate="end" />
			{members.map(({ name, duty, role, owns }) => (
				<row key={name} gap="sm">
					<text
						grow={1}
						basis={0}
						truncate="end"
						spans={[
							{ t: name, s: "strong" },
							{ t: ` ${duty}${role ? ` @${role}` : ""}  `, s: "muted" },
							{ t: gist(owns) },
						]}
					/>
					<button text={`Open ${name}`} size="sm" variant="quiet" actions={{ click: `fleet.open=${name}` }} />
				</row>
			))}
			<button text="Open board" size="sm" onAction={onOpen} />
		</col>
	);
}

export function statusRow(options: {
	feed: Feed;
	keys: Pick<Values, "boardKey" | "dismissKey">;
	onOpen(): void;
	onDismiss(): void;
}): JSXNode {
	const { feed, keys, onOpen, onDismiss } = options;
	const chord = (key: string) => (key ? key.split("+") : undefined);
	return (
		<row gap="sm" align="center">
			<text
				grow={1}
				basis={0}
				truncate="end"
				spans={() => {
					const board = feed.board();
					const last = board?.posts.at(-1);
					return [
						{ t: board?.title ?? "", s: "accent" },
						{ t: last ? `  @${shownName(last.from)}: ${gist(last.text)}` : "", s: "muted" },
					];
				}}
			/>
			<text
				spans={() => {
					const count = feed.board()?.posts.length ?? 0;
					return [{ t: `${count} post${count === 1 ? "" : "s"}`, s: "dim" }];
				}}
			/>
			<button text="Board" size="sm" variant="quiet" keys={chord(keys.boardKey)} onAction={onOpen} />
			<button text="Hide" size="sm" variant="quiet" keys={chord(keys.dismissKey)} onAction={onDismiss} />
		</row>
	);
}

// ─── The screen ─────────────────────────────────────────────────────────────

type Tab = "board" | "members" | "graph";
type Pane = "roster" | "posts" | "message";

export interface ScreenOptions {
	feed: Feed;
	/** Keys by action. */
	keys: Record<string, string[]>;
	/** Also closes the screen. */
	boardKey: string;
	signal: AbortSignal;
}

/** Rows of a list too long for a terminal, whose lists do not scroll: those in view around the chosen one. */
function rowsInView(heights: number[], chosen: number, rows: number, from: number) {
	const tops: number[] = [];
	let total = 0;
	for (const height of heights) {
		tops.push(total);
		total += height;
	}
	if (total <= rows) return { start: 0, end: heights.length, top: 0 };
	const at = Math.max(0, chosen);
	// First so that its last row shows, then its first.
	const below = scrollWindow(total, tops[at] + heights[at] - 1, rows, from).start;
	const top = scrollWindow(total, tops[at], rows, below).start;
	const start = tops.findIndex(row => row >= top);
	let end = start + 1;
	for (let used = heights[start]; end < heights.length && used + heights[end] <= rows; end++) used += heights[end];
	return { start, end, top };
}

export function openScreen(ctx: ExtensionContext, options: ScreenOptions): Promise<void> {
	const timers: { chat?: Timer; replay?: Timer } = {};
	return ctx.ui
		.custom<void>((ui, _theme, _keybindings, done) => screen(ctx, options, timers, ui, done), {
			overlay: true,
			fullscreen: true,
			mouse: "click",
			signal: options.signal,
		})
		.finally(() => {
			for (const timer of Object.values(timers)) ctx.clearTimer(timer);
		});
}

function screen(
	ctx: ExtensionContext,
	{ feed, keys, boardKey }: ScreenOptions,
	timers: { chat?: Timer; replay?: Timer },
	ui: { size(): { columns: number; rows: number } },
	done: () => void,
): JSXNode {
	const native = nativeRendering();
	// A terminal gets its rows counted below. Tern stretches and scrolls by itself; the least height is what lets a
	// node get smaller than what is in it (Tern takes 0 for none).
	const least = "1lines" as const;
	const fill = native ? { grow: 1, min: { h: least } } : {};
	const column = native ? { grow: 1, basis: 0, min: { w: 0, h: least } } : { grow: 1, basis: 0 };
	const rosterWidth = `${ROSTER_WIDTH}ch` as const;
	const side = native
		? { shrink: 0, min: { w: rosterWidth, h: least }, max: { w: rosterWidth } }
		: { shrink: 0, basis: ROSTER_WIDTH };
	const tab = signal<Tab>("board");
	const pane = signal<Pane>("posts");
	const member = signal(LEAD);
	const post = signal<string | undefined>(undefined);
	const follow = signal(true);
	const filter = signal<string | undefined>(undefined);
	const query = signal("");
	const searching = signal(false);
	const expanded = signal<ReadonlySet<string>>(new Set());
	const messageShown = signal(true);
	const zoomed = signal(false);
	const chatOnly = signal(false);
	const retiredShown = signal(false);
	const chat = signal("");
	/** First row of the text column; `undefined`: the start of a post, the end of a chat. */
	const textTop = signal<number | undefined>(undefined);
	const textScroll = signal<ScrollRequest | undefined>(undefined);
	/** Posts the graph counts; `undefined`: all, as they arrive. */
	const step = signal<number | undefined>(undefined);
	/** Raised on every move, so that a native list scrolls to the chosen row again. */
	const moves = signal(0);

	const board = (): Board => feed.board() ?? EMPTY;
	const wide = computed(() => ui.size().columns >= WIDE && !zoomed());
	const bodyRows = computed(() => Math.max(3, ui.size().rows - CHROME_ROWS));
	/** Rows of a column under its title. */
	const listRows = (): number => bodyRows() - 1;

	// ─── What is shown ─────────────────────────────────────────────────────

	const lastPosts = computed(() => new Map(board().posts.map(known => [known.from, known])));
	const stateOf = (known: BoardMember): MemberState =>
		memberState(known, feed.agents()[known.name]?.status, lastPosts().has(known.name));
	const matches = (text: string): boolean => text.toLowerCase().includes(query().toLowerCase());

	const posts = computed(() => {
		const only = filter();
		return board().posts.filter(
			({ from, to, text }) =>
				(only === undefined || from === only || to.includes(only)) && matches(`${shownName(from)} ${text}`),
		);
	});
	const chosenPost = computed((): Post | undefined => {
		const shown = posts();
		return (follow() ? undefined : shown.find(({ uid }) => uid === post())) ?? shown.at(-1);
	});
	/** The first post the chosen member has not read. */
	const firstNew = computed(() => posts().find(({ n }) => n > (board().reads[member()] ?? 0))?.uid);

	const roster = computed(() => {
		const { members } = board();
		const active = members.filter(({ retired }) => retired === undefined);
		return [LEAD, ...active.map(({ name }) => name), ...members.filter(({ retired }) => retired !== undefined).map(({ name }) => name)];
	});
	/** Names, and `#` plus a heading, for the Members tab. */
	const people = computed(() => {
		const shown = board().members.filter(({ name }) => matches(name));
		const lines = matches(shownName(LEAD)) ? [LEAD] : [];
		const group = (label: string, members: BoardMember[]): void => {
			if (members.length > 0) lines.push(`#${label}`, ...members.map(({ name }) => name));
		};
		group("Active", shown.filter(known => stateOf(known) === "active"));
		group("Standing by", shown.filter(known => !["active", "retired"].includes(stateOf(known))));
		const retired = shown.filter(known => stateOf(known) === "retired");
		if (retiredShown() || query() !== "") group("Retired", retired);
		else if (retired.length > 0) lines.push(`#Retired: ${retired.length} (${keys.expand?.[0] ?? "click"} shows them)`);
		return lines;
	});
	const names = (): string[] => (tab() === "members" ? people().filter(line => !line.startsWith("#")) : roster());
	const chosenMember = computed(() => (names().includes(member()) ? member() : (names()[0] ?? LEAD)));

	// ─── Moving ────────────────────────────────────────────────────────────

	function choosePost(uid: string | undefined, following = false): void {
		post.set(uid);
		follow.set(following);
		textTop.set(undefined);
		moves.set(moves() + 1);
	}
	function movePost(by: number): void {
		const shown = posts();
		const at = shown.findIndex(({ uid }) => uid === chosenPost()?.uid);
		const next = Math.max(0, Math.min(shown.length - 1, at + by));
		choosePost(shown[next]?.uid, follow() && next === shown.length - 1);
	}
	function chooseMember(name: string): void {
		member.set(name);
		textTop.set(undefined);
		moves.set(moves() + 1);
		readChat();
	}
	/** The rows the text column cannot show, as last drawn. */
	let textOverflow = 0;
	function scrollText(by: number, native: ScrollRequest["by"]): void {
		textScroll.set({ by: native, n: (textScroll()?.n ?? 0) + 1 });
		const start = textTop() ?? (tab() === "members" ? textOverflow : 0);
		const next = Math.max(0, Math.min(textOverflow, start + by));
		textTop.set(tab() === "members" && next === textOverflow ? undefined : next);
	}
	function move(by: number, scroll: ScrollRequest["by"]): void {
		if (tab() === "graph") return;
		if (pane() === "message") scrollText(by, scroll);
		else if (tab() === "board" && pane() === "posts") movePost(by);
		else {
			const all = names();
			const next = Math.max(0, Math.min(all.length - 1, all.indexOf(chosenMember()) + by));
			chooseMember(all[next] ?? LEAD);
		}
	}
	function moveStep(by: number): void {
		const total = board().posts.length;
		const next = Math.max(0, Math.min(total, (step() ?? total) + by));
		step.set(next);
	}
	function stopReplay(): void {
		if (timers.replay) ctx.clearTimer(timers.replay);
		timers.replay = undefined;
	}
	function openTab(next: Tab): void {
		stopReplay();
		tab.set(next);
		textTop.set(undefined);
		pane.set(next === "board" ? "posts" : "roster");
		chatOnly.set(false);
		readChat();
	}
	/** One step back; `false` when there was none left. */
	function back(): boolean {
		if (query() !== "") query.set("");
		else if (filter() !== undefined) filter.set(undefined);
		else if (chatOnly()) chatOnly.set(false);
		else if (zoomed()) zoomed.set(false);
		else if (!wide() && pane() === "message") pane.set(tab() === "board" ? "posts" : "roster");
		else return false;
		textTop.set(undefined);
		return true;
	}
	function readChat(): void {
		if (tab() === "members") chat.set(chatOf(feed.agent(chosenMember())));
	}
	timers.chat = ctx.setInterval(readChat, REFRESH_MS);

	const actions: Record<string, () => void> = {
		down: () => move(1, "line-down"),
		up: () => move(-1, "line-up"),
		first: () => move(-Infinity, "start"),
		last: () => move(Infinity, "end"),
		message: () => {
			if (tab() === "graph") return;
			if (!wide()) pane.set(pane() === "message" ? (tab() === "board" ? "posts" : "roster") : "message");
			else if (tab() === "members") pane.set(pane() === "message" ? "roster" : "message");
			else {
				messageShown.set(!messageShown());
				if (!messageShown() && pane() === "message") pane.set("posts");
			}
		},
		expand: () => {
			if (tab() === "members") retiredShown.set(!retiredShown());
			else if (tab() === "graph") {
				if (timers.replay) return stopReplay();
				step.set(0);
				timers.replay = ctx.setInterval(() => {
					moveStep(1);
					if (step() === board().posts.length) stopReplay();
				}, REPLAY_MS);
			} else {
				const uid = chosenPost()?.uid;
				if (!uid) return;
				const next = new Set(expanded());
				if (!next.delete(uid)) next.add(uid);
				expanded.set(next);
				moves.set(moves() + 1);
			}
		},
		prev: () => {
			stopReplay();
			if (tab() === "graph") moveStep(-1);
			else movePost(-1);
		},
		next: () => {
			stopReplay();
			if (tab() === "graph") moveStep(1);
			else movePost(1);
		},
		follow: () => {
			stopReplay();
			if (tab() === "graph") step.set(undefined);
			else choosePost(chosenPost()?.uid, !follow());
		},
		filter: () => {
			if (tab() !== "board") return;
			const only = pane() === "roster" ? chosenMember() : chosenPost()?.from;
			filter.set(filter() === undefined ? only : undefined);
		},
		search: () => {
			if (tab() !== "graph") searching.set(true);
		},
		pane: () => cyclePane(1),
		paneBack: () => cyclePane(-1),
		zoom: () => {
			if (tab() !== "graph") zoomed.set(!zoomed());
		},
		open: () => {
			const name = tab() === "board" && pane() !== "roster" ? chosenPost()?.from : chosenMember();
			const onlyChat = tab() === "members" && chatOnly();
			tab.set("members");
			if (name) chooseMember(name);
			chatOnly.set(!onlyChat);
			pane.set(onlyChat ? "roster" : "message");
		},
		board: () => openTab("board"),
		members: () => openTab("members"),
		graph: () => openTab("graph"),
		back: () => {
			if (!back()) done();
		},
		close: done,
	};
	function cyclePane(by: number): void {
		if (tab() === "graph") return;
		const panes: Pane[] = tab() === "members" ? ["roster", "message"] : ["roster", "posts"];
		if (tab() === "board" && (messageShown() || !wide())) panes.push("message");
		pane.set(panes[(panes.indexOf(pane()) + by + panes.length) % panes.length]);
	}

	const actionOf = new Map(Object.entries(keys).flatMap(([action, list]) => list.map(key => [key, action] as const)));
	function onKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		if (searching()) {
			if (key.id === "enter") searching.set(false);
			else if (key.id === "escape") {
				searching.set(false);
				query.set("");
			} else if (key.id === "backspace") query.set([...query()].slice(0, -1).join(""));
			else if (key.text && !/^(ctrl|alt|super)\+/.test(key.id)) query.set(query() + key.text);
			// Every key belongs to the search until it ends.
			return true;
		}
		const action = key.id === boardKey ? done : actions[actionOf.get(key.id) ?? ""];
		action?.();
		return action !== undefined;
	}

	// ─── Pieces ────────────────────────────────────────────────────────────

	/** A list that scrolls: by itself in Tern, by drawing only the rows in view elsewhere. */
	function Rows(props: {
		id: string;
		items: Accessor<string[]>;
		chosen: Accessor<string | undefined>;
		height?: (item: string) => number;
		empty: string;
		onChoose(item: string): void;
		children: (item: string) => JSXNode;
	}): JSXNode {
		let top = 0;
		const inView = computed(() => {
			const items = props.items();
			const heights = items.map(props.height ?? (() => 1));
			const view = rowsInView(heights, items.indexOf(props.chosen() ?? ""), listRows(), top);
			top = view.top;
			return items.slice(view.start, view.end);
		});
		return (
			<list
				key={props.id}
				selected={() => props.chosen() ?? null}
				empty={props.empty}
				actions={{ click: "select" }}
				onSelect={props.onChoose}
				{...fill}
				{...(native ? { max: () => ({ lines: listRows() }) } : {})}
			>
				<For each={native ? props.items : inView}>{props.children}</For>
			</list>
		);
	}

	/** Markdown that scrolls. `atEnd`: it opens at its end. */
	function ScrollText(props: { id: string; text: Accessor<string>; atEnd?: boolean }): JSXNode {
		const body = (<md text={props.text} />) as UiNode;
		if (native) {
			const end = () => ({ at: "end", n: moves() }) as const;
			return (
				<list key={props.id} {...fill} max={() => ({ lines: listRows() })}>
					<col key="text" scroll={textScroll}>
						{body}
						{props.atEnd && <spacer key="end" size="none" reveal={end} />}
					</col>
				</list>
			);
		}
		let drawn: { width: number; text: string; theme: unknown; rows: readonly string[] } | undefined;
		const paint = (width: number): readonly string[] => {
			const text = props.text();
			const theme = currentTheme();
			if (drawn?.width !== width || drawn.text !== text || drawn.theme !== theme) {
				drawn = { width, text, theme, rows: renderBlock(body, width, { theme }).rows };
			}
			const { rows } = drawn;
			textOverflow = Math.max(0, rows.length - listRows());
			const start = Math.min(textOverflow, textTop() ?? (props.atEnd ? textOverflow : 0));
			return rows.slice(start, start + listRows());
		};
		return <canvas key={props.id} paint={paint} />;
	}

	/** A terminal gives a row the height of its tallest column; this one keeps the footer at the bottom. */
	function Filler(): JSXNode {
		return <canvas key="filler" basis={1} shrink={0} paint={() => Array.from({ length: bodyRows() }, () => "")} />;
	}

	/** The padding of Tern's screen takes less than one line. */
	const screenHeight = () => ({ h: `${ui.size().rows - 1}lines` as const });

	const title = (text: Accessor<string>, of: Pane): JSXNode => (
		<text shrink={0} spans={() => [{ t: text(), s: pane() === of ? "accent strong" : "muted" }]} truncate="end" />
	);

	const glyph = (name: string) => {
		const known = board().members.find(other => other.name === name);
		const look = known && LOOK[stateOf(known)];
		return { t: `${look?.glyph ?? "◆"} `, s: look?.style ?? "accent" };
	};

	function Roster(): JSXNode {
		return (
			<col key="roster" {...(wide() ? side : column)}>
				{title(() => "Members", "roster")}
				<Rows
					id="names"
					items={roster}
					chosen={chosenMember}
					empty="No members"
					onChoose={name => {
						pane.set("roster");
						chooseMember(name);
					}}
				>
					{name => (
						<item
							key={name}
							reveal={() => (chosenMember() === name ? { at: "nearest", n: moves() } : undefined)}
							label={() => {
								const known = board().members.find(other => other.name === name);
								return [
									glyph(name),
									{ t: shownName(name), s: known?.retired !== undefined ? "dim" : undefined },
								];
							}}
							value={() => {
								const gone = board().members.some(known => known.name === name && known.retired !== undefined);
								const unread = gone ? 0 : board().posts.length - (board().reads[name] ?? 0);
								return [{ t: unread > 0 ? `${unread} new` : "", s: "dim" }];
							}}
						/>
					)}
				</Rows>
			</col>
		);
	}

	function Posts(): JSXNode {
		const byUid = computed(() => new Map(posts().map(known => [known.uid, known])));
		const uids = computed(() => posts().map(({ uid }) => uid));
		/** An opened post never pushes itself out of view. */
		const bodyLimit = () => Math.max(1, listRows() - 2);
		const bodies = new Map<string, UiNode>();
		const bodyHeight = (uid: string): number => {
			const body = bodies.get(uid);
			if (!body) return 1;
			const { columns } = ui.size();
			// The column's width as omp lays the row out: one gap after every column, and the last cell for `Filler`.
			const shares = messageShown() ? 2 : 1;
			const free = columns - 1 - COLUMN_GAP * (wide() ? shares + 1 : 1) - (wide() ? ROSTER_WIDTH : 0);
			const width = wide() ? Math.floor(free / shares) : free;
			// A list indents its rows by two cells.
			return Math.min(bodyLimit(), renderBlock(body, Math.max(1, width - 2), { theme: currentTheme() }).rows.length);
		};
		const heading = () => {
			const only = filter();
			const about = [`Posts ${posts().length}`, only && `with ${shownName(only)}`, query() && `matching "${query()}"`];
			return about.filter(Boolean).join(" · ");
		};
		return (
			<col key="posts" {...column}>
				{title(heading, "posts")}
				<Rows
					id="list"
					items={uids}
					chosen={() => chosenPost()?.uid}
					height={uid => 1 + (firstNew() === uid ? 1 : 0) + (expanded().has(uid) ? bodyHeight(uid) : 0)}
					empty="No posts"
					onChoose={uid => {
						pane.set("posts");
						choosePost(uid);
					}}
				>
					{uid => {
						// A post never changes once it is written.
						const known = byUid().get(uid);
						if (!known) return null;
						const body = (<md text={known.text} />) as UiNode;
						bodies.set(uid, body);
						return [
							() => firstNew() === uid && <rule label="New" />,
							<item
								key={uid}
								reveal={() =>
									chosenPost()?.uid === uid
										? { at: expanded().has(uid) ? "start" : "nearest", n: moves() }
										: undefined
								}
								label={[
									{ t: `#${known.n} `, s: "dim" },
									{ t: shownName(known.from), s: "strong" },
								]}
								// The receivers have a column of their own.
								detail={gist(known.text).replace(/^(?:@[\w-]+[\s,:]*)+/, "")}
								value={[{ t: `${receivers(known.to).trim()} ${clock(known.ts)}`.trim(), s: "dim" }]}
							/>,
							() =>
								expanded().has(uid) &&
								(native ? (
									body
								) : (
									<canvas
										paint={width =>
											renderBlock(body, width, { theme: currentTheme() }).rows.slice(0, bodyLimit())
										}
									/>
								)),
						];
					}}
				</Rows>
			</col>
		);
	}

	function Message(): JSXNode {
		const heading = () => {
			const known = chosenPost();
			return known ? `#${known.n} ${shownName(known.from)}${receivers(known.to)} · ${clock(known.ts)}` : "Post";
		};
		return (
			<col key="message" {...column}>
				{title(heading, "message")}
				<ScrollText id="body" text={() => chosenPost()?.text ?? ""} />
			</col>
		);
	}

	function People(): JSXNode {
		return (
			<col key="people" {...column}>
				{title(() => `Members ${board().members.length}${query() ? ` · matching "${query()}"` : ""}`, "roster")}
				<Rows
					id="agents"
					items={people}
					chosen={chosenMember}
					height={line => (line.startsWith("#") ? 1 : 2)}
					empty="Nobody matches"
					onChoose={name => {
						pane.set("roster");
						chooseMember(name);
					}}
				>
					{line => {
						if (line.startsWith("#")) return <rule label={line.slice(1)} />;
						const known = () => board().members.find(({ name }) => name === line);
						const now = () => feed.agents()[line];
						const last = () => lastPosts().get(line);
						const doing = () => {
							const who = known();
							if (who?.retired !== undefined) return who.retired;
							if (who?.paused !== undefined) return `Paused: ${who.paused}`;
							const working = now()?.status === "running" ? now()?.activity : undefined;
							return working ?? (last() ? gist(last()?.text ?? "") : "");
						};
						const status = (): AgentStatus => {
							const who = known();
							if (who) return LOOK[stateOf(who)].status;
							return now()?.status === "running" ? "running" : "idle";
						};
						const model = () => now()?.model?.split("/").at(-1);
						const duty = () => known()?.duty ?? "coordinator";
						const role = () => known()?.role && `@${known()?.role}`;
						const badges = () =>
							[role(), model(), last() && `#${last()?.n}`].flatMap(text => (text ? [{ text }] : []));
						const reveal = () => (chosenMember() === line ? { at: "nearest", n: moves() } : undefined);
						if (native) {
							// Tern selects and clicks only an `item` of a list.
							return (
								<item
									key={line}
									reveal={reveal as never}
									label={() => [
										glyph(line),
										{ t: shownName(line), s: "strong" },
										{ t: `  ${[duty(), role()].filter(Boolean).join(" ")}`, s: "muted" },
									]}
									detail={doing}
									value={() => [{ t: model() ?? "", s: "dim" }]}
								/>
							);
						}
						return (
							<agent
								key={line}
								// omp's types mix this request up with a Tern property of the same name.
								reveal={reveal as never}
								name={shownName(line)}
								agent={duty}
								model={() => now()?.model}
								status={status}
								badges={badges}
							>
								<text spans={() => [{ t: doing() || " ", s: "dim" }]} truncate="end" />
							</agent>
						);
					}}
				</Rows>
			</col>
		);
	}

	function Person(): JSXNode {
		const known = () => board().members.find(({ name }) => name === chosenMember());
		const assignment = () => {
			const who = known();
			if (!who) return board().task;
			const lines = [
				`**Owns** ${who.owns}`,
				`**Must not touch** ${who.avoid}`,
				`**Done when** ${who.done}`,
				`**Checked by** ${who.checkedBy ?? "Lead"}${who.group ? `, **group** ${who.group}` : ""}`,
			];
			if (who.checkout) lines.push(`**Works in** \`${who.checkout}\``);
			return lines.join("\n\n");
		};
		const text = () => {
			const said = chat() || "_No conversation yet._";
			return chatOnly() ? said : `${assignment()}\n\n---\n\n${said}`;
		};
		const heading = () => `${shownName(chosenMember())} · ${known() ? stateOf(known() as BoardMember) : "coordinator"}`;
		return (
			<col key="person" {...column}>
				{title(heading, "message")}
				<ScrollText id="chat" text={text} atEnd />
			</col>
		);
	}

	function Graph(): JSXNode {
		const count = () => step() ?? board().posts.length;
		const chart = () => mentionGraph(board().members, board().posts.slice(0, count()));
		const heading = () =>
			`Mentions up to post ${count()} of ${board().posts.length}${step() === undefined ? ", live" : ""}`;
		return (
			<col key="graph" {...column}>
				{title(heading, "roster")}
				<ScrollText id="chart" text={() => `\`\`\`mermaid\n${chart()}\n\`\`\``} />
			</col>
		);
	}

	function body(): JSXNode {
		if (tab() === "graph") return <Graph />;
		if (tab() === "members") {
			if (chatOnly()) return <Person />;
			if (wide()) return [<People />, <Person />];
			return pane() === "message" ? <Person /> : <People />;
		}
		if (wide()) return [<Roster />, <Posts />, messageShown() && <Message />];
		return pane() === "roster" ? <Roster /> : pane() === "message" ? <Message /> : <Posts />;
	}

	function header(): JSXNode {
		const about = () => {
			const { title, posts, closed } = board();
			return [
				{ t: title, s: "strong" },
				{ t: `  ${posts.length} post${posts.length === 1 ? "" : "s"}`, s: "muted" },
				{ t: closed ? "" : follow() ? " · following" : " · not following", s: "dim" },
			];
		};
		const closed = () => board().closed;
		return (
			<row key="head" shrink={0} gap="sm" align="center">
				<text grow={1} basis={0} truncate="end" spans={about} />
				<badge
					text={() => (closed() ? `Closed${closed()?.score === undefined ? "" : ` ${closed()?.score}/10`}` : "Live")}
					tone={() => (closed() ? "muted" : "success")}
				/>
				<tabs
					key="tabs"
					variant="segmented"
					items={[
						{ id: "board", label: "Board" },
						{ id: "members", label: "Members" },
						{ id: "graph", label: "Graph" },
					]}
					active={tab}
					onSelect={id => openTab(id as Tab)}
				/>
				<button key="close" text="Close" size="sm" variant="quiet" onAction={done} />
			</row>
		);
	}

	function footer(): JSXNode {
		/** The first key of each action, for those that have one. */
		const key = (...actions: string[]): string => actions.flatMap(action => keys[action]?.[0] ?? []).join(" ");
		const hints: Record<Tab, [string, string][]> = {
			board: [
				[key("down", "up"), "move"],
				[key("message"), "message"],
				[key("expand"), "expand"],
				[key("pane"), "column"],
				[key("search"), "search"],
				[key("filter"), "only this member"],
				[key("follow"), "follow"],
				[key("open"), "chat"],
				[key("zoom"), "zoom"],
			],
			members: [
				[key("down", "up"), "move"],
				[key("open"), "chat"],
				[key("pane"), "column"],
				[key("search"), "search"],
			],
			graph: [
				[key("prev", "next"), "step"],
				[key("expand"), "replay"],
				[key("follow"), "live"],
			],
		};
		const close: [string, string] = [key("close"), "close"];
		const tabs: [string, string] = [key("board", "members", "graph"), "tabs"];
		const spans = () => {
			if (searching()) {
				return [
					{ t: "Search: ", s: "accent" },
					{ t: `${query()}▏` },
					{ t: "  enter keeps it, escape drops it", s: "dim" },
				];
			}
			const waiting = feed.approvals();
			const approvals = `${waiting} approval${waiting === 1 ? "" : "s"} waiting: press ${key("close")} to answer  `;
			return [
				...(waiting > 0 ? [{ t: approvals, s: "warning strong" }] : []),
				// A narrow terminal cuts the end of the line.
				...[close, tabs, ...hints[tab()]]
					.filter(([shortcut]) => shortcut !== "")
					.flatMap(([shortcut, does]) => [
						{ t: shortcut, s: "key" },
						{ t: ` ${does}  `, s: "dim" },
					]),
			];
		};
		return <text key="foot" shrink={0} spans={spans} truncate="end" />;
	}

	// `modal` keeps keys from a dialog that opens behind the screen: without it, Enter would approve a command
	// nobody sees. `onKey` sits on the overlay itself: a plain terminal gives keys to no node inside it.
	return (
		<overlay
			key="swarm"
			size="full"
			role="omp.app.screen"
			page={{}}
			modal
			onKey={onKey}
			onPaste={({ text }) => {
				if (searching()) query.set(query() + text.replace(/\s+/g, " "));
				return true;
			}}
		>
			<col key="root" {...(native ? { min: screenHeight, max: screenHeight } : {})}>
				{header()}
				<rule shrink={0} />
				<row key="body" gap={native ? "lg" : "md"} align={native ? "stretch" : "start"} {...fill}>
					{body}
					{!native && <Filler />}
				</row>
				{footer()}
			</col>
		</overlay>
	);
}

const EMPTY: Board = { title: "", task: "", openedAt: 0, members: [], posts: [], reads: {} };
