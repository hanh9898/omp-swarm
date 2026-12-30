/** @jsxImportSource @oh-my-pi/pi-tui */
// What the swarm looks like: the board screen and the status line under the
// composer (cards.tsx has the cards of the swarm tools). All of it is omp's own
// nodes, so Tern draws it natively and any other terminal gets omp's look.

import { statSync } from "node:fs";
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
import { truncate, truncateStart, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { Values } from "./config";
import { HELP } from "./help";
import {
	activeJob,
	type Board,
	type BoardMember,
	hasPosted,
	type Job,
	lastPostOf,
	LEAD,
	load,
	type MemberState,
	memberState,
	mentionGraph,
	type Post,
	postByUid,
	unreadCount,
	USER,
	waitsFor,
} from "./store";
import { ago, duration, gist, progress, receivers, shownName, stateLine } from "./summary";
import { chatMarkdown, type ChatMessage, transcriptTail } from "./transcript";

/** How often the board file and the agents' activity are read. */
export const REFRESH_MS = 500;
/** Below this width the board shows one column at a time. */
const WIDE = 110;
const ROSTER_WIDTH = 30;
/** Cells of the gap `md` in a terminal. */
const COLUMN_GAP = 2;
/** Below this width the status line shows its counts without words. */
const STATUS_WORDS = 80;
const REPLAY_MS = 700;
/** How long the answer to a post or a refusal stays in the footer. */
const NOTICE_MS = 5000;
/** Ages on the screen change at most this often. */
const CLOCK_MS = 10_000;

type Span = { t: string; s?: string };

const LOOK: Record<MemberState, { glyph: string; style: string }> = {
	active: { glyph: "●", style: "accent" },
	"standing by": { glyph: "○", style: "muted" },
	paused: { glyph: "▲", style: "warning" },
	stopped: { glyph: "■", style: "error" },
	"not started": { glyph: "◌", style: "muted" },
	waiting: { glyph: "◌", style: "muted" },
	retired: { glyph: "·", style: "dim" },
};
const LEAD_GLYPH = "◆";

const clock = (ts: number): string => new Date(ts).toTimeString().slice(0, 5);
/** What a post says, without the names it starts with: the receivers are shown beside it. */
const said = (text: string): string => {
	const line = gist(text);
	return line.replace(/^(?:@[\w-]+[\s,:]*)+/, "") || line;
};
/** `✓ Export · 8/10 · 35m`, for a job that is done. */
const verdict = ({ title, openedAt, done }: Job): string =>
	[
		`✓ ${title}`,
		done?.score !== undefined && `${done.score}/10`,
		done && duration(done.ts - openedAt),
	]
		.filter(Boolean)
		.join(" · ");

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
	/** The time, in steps of {@link CLOCK_MS}. */
	now: Accessor<number>;
	/** What every member is doing, by name. */
	states: Accessor<ReadonlyMap<string, MemberState>>;
	agent(id: string): AgentRef | undefined;
	refresh(): void;
}

export function createFeed(source: { path(): string; agent(id: string): AgentRef | undefined }): Feed {
	const board = signal<Board | undefined>(undefined);
	const agents = signal<Readonly<Record<string, AgentNow>>>({}, { equals: (a, b) => Bun.deepEquals(a, b) });
	const now = signal(0);
	const states = computed(() => {
		const known = board();
		return new Map(
			known?.members.map(member => [
				member.name,
				memberState(
					member,
					agents()[member.name]?.status,
					hasPosted(known, member.name),
					waitsFor(known, member).length > 0,
				),
			]),
		);
	});
	return {
		board,
		agents,
		approvals: signal(0),
		now,
		states,
		agent: source.agent,
		refresh() {
			now.set(Math.floor(Date.now() / CLOCK_MS) * CLOCK_MS);
			const next = load(source.path());
			if (next !== board()) board.set(next);
			const known: Record<string, AgentNow> = {};
			for (const id of [LEAD, ...(board()?.members ?? []).map(member => member.name)]) {
				const ref = source.agent(id);
				if (!ref) continue;
				const model = ref.session?.model;
				// omp counts the main agent as running for as long as its session is open.
				const idle = id === LEAD && !ref.session?.isStreaming;
				known[id] = {
					status: idle ? "idle" : ref.status,
					activity: ref.activity,
					model: model ? `${model.provider}/${model.id}` : ref.history?.resolvedModel,
				};
			}
			agents.set(known);
		},
	};
}

let chatCache: { path: string; size: number; mtimeMs: number; markdown: string } | undefined;

function chatOf(ref: AgentRef | undefined): string {
	const live = ref?.session?.messages;
	if (live?.length) return chatMarkdown(live as readonly ChatMessage[]);
	const path = ref?.sessionFile;
	if (!path) return "";
	try {
		const { size, mtimeMs } = statSync(path);
		if (chatCache?.path === path && chatCache.size === size && chatCache.mtimeMs === mtimeMs) {
			return chatCache.markdown;
		}
		const markdown = chatMarkdown(transcriptTail(path));
		chatCache = { path, size, mtimeMs, markdown };
		return markdown;
	} catch {
		return "";
	}
}

// ─── Status line ────────────────────────────────────────────────────────────

/** Who works, waits and needs help, and for how long: the same words in the board's header and the status line. */
function jobSpans(feed: Feed, short = false): Span[] {
	const board = feed.board();
	const job = board?.jobs.at(-1);
	if (!board || !job) return [];
	if (job.done) return [{ t: "✓ done", s: "success" }, { t: `  ${duration(job.done.ts - job.openedAt)}`, s: "muted" }];
	// The room was turned off with its job unfinished.
	if (board.closed) return [];
	const { working, waiting, trouble } = progress([...feed.states().values()]);
	const counts: [number, MemberState, string][] = [
		[working, "active", "working"],
		[waiting, "waiting", "waiting"],
		[trouble, "paused", trouble === 1 ? "needs help" : "need help"],
	];
	const spans = counts.flatMap(([count, state, word]) =>
		count > 0
			? [{ t: `${LOOK[state].glyph} ${count}${short ? "" : ` ${word} `} `, s: LOOK[state].style }]
			: [],
	);
	if (spans.length === 0) {
		spans.push(
			feed.agents()[LEAD]?.status === "running"
				? { t: `${LEAD_GLYPH} lead working  `, s: "accent" }
				: { t: "idle  ", s: "muted" },
		);
	}
	return [...spans, { t: duration(feed.now() - job.openedAt), s: "muted" }];
}

export function statusRow(options: {
	feed: Feed;
	keys: Pick<Values, "boardKey" | "dismissKey">;
	onOpen(): void;
	onDismiss(): void;
}): JSXNode {
	const { feed, keys, onOpen, onDismiss } = options;
	const chord = (key: string) => (key ? key.split("+") : undefined);
	const spans = (short = false): Span[] => {
		const board = feed.board();
		if (!board) return [];
		const last = board.posts.at(-1);
		if (!last && !activeJob(board)) return [{ t: "Room open · give the lead a task", s: "muted" }];
		const job = jobSpans(feed, short);
		if (!last) return job;
		const forUser = last.to.includes(USER);
		return [
			...job,
			{
				t: `${job.length > 0 ? "  " : ""}${shownName(last.from)}${receivers(last.to)}: `,
				s: forUser ? "warning strong" : "strong",
			},
			{ t: said(last.text), s: forUser ? "warning" : "muted" },
		];
	};
	/** A narrow terminal leaves the words out of the counts, so that the post still shows. */
	const paint = (width: number): readonly string[] =>
		renderBlock((<text truncate="end" spans={spans(width < STATUS_WORDS)} />) as UiNode, width, {
			theme: currentTheme(),
		}).rows;
	return (
		<row gap="sm" align="center">
			{nativeRendering() ? (
				<text grow={1} basis={0} truncate="end" spans={() => spans()} />
			) : (
				<canvas grow={1} basis={0} paint={paint} />
			)}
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
	/** Writes a post as the user; `text` is what came of it. */
	post(text: string): Promise<{ ok: boolean; text: string }>;
	/** Posts the user has seen before; 0: no post is marked as new. */
	seen: number;
}

/** What the keys of the board do, in the order the help lists them. */
const KEY_HELP: readonly [actions: string[], does: string][] = [
	[["down", "up"], "Next, previous"],
	[["first", "last"], "To the start, to the end"],
	[["pane", "paneBack"], "To the next column, to the one before"],
	[["message"], "Shows or hides the whole post"],
	[["expand"], "Opens a post in the list, shows retired members, replays the graph"],
	[["prev", "next"], "Previous or next post; one step in the graph"],
	[["follow"], "Stays with the newest post"],
	[["filter"], "Only the posts from and to this member"],
	[["search"], "Search"],
	[["open"], "The member's own conversation"],
	[["write"], "Write to the room"],
	[["zoom"], "One column at a time"],
	[["board", "members", "graph"], "The three tabs"],
	[["help"], "This page"],
	[["back"], "One step back, then closes the board"],
	[["close"], "Closes the board"],
];

/** The signs of the board, as the help lists them. */
const SYMBOLS: readonly [look: { glyph: string; style: string }, means: string][] = [
	[LOOK.active, "Working"],
	[LOOK["standing by"], "Idle, wakes when somebody writes @Name"],
	[LOOK.waiting, "Waiting for another member, or not started"],
	[LOOK.paused, "Paused by an error, needs help"],
	[LOOK.stopped, "Stopped"],
	[LOOK.retired, "Retired"],
	[{ glyph: LEAD_GLYPH, style: "accent" }, "The lead, who splits the work"],
	[{ glyph: "✓", style: "success" }, "A finished job, with its score and how long it took"],
];

const graphemes = new Intl.Segmenter();
/** `text` without its last character, as one backspace leaves it. */
const withoutLast = (text: string): string => text.slice(0, [...graphemes.segment(text)].at(-1)?.index ?? 0);

/** Rows of a list too long for a terminal, whose lists do not scroll: those in view around the chosen one. */
function rowsInView(
	items: readonly string[],
	base: number,
	heights: ReadonlyMap<string, number> | undefined,
	chosen: number,
	rows: number,
	from: number,
) {
	const heightAt = (i: number): number => heights?.get(items[i]) ?? base;
	let total = 0;
	for (let i = 0; i < items.length; i++) total += heightAt(i);
	if (total <= rows) return { start: 0, end: items.length, top: 0 };
	const at = Math.max(0, chosen);
	let atTop = 0;
	for (let i = 0; i < at; i++) atTop += heightAt(i);
	// First so that its last row shows, then its first.
	const below = scrollWindow(total, atTop + heightAt(at) - 1, rows, from).start;
	const top = scrollWindow(total, atTop, rows, below).start;
	let start = 0;
	let prefix = 0;
	while (start < items.length && prefix < top) {
		prefix += heightAt(start);
		start++;
	}
	let end = start + 1;
	let used = heightAt(start);
	while (end < items.length && used + heightAt(end) <= rows) {
		used += heightAt(end);
		end++;
	}
	return { start, end, top };
}

export function openScreen(ctx: ExtensionContext, options: ScreenOptions): Promise<void> {
	const timers: Timers = {};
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

interface Timers {
	chat?: Timer;
	replay?: Timer;
	notice?: Timer;
}

function screen(
	ctx: ExtensionContext,
	{ feed, keys, boardKey, post: send, seen }: ScreenOptions,
	timers: Timers,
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
	/** The chosen row of the posts: a post's `uid`, or `done:` and the number of a job. */
	const row = signal<string | undefined>(undefined);
	const follow = signal(true);
	const filter = signal<string | undefined>(undefined);
	const query = signal("");
	const searching = signal(false);
	const helping = signal(false);
	const writing = signal(false);
	/** What the user is writing; kept when the line is left with Escape. */
	const draft = signal("");
	/** What came of the last post, in the footer. */
	const notice = signal<Span | undefined>(undefined);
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
	/** A narrow header has a second line for what the members do. */
	const roomy = computed(() => ui.size().columns >= WIDE);
	const wide = computed(() => roomy() && !zoomed());
	/** Without the header, its rule and the footer. */
	const bodyRows = computed(() => Math.max(3, ui.size().rows - (roomy() ? 3 : 4)));
	/** Rows of a column under its title. */
	const listRows = (): number => bodyRows() - 1;

	// ─── What is shown ─────────────────────────────────────────────────────

	/** The member of that name who is in the room, else the last one who was. */
	const memberOf = (name: string): BoardMember | undefined =>
		board().members.findLast(known => known.name === name);
	const stateOf = (known: BoardMember): MemberState => feed.states().get(known.name) ?? "not started";
	/** What a member is doing, in a few words. */
	const doing = (name: string): string => {
		const known = memberOf(name);
		const now = feed.agents()[name];
		const last = lastPostOf(board(), name);
		return stateLine({
			state: known ? stateOf(known) : now?.status === "running" ? "active" : "standing by",
			activity: now?.activity,
			paused: known?.paused,
			waits: known ? waitsFor(board(), known) : [],
			retired: known?.retired,
			last: last && said(last.text),
		});
	};
	const matches = (text: string): boolean => text.toLowerCase().includes(query().toLowerCase());
	/** A post's searchable text, lowercased once for as long as the post object is unchanged. */
	const searchText = new WeakMap<Post, string>();
	const haystack = (post: Post): string => {
		let text = searchText.get(post);
		if (text === undefined) {
			text = `${shownName(post.from)} ${post.text}`.toLowerCase();
			searchText.set(post, text);
		}
		return text;
	};

	const posts = computed(() => {
		const only = filter();
		const wanted = query().toLowerCase();
		const all = board().posts;
		if (only === undefined && wanted === "") return all;
		return all.filter(post => {
			if (only !== undefined && post.from !== only && !post.to.includes(only)) return false;
			return wanted === "" || haystack(post).includes(wanted);
		});
	});
	/** Whether the posts are all there: the ends and starts of jobs show only between those. */
	const unfiltered = (): boolean => filter() === undefined && query() === "";
	/** The posts by `uid`, and `done:<i>` where job `i` ended. */
	const rows = computed((): string[] => {
		if (!unfiltered()) return posts().map(({ uid }) => uid);
		const ends = board().jobs.flatMap(({ done }, i) => (done ? [{ at: done.at, id: `done:${i}` }] : []));
		const list: string[] = [];
		let next = 0;
		for (const { n, uid } of posts()) {
			for (; next < ends.length && ends[next].at < n; next++) list.push(ends[next].id);
			list.push(uid);
		}
		for (; next < ends.length; next++) list.push(ends[next].id);
		return list;
	});
	const jobOf = (id: string | undefined): Job | undefined =>
		id?.startsWith("done:") ? board().jobs[Number(id.slice(5))] : undefined;
	const chosenRow = computed((): string | undefined => {
		const shown = rows();
		const chosen = row();
		return !follow() && chosen !== undefined && shown.lastIndexOf(chosen) !== -1 ? chosen : shown.at(-1);
	});
	const chosenPost = computed((): Post | undefined => postByUid(board(), chosenRow() ?? ""));
	/** The titles of later jobs, by the post they start with. */
	const jobStarts = computed(
		() => {
			const starts = new Map<string, string>();
			if (!unfiltered()) return starts;
			for (const { from, title } of board().jobs.slice(1)) {
				const first = board().posts[from];
				if (first) starts.set(first.uid, title);
			}
			return starts;
		},
		{ equals: (a, b) => Bun.deepEquals(a, b) },
	);
	/** The first post that came while the user was away. */
	const firstNew = computed(() => {
		if (seen <= 0) return undefined;
		const list = posts();
		const start = unfiltered() ? Math.min(seen, list.length) : 0;
		for (let i = start; i < list.length; i++) {
			const post = list[i];
			if (post.n > seen && post.from !== USER) return post.uid;
		}
		return undefined;
	});
	/** The room has no posts yet; its column explains what to do. */
	const untouched = computed(() => unfiltered() && rows().length === 0);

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
		const among = (...states: MemberState[]) => shown.filter(known => states.includes(stateOf(known)));
		group("Needs help", among("paused", "stopped"));
		group("Working", among("active"));
		group("Waiting", among("waiting"));
		group("Idle", among("standing by", "not started"));
		const retired = shown.filter(known => stateOf(known) === "retired");
		if (retiredShown() || query() !== "") group("Retired", retired);
		else if (retired.length > 0) lines.push(`#Retired: ${retired.length} (${keys.expand?.[0] ?? "click"} shows them)`);
		return lines;
	});
	const names = (): string[] => (tab() === "members" ? people().filter(line => !line.startsWith("#")) : roster());
	const chosenMember = computed(() => (names().includes(member()) ? member() : (names()[0] ?? LEAD)));

	// ─── Moving ────────────────────────────────────────────────────────────

	function chooseRow(id: string | undefined, following = false): void {
		row.set(id);
		follow.set(following);
		textTop.set(undefined);
		moves.set(moves() + 1);
	}
	function movePost(by: number): void {
		const shown = rows();
		const next = Math.max(0, Math.min(shown.length - 1, shown.lastIndexOf(chosenRow() ?? "") + by));
		chooseRow(shown[next], follow() && next === shown.length - 1);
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
		const chatting = tab() === "members" && !helping();
		const start = textTop() ?? (chatting ? textOverflow : 0);
		const next = Math.max(0, Math.min(textOverflow, start + by));
		textTop.set(chatting && next === textOverflow ? undefined : next);
	}
	function move(by: number, scroll: ScrollRequest["by"]): void {
		if (helping()) return scrollText(by, scroll);
		if (tab() === "graph") return;
		if (pane() === "message" || (tab() === "board" && pane() === "posts" && untouched())) scrollText(by, scroll);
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
	function showHelp(on: boolean): void {
		stopReplay();
		helping.set(on);
		textTop.set(undefined);
	}
	function openTab(next: Tab): void {
		showHelp(false);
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

	// ─── Writing ───────────────────────────────────────────────────────────

	function say(text: string, style: string): void {
		if (timers.notice) ctx.clearTimer(timers.notice);
		notice.set({ t: text, s: style });
		timers.notice = ctx.setTimeout(() => notice.set(undefined), NOTICE_MS);
	}
	function edit(text: string): void {
		notice.set(undefined);
		draft.set(text);
	}
	function write(): void {
		if (board().closed) return say("Swarm mode is off. Turn it on with /swarm.", "warning");
		const name = tab() !== "graph" && pane() === "roster" ? chosenMember() : undefined;
		// A draft that is only a name was filled in here before.
		if (/^(@[\w-]+)?\s*$/.test(draft())) {
			const reachable = name === LEAD || (name !== undefined && memberOf(name)?.retired === undefined);
			draft.set(reachable ? `@${name === LEAD ? "lead" : name} ` : "");
		}
		notice.set(undefined);
		writing.set(true);
	}
	/** Completes the name at the end of the draft. */
	function completeName(): void {
		const started = /(?:^|[^\p{L}\p{N}_@])@([\w-]*)$/u.exec(draft())?.[1];
		if (started === undefined) return;
		const active = board().members.filter(({ retired }) => retired === undefined);
		const name = [...active.map(({ name }) => name), "lead", "all"].find(known =>
			known.toLowerCase().startsWith(started.toLowerCase()),
		);
		if (name) edit(`${draft().slice(0, draft().length - started.length)}${name} `);
	}
	let sending = false;
	async function submit(): Promise<void> {
		if (sending) return;
		sending = true;
		const text = draft();
		try {
			const answer = await send(text);
			if (answer.ok && draft() === text) {
				draft.set("");
				writing.set(false);
			}
			say(answer.text, answer.ok ? "success" : "error");
		} catch (error) {
			say(error instanceof Error ? error.message : String(error), "error");
		} finally {
			sending = false;
		}
	}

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
				const id = chosenRow();
				if (!id) return;
				const next = new Set(expanded());
				if (!next.delete(id)) next.add(id);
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
			else chooseRow(chosenRow(), !follow());
		},
		filter: () => {
			if (tab() !== "board") return;
			const only = pane() === "roster" ? chosenMember() : chosenPost()?.from;
			filter.set(filter() === undefined ? only : undefined);
		},
		search: () => {
			if (tab() !== "graph") searching.set(true);
		},
		write,
		help: () => showHelp(!helping()),
		pane: () => cyclePane(1),
		paneBack: () => cyclePane(-1),
		zoom: () => {
			if (tab() !== "graph") zoomed.set(!zoomed());
		},
		open: () => {
			const name = tab() === "board" && pane() !== "roster" ? chosenPost()?.from : chosenMember();
			const onlyChat = tab() === "members" && chatOnly();
			tab.set("members");
			if (name) {
				// The Members tab hides retired members and names the search does not match.
				if (board().members.some(({ name: other, retired }) => other === name && retired !== undefined)) {
					retiredShown.set(true);
				}
				if (query() !== "" && !matches(shownName(name))) query.set("");
				chooseMember(name);
			}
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
		if (tab() === "board" && (messageShown() || !wide()) && !untouched()) panes.push("message");
		pane.set(panes[(panes.indexOf(pane()) + by + panes.length) % panes.length]);
	}

	const actionOf = new Map(Object.entries(keys).flatMap(([action, list]) => list.map(key => [key, action] as const)));
	/** Actions of the help page; the others wait until it is closed. */
	const helpActions: Record<string, () => void> = {
		...Object.fromEntries(
			["down", "up", "first", "last", "board", "members", "graph", "write", "help"].map(name => [name, actions[name]]),
		),
		back: () => showHelp(false),
		close: () => showHelp(false),
	};
	/** What `key` types; control chords type nothing. */
	const typed = (key: KeyEvent): string => (/^(ctrl|alt|super)\+/.test(key.id) ? "" : (key.text ?? ""));
	function onKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		if (searching()) {
			if (key.id === "enter") searching.set(false);
			else if (key.id === "escape") {
				searching.set(false);
				query.set("");
			} else if (key.id === "backspace") query.set(withoutLast(query()));
			else query.set(query() + typed(key));
			// Every key belongs to the search until it ends.
			return true;
		}
		if (writing()) {
			if (key.id === "enter") void submit();
			else if (key.id === "escape") {
				notice.set(undefined);
				writing.set(false);
			} else if (key.id === "tab") completeName();
			else if (key.id === "backspace") edit(withoutLast(draft()));
			else if (typed(key)) edit(draft() + typed(key));
			return true;
		}
		if (key.id === boardKey) {
			done();
			return true;
		}
		// Some terminals name a key by its place on the keyboard, such as shift+/ for a question mark.
		const name = actionOf.get(key.id) ?? actionOf.get(typed(key)) ?? "";
		const action = (helping() ? helpActions : actions)[name];
		action?.();
		return action !== undefined || helping();
	}

	// ─── Pieces ────────────────────────────────────────────────────────────

	/** A list that scrolls: by itself in Tern, by drawing only the rows in view elsewhere. */
	function Rows(props: {
		id: string;
		items: Accessor<string[]>;
		chosen: Accessor<string | undefined>;
		/** A stable key for a row: a changed key builds that row again, an unchanged one reuses it. */
		rowKey?: (item: string) => string;
		/** Height of the rows not listed in `heights`. */
		height?: number;
		/** Heights that differ from `height`, by item. */
		heights?: Accessor<ReadonlyMap<string, number>>;
		empty: string;
		onChoose(item: string): void;
		children: (item: string) => JSXNode;
	}): JSXNode {
		let top = 0;
		const listed = computed(() => {
			const items = props.items();
			if (!props.rowKey) return { items, keys: items, byKey: undefined as ReadonlyMap<string, string> | undefined };
			const byKey = new Map<string, string>();
			const keys = items.map(item => {
				const key = props.rowKey!(item);
				byKey.set(key, item);
				return key;
			});
			return { items, keys, byKey };
		});
		/** A terminal draws only the rows in view, so only those need keys. */
		const shown = computed(() => {
			if (native) return listed();
			const items = props.items();
			const view = rowsInView(
				items,
				props.height ?? 1,
				props.heights?.(),
				items.indexOf(props.chosen() ?? ""),
				listRows(),
				top,
			);
			top = view.top;
			const slice = items.slice(view.start, view.end);
			if (!props.rowKey) return { items: slice, keys: slice, byKey: undefined as ReadonlyMap<string, string> | undefined };
			const byKey = new Map<string, string>();
			const keys = slice.map(item => {
				const key = props.rowKey!(item);
				byKey.set(key, item);
				return key;
			});
			return { items: slice, keys, byKey };
		});
		const itemOf = (key: string): string => shown().byKey?.get(key) ?? key;
		return (
			<list
				key={props.id}
				selected={() => props.chosen() ?? null}
				empty={props.empty}
				actions={{ click: "select" }}
				onSelect={item => props.onChoose(itemOf(item))}
				{...fill}
				{...(native ? { max: () => ({ lines: listRows() }) } : {})}
			>
				<For each={() => shown().keys}>{key => props.children(itemOf(key))}</For>
			</list>
		);
	}

	/** Markdown, or a node that does not change, that scrolls. `atEnd`: it opens at its end. */
	function ScrollText(
		props: { id: string; atEnd?: boolean } & (
			| { text: Accessor<string>; body?: undefined }
			| { body: UiNode; text?: undefined }
		),
	): JSXNode {
		const body = props.body ?? ((<md text={props.text} />) as UiNode);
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
			const text = props.text?.() ?? "";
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

	/** Two lines of a list that are chosen and clicked as one. Tern does that only for an `item`, so both go in its label. */
	function TwoLines(props: {
		id: string;
		reveal: () => { at: "nearest" | "start"; n: number } | undefined;
		first: () => Span[];
		right: () => Span[];
		/** `undefined` leaves the first line alone. */
		second: () => Span[] | undefined;
	}): JSXNode {
		if (native) {
			return (
				<item
					key={props.id}
					reveal={props.reveal}
					label={() => {
						const second = props.second();
						return second ? [...props.first(), { t: "\n" }, ...second] : props.first();
					}}
					value={props.right}
				/>
			);
		}
		return (
			<col key={props.id}>
				<row gap="sm">
					<text grow={1} basis={0} truncate="end" spans={props.first} />
					<text shrink={0} spans={props.right} />
				</row>
				<text truncate="end" spans={() => props.second() ?? []} />
			</col>
		);
	}

	/** A member in a list: who it is, and what it is doing now. */
	function MemberRow(props: { name: string; more?: () => string | undefined }): JSXNode {
		const { name } = props;
		const known = computed(() => memberOf(name));
		const look = () => {
			const who = known();
			return who ? LOOK[stateOf(who)] : { glyph: LEAD_GLYPH, style: "accent" };
		};
		const retired = () => known()?.retired !== undefined;
		return (
			<TwoLines
				id={name}
				reveal={() => (chosenMember() === name ? { at: "nearest", n: moves() } : undefined)}
				first={() => [
					{ t: `${look().glyph} `, s: look().style },
					{ t: shownName(name), s: retired() ? "dim" : "strong" },
					{ t: ` ${known()?.duty ?? "coordinator"}`, s: "dim" },
				]}
				right={() => {
					const unread = retired() || board().closed ? 0 : unreadCount(board(), name);
					return [{ t: [props.more?.(), unread > 0 && `${unread} unread`].filter(Boolean).join(" · "), s: "dim" }];
				}}
				second={() => {
					const who = known();
					const troubled = who && ["paused", "stopped"].includes(stateOf(who));
					// Under the name: Tern's letters are narrower than its symbols.
					return [{ t: `${native ? "\u2003" : "  "}${doing(name)}`, s: troubled ? look().style : "muted" }];
				}}
			/>
		);
	}

	function Roster(): JSXNode {
		return (
			<col key="roster" {...(wide() ? side : column)}>
				{title(() => "Members", "roster")}
				<Rows
					id="names"
					items={roster}
					chosen={chosenMember}
					height={2}
					empty="No members"
					onChoose={name => {
						pane.set("roster");
						chooseMember(name);
					}}
				>
					{name => <MemberRow name={name} />}
				</Rows>
			</col>
		);
	}

	/** The whole text of a row: a job's verdict, or a post's text. */
	function textOf(id: string): string {
		const job = jobOf(id);
		return job ? jobText(job) : (postByUid(board(), id)?.text ?? "");
	}

	function Posts(): JSXNode {
		/** An opened post never pushes itself out of view: its first line shows, and up to two rules above it. */
		const bodyLimit = () => Math.max(1, listRows() - 3);
		const measured = new Map<string, { key: string; inner: number; height: number }>();
		/** One key per post object, so a changed post builds a new row and unchanged ones keep theirs. */
		const rowKeys = new WeakMap<Post, string>();
		let nextRevision = 0;
		const rowKey = (id: string): string => {
			const job = jobOf(id);
			if (job) return `${id}\u0000${JSON.stringify(job)}`;
			const post = postByUid(board(), id);
			if (!post) return `${id}\u0000?`;
			let key = rowKeys.get(post);
			if (key === undefined) rowKeys.set(post, (key = `${id}\u0000${++nextRevision}`));
			return key;
		};
		/** Rows of an opened text. Measured apart from the row itself, which may not be drawn yet. */
		const bodyHeight = (id: string): number => {
			const { columns } = ui.size();
			// The column's width as omp lays the row out: one gap after every column, and the last cell for `Filler`.
			const shares = messageShown() ? 2 : 1;
			const free = columns - 1 - COLUMN_GAP * (wide() ? shares + 1 : 1) - (wide() ? ROSTER_WIDTH : 0);
			const width = wide() ? Math.floor(free / shares) : free;
			// A list indents its rows by two cells.
			const inner = Math.max(1, width - 2);
			const key = rowKey(id);
			const cached = measured.get(id);
			if (cached && cached.key === key && cached.inner === inner) return Math.min(bodyLimit(), cached.height);
			const text = (<md text={textOf(id)} />) as UiNode;
			const height = renderBlock(text, inner, { theme: currentTheme() }).rows.length;
			measured.set(id, { key, inner, height });
			return Math.min(bodyLimit(), height);
		};
		/** Rows that are taller than the usual two: an opened post, a job start, or the first new post. */
		const rowHeights = computed(() => {
			const map = new Map<string, number>();
			const rules = (id: string): number => (jobStarts().has(id) ? 1 : 0) + (firstNew() === id ? 1 : 0);
			for (const id of expanded()) map.set(id, 1 + rules(id) + bodyHeight(id));
			for (const id of jobStarts().keys()) if (!map.has(id)) map.set(id, 2 + rules(id));
			const fresh = firstNew();
			if (fresh !== undefined && !map.has(fresh)) map.set(fresh, 2 + rules(fresh));
			return map;
		});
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
					items={rows}
					chosen={chosenRow}
					rowKey={rowKey}
					height={2}
					heights={rowHeights}
					empty="No posts"
					onChoose={id => {
						pane.set("posts");
						chooseRow(id);
					}}
				>
					{id => {
						const known = postByUid(board(), id);
						const job = jobOf(id);
						if (!known && !job) return null;
						const isChosen = computed(() => chosenRow() === id);
						const ts = known?.ts ?? job?.done?.ts ?? 0;
						const age = computed(() => ago(feed.now() - ts));
						const text = known ? known.text : job ? jobText(job) : "";
						const forUser = known?.to.includes(USER);
						const first: Span[] = known
							? [
									{ t: `#${known.n} `, s: "dim" },
									{ t: shownName(known.from), s: "strong" },
									{ t: receivers(known.to), s: forUser ? "warning" : "muted" },
								]
							: [{ t: verdict(job as Job), s: "success strong" }];
						const second = known ? said(known.text) : gist(job?.done?.why ?? "");
						return [
							() => jobStarts().has(id) && <rule label={[{ t: jobStarts().get(id) ?? "", s: "strong" }]} />,
							() => firstNew() === id && <rule label={[{ t: "New", s: "accent" }]} />,
							<TwoLines
								id={id}
								reveal={() =>
									isChosen() ? { at: expanded().has(id) ? "start" : "nearest", n: moves() } : undefined
								}
								first={() => first}
								right={() => [{ t: age(), s: "dim" }]}
								second={() => (expanded().has(id) ? undefined : [{ t: second || " ", s: "muted" }])}
							/>,
							() =>
								expanded().has(id) &&
								(native ? (
									<row gap="sm">
										<spacer size="none" />
										<col grow={1} basis={0} min={{ w: 0 }}>
											<md text={text} />
										</col>
									</row>
								) : (
									<canvas
										paint={width => {
											const body = (<md text={text} />) as UiNode;
											const rows = renderBlock(body, width, { theme: currentTheme() }).rows;
											if (rows.length <= bodyLimit()) return rows;
											return [...rows.slice(0, bodyLimit() - 1), "…"];
										}}
									/>
								)),
						];
					}}
				</Rows>
			</col>
		);
	}

	function Start(): JSXNode {
		return (
			<col key="start" {...column}>
				{title(() => "No posts yet", "posts")}
				<ScrollText id="help" text={() => HELP} />
			</col>
		);
	}

	function Message(): JSXNode {
		const heading = () => {
			const known = chosenPost();
			const job = jobOf(chosenRow());
			if (job) return verdict(job);
			return known ? `#${known.n} ${shownName(known.from)}${receivers(known.to)} · ${clock(known.ts)}` : "Post";
		};
		const text = () => textOf(chosenRow() ?? "");
		return (
			<col key="message" {...column}>
				{title(heading, "message")}
				<ScrollText id="body" text={text} />
			</col>
		);
	}

	function People(): JSXNode {
		const heights = computed(() => {
			const map = new Map<string, number>();
			for (const line of people()) if (line.startsWith("#")) map.set(line, 1);
			return map;
		});
		return (
			<col key="people" {...column}>
				{title(() => `Members ${board().members.length}${query() ? ` · matching "${query()}"` : ""}`, "roster")}
				<Rows
					id="agents"
					items={people}
					chosen={chosenMember}
					height={2}
					heights={heights}
					empty="Nobody matches"
					onChoose={name => {
						pane.set("roster");
						chooseMember(name);
					}}
				>
					{line => {
						if (line.startsWith("#")) return <rule label={line.slice(1)} />;
						return <MemberRow name={line} more={() => feed.agents()[line]?.model?.split("/").at(-1)} />;
					}}
				</Rows>
			</col>
		);
	}

	function Person(): JSXNode {
		const known = () => memberOf(chosenMember());
		const assignment = () => {
			const who = known();
			if (!who) return board().task;
			const lines = [
				`**Owns** ${who.owns}`,
				`**Must not touch** ${who.avoid}`,
				`**Done when** ${who.done}`,
				`**Checked by** ${who.checkedBy ?? "Lead"}${who.group ? `, **group** ${who.group}` : ""}`,
			];
			if (who.after && who.after.length > 0) lines.push(`**Starts after** ${who.after.join(", ")}`);
			if (who.checkout) lines.push(`**Works in** \`${who.checkout}\``);
			return lines.join("\n\n");
		};
		const text = () => {
			const said = chat() || "_No conversation yet._";
			return chatOnly() ? said : `${assignment()}\n\n---\n\n${said}`;
		};
		const heading = () => `${shownName(chosenMember())} · ${doing(chosenMember())}`;
		return (
			<col key="person" {...column}>
				{title(heading, "message")}
				<ScrollText id="chat" text={text} atEnd />
			</col>
		);
	}

	function Graph(): JSXNode {
		const count = () => step() ?? board().posts.length;
		const chart = computed(() => mentionGraph(board().members, board().posts.slice(0, count())));
		const chartText = computed(() => `\`\`\`mermaid\n${chart()}\n\`\`\``);
		const heading = () =>
			`Who mentions whom · up to post ${count()} of ${board().posts.length}${step() === undefined ? " · live" : ""}`;
		return (
			<col key="graph" {...column}>
				{title(heading, "roster")}
				<ScrollText id="chart" text={chartText} />
			</col>
		);
	}

	function Help(): JSXNode {
		const bound = KEY_HELP.flatMap(([actions, does]): [Span[], string][] => {
			const lists = actions.flatMap(action => (keys[action]?.length ? [keys[action]] : []));
			const signs = lists.flatMap((list, i): Span[] => [
				...(i > 0 ? [{ t: " · ", s: "dim" }] : []),
				...list.flatMap((key, k): Span[] => [...(k > 0 ? [{ t: " " }] : []), { t: key, s: "key" }]),
			]);
			return signs.length > 0 ? [[signs, does]] : [];
		});
		const table = (heading: string, lines: [Span[], string][]): JSXNode => {
			const width = Math.max(...lines.map(([left]) => visibleWidth(left.map(({ t }) => t).join(""))));
			const left = native
				? { shrink: 0, min: { w: `${width + 4}ch` as const }, max: { w: `${width + 4}ch` as const } }
				: { shrink: 0, basis: width };
			return (
				<col>
					<text spans={[{ t: heading, s: "strong" }]} />
					{lines.map(([sign, means]) => (
						<row gap="md">
							<text spans={sign} {...left} />
							<text text={means} wrap="word" grow={1} basis={0} />
						</row>
					))}
				</col>
			);
		};
		const write = keys.write?.[0];
		const page = (
			<col gap={native ? "md" : "sm"}>
				{table("Symbols", SYMBOLS.map(([{ glyph, style }, means]) => [[{ t: glyph, s: style }], means]))}
				{write && (
					<md
						text={`**${write}** writes to the room. \`@Name\` wakes that member, \`@all\` wakes everybody; without a name the lead gets it.`}
					/>
				)}
				{table("Keys", bound)}
			</col>
		) as UiNode;
		return (
			<col key="help" {...column}>
				{title(() => "Help", pane())}
				<ScrollText id="keys" body={page} />
			</col>
		);
	}

	function body(): JSXNode {
		if (helping()) return <Help />;
		if (tab() === "graph") return <Graph />;
		if (tab() === "members") {
			if (chatOnly()) return <Person />;
			if (wide()) return [<People />, <Person />];
			return pane() === "message" ? <Person /> : <People />;
		}
		const middle = untouched() ? <Start /> : <Posts />;
		if (wide()) return [<Roster />, middle, messageShown() && !untouched() && <Message />];
		return pane() === "roster" ? <Roster /> : pane() === "message" ? <Message /> : middle;
	}

	function header(): JSXNode {
		const progressed = (): Span[] => {
			const following = tab() === "board" && !helping() && follow() && !board().closed && !untouched();
			const job = jobSpans(feed);
			return [
				...(job.length > 0 || board().closed ? job : [{ t: "no job yet", s: "muted" }]),
				{ t: following ? "  following" : "", s: "dim" },
			];
		};
		const about = (): Span[] => [
			{ t: board().title, s: "strong" },
			...(roomy() ? [{ t: "  " }, ...progressed()] : []),
		];
		const line = (
			<row key="head" shrink={0} gap="sm" align="center">
				<text grow={1} basis={0} truncate="end" spans={about} />
				<badge
					text={() => (board().closed ? "Off" : "On")}
					tone={() => (board().closed ? "muted" : "success")}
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
		return [
			line,
			() => !roomy() && <text key="progress" shrink={0} truncate="end" spans={[...progressed(), { t: " " }]} />,
		];
	}

	function footer(): JSXNode {
		/** The first key of each action, for those that have one. */
		const key = (...actions: string[]): string => actions.flatMap(action => keys[action]?.[0] ?? []).join(" ");
		const hints: Record<Tab, [string, string][]> = {
			board: [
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
		const always: [string, string][] = [
			[key("close"), "close"],
			[key("help"), "help"],
			[key("write"), "write"],
			[key("board", "members", "graph"), "tabs"],
		];
		const move: [string, string] = [key("down", "up"), "move"];
		/** The end of the draft that fits, with room for the keys or for what went wrong. */
		const writer = (): Span[] => {
			const label = "To the room: ";
			const room = ui.size().columns - label.length - 2;
			const text = draft().replaceAll("\n", "⏎");
			const wrong = notice();
			const taken = visibleWidth(text);
			const notes = ["  enter sends · tab completes @Name · esc cancels", "  enter sends · esc cancels", ""];
			const note = wrong
				? truncate(`  ${wrong.t}`, Math.max(0, room - Math.min(taken, 12)))
				: (notes.find(keys => taken + visibleWidth(keys) <= room) ?? "");
			return [
				{ t: label, s: "accent" },
				{ t: `${truncateStart(text, room - visibleWidth(note))}▏` },
				{ t: note, s: wrong?.s ?? "dim" },
			];
		};
		const spans = (): Span[] => {
			if (writing()) return writer();
			if (searching()) {
				return [
					{ t: "Search: ", s: "accent" },
					{ t: `${query()}▏` },
					{ t: "  enter keeps it, escape drops it", s: "dim" },
				];
			}
			const waiting = feed.approvals();
			const approvals = `${waiting} approval${waiting === 1 ? "" : "s"} waiting: press ${key("close")} to answer  `;
			const told = notice();
			const scroll: [string, string] = [key("down", "up"), "scroll"];
			let shown = [...always, ...(tab() === "graph" ? [] : [move]), ...hints[tab()]];
			if (helping()) shown = [[key("help"), "back to the board"], scroll];
			else if (tab() === "board" && untouched()) shown = [...always, scroll];
			const line: Span[] = [
				...(waiting > 0 ? [{ t: approvals, s: "warning strong" }] : []),
				...(told ? [{ t: `${told.t}  `, s: told.s }] : []),
			];
			let room = ui.size().columns - visibleWidth(line.map(({ t }) => t).join(""));
			for (const [shortcut, does] of shown) {
				if (shortcut === "") continue;
				room -= visibleWidth(`${shortcut} ${does}  `);
				// The two spaces at the end need no room. What does not fit is on the help page.
				if (room < -2) break;
				line.push({ t: shortcut, s: "key" }, { t: ` ${does}  `, s: "dim" });
			}
			return line;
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
				else if (writing()) edit(draft() + text.replace(/\r\n?/g, "\n"));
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

/** What a finished job was, with all of its verdict. */
function jobText({ task, done }: Job): string {
	const score = done?.score === undefined ? [] : [`**Score** ${done.score}/10`];
	return [`**Asked for** ${task}`, ...score, ...(done?.why ? [done.why] : [])].join("\n\n");
}

const EMPTY: Board = { title: "", task: "", openedAt: 0, members: [], posts: [], reads: {}, jobs: [] };
