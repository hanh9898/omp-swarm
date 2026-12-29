// The board: one append-only JSONL file next to the main session's transcript.
// It is a file because it is the only thing every agent shares: subagents can
// run in other threads, where neither module variables nor `pi.events` reach.

import {
	appendFileSync,
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** The coordinator's agent id in omp; members call it @lead. */
export const LEAD = "Main";
/** Author of the plugin's own posts. */
export const MONITOR = "Monitor";
/** Author of posts the user writes on the board. */
export const USER = "You";

export interface Member {
	name: string;
	group?: string;
	/** Key in the `duties` of the configuration. */
	duty: string;
	/** Agent type and role as settled when the member was opened; the role without "@". */
	agent: string;
	role?: string;
	owns: string;
	avoid: string;
	done: string;
	/** The member that checks this work; absent: @lead. */
	checkedBy?: string;
	checkout?: string;
	/** Members that must hand over before this one starts. */
	after?: string[];
	/** Joined the room on its own, not through swarm_open. */
	joined?: boolean;
}

export type Entry =
	| { t: "open"; ts: number; title: string; task: string }
	| ({ t: "member"; ts: number } & Member)
	| { t: "retire"; ts: number; name: string; reason: string }
	| { t: "post"; ts: number; uid: string; from: string; text: string }
	/** `name` has read up to post `n`. */
	| { t: "read"; ts: number; name: string; n: number }
	/** `paused` holds the provider's error; without it the member runs again. */
	| { t: "state"; ts: number; name: string; paused?: string }
	| { t: "close"; ts: number; score?: number; why?: string }
	/** Turns the room's mode on or off. */
	| { t: "room"; ts: number; on: boolean }
	| { t: "job"; ts: number; title: string; task: string }
	| { t: "done"; ts: number; score?: number; why?: string }
	/** The room lives in another board file; {@link linkedBoard} follows it. */
	| { t: "link"; ts: number; path: string }
	/** A session that linked to this room, for finding its agents after a resume. */
	| { t: "session"; ts: number; path: string };

export interface Mentions {
	to: string[];
	unknown: string[];
	retired: string[];
}

export interface Post extends Mentions {
	n: number;
	ts: number;
	uid: string;
	from: string;
	text: string;
}

export interface BoardMember extends Member {
	openedAt: number;
	retired?: string;
	paused?: string;
	/** Post count when the member joined the room. */
	since: number;
	/** Post count when the member was last given work. */
	assigned: number;
}

export interface Job {
	title: string;
	task: string;
	openedAt: number;
	/** Post count when the job started. */
	from: number;
	done?: { ts: number; at: number; score?: number; why?: string };
}

export interface Board {
	title: string;
	task: string;
	openedAt: number;
	members: BoardMember[];
	posts: Post[];
	reads: Record<string, number>;
	/** The room's mode is off while this is set. */
	closed?: { ts: number; score?: number; why?: string };
	jobs: Job[];
}

/** The job the room is working on now, if any. */
export function activeJob(board: Board): Job | undefined {
	const job = board.jobs.at(-1);
	return job && !job.done ? job : undefined;
}

export function boardPath(mainSessionFile: string | null | undefined, sessionId: string): string {
	const dir = mainSessionFile
		? join(mainSessionFile.replace(/\.jsonl$/, ""), "swarm")
		: join(tmpdir(), `omp-swarm-${process.pid}-${sessionId}`);
	return join(dir, "board.jsonl");
}

/** One write per entry, so agents that append at the same time never mix their lines. */
export function append(path: string, entry: Entry): void {
	mkdirSync(dirname(path), { recursive: true });
	const line = `${JSON.stringify(entry)}\n`;
	appendFileSync(path, endsMidLine(path) ? `\n${line}` : line);
}

/** Whether a write was cut short; the next entry must not join its line. */
function endsMidLine(path: string): boolean {
	if (!existsSync(path)) return false;
	const file = openSync(path, "r");
	try {
		const { size } = fstatSync(file);
		const last = Buffer.alloc(1);
		return size > 0 && readSync(file, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
	} finally {
		closeSync(file);
	}
}

/** The names written as @name in a text, as written. Code does not count. */
export function namesIn(text: string): string[] {
	const prose = text
		.replace(
			/(`{3,})[\s\S]*?(?:\1|(?![\s\S]))|^ {0,3}(~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\2~*[ \t]*\r?$|(?![\s\S]))/gm,
			" ",
		)
		.replace(/`[^`\n]*`/g, " ");
	return [
		...prose.matchAll(
			/(?<![\p{L}\p{N}_@])@([a-z](?:[\w-]*\w)?)(?![\p{L}\p{N}_]|-[\p{L}\p{N}_]|\/[\p{L}\p{N}_])/giu,
		),
	].map(([, name]) => name);
}

/**
 * The names a text mentions. Code spans and blocks do not count, nor do
 * e-mail addresses and package scopes (`@scope/name`).
 */
export function mentions(text: string, members: readonly (Member & { retired?: string })[]): Mentions {
	const to = new Set<string>();
	const unknown = new Set<string>();
	const retired = new Set<string>();
	const active = members.filter(member => member.retired === undefined);
	for (const name of namesIn(text)) {
		const wanted = name.toLowerCase();
		const named = members.find(member => member.name.toLowerCase() === wanted);
		const group = active.filter(member => member.group?.toLowerCase() === wanted);
		if (wanted === "lead" || wanted === LEAD.toLowerCase()) to.add(LEAD);
		else if (wanted === "all") for (const id of [LEAD, ...active.map(member => member.name)]) to.add(id);
		else if (named?.retired !== undefined) retired.add(named.name);
		else if (named) to.add(named.name);
		else if (group.length > 0) for (const member of group) to.add(member.name);
		else if (wanted === "you" || wanted === "user") to.add(USER);
		else unknown.add(name);
	}
	return { to: [...to], unknown: [...unknown], retired: [...retired] };
}

/** Builds the board from its entries. A new `open` starts over; lines that are not entries are skipped. */
export class BoardFold {
	#board: Board | undefined;

	push(line: string): void {
		if (line.trim() === "") return;
		let entry: Entry;
		try {
			entry = JSON.parse(line) as Entry;
		} catch {
			return;
		}
		if (entry?.t === "open") {
			const { title, task, ts } = entry;
			this.#board = {
				title,
				task,
				openedAt: ts,
				members: [],
				posts: [],
				reads: {},
				jobs: task !== "" ? [{ title, task, openedAt: ts, from: 0 }] : [],
			};
			return;
		}
		const board = this.#board;
		if (!board) return;
		switch (entry?.t) {
			case "member": {
				const { t: _t, ts, ...member } = entry;
				const at = board.members.findIndex(known => known.name === member.name && known.retired === undefined);
				if (at >= 0) {
					const old = board.members[at];
					const next: BoardMember = {
						...member,
						openedAt: old.openedAt,
						since: old.since,
						assigned: board.posts.length,
					};
					if (old.paused !== undefined) next.paused = old.paused;
					board.members[at] = next;
				} else {
					const since = activeJob(board)?.from ?? board.posts.length;
					board.members.push({ ...member, openedAt: ts, since, assigned: board.posts.length });
				}
				break;
			}
			case "post": {
				const { t: _t, ...post } = entry;
				const { to, unknown, retired } = mentions(post.text, board.members);
				board.posts.push({
					n: board.posts.length + 1,
					...post,
					to: to.filter(name => name !== post.from),
					unknown,
					retired,
				});
				break;
			}
			case "retire":
				this.#change(entry.name, { retired: entry.reason });
				break;
			case "state":
				this.#change(entry.name, { paused: entry.paused });
				break;
			case "read":
				board.reads[entry.name] = Math.max(entry.n, board.reads[entry.name] ?? 0);
				break;
			case "close": {
				board.closed = { ts: entry.ts, score: entry.score, why: entry.why };
				const current = activeJob(board);
				if (current) current.done = { ts: entry.ts, at: board.posts.length, score: entry.score, why: entry.why };
				break;
			}
			case "room":
				if (entry.on) delete board.closed;
				else board.closed = { ts: entry.ts };
				break;
			case "job": {
				const current = activeJob(board);
				if (current) current.done = { ts: entry.ts, at: board.posts.length };
				board.jobs.push({ title: entry.title, task: entry.task, openedAt: entry.ts, from: board.posts.length });
				board.title = entry.title;
				board.task = entry.task;
				break;
			}
			case "done": {
				const current = activeJob(board);
				if (current) current.done = { ts: entry.ts, at: board.posts.length, score: entry.score, why: entry.why };
				break;
			}
		}
	}

	#change(name: string, change: Partial<BoardMember>): void {
		const members = this.#board?.members ?? [];
		const at = members.findIndex(member => member.name === name);
		if (at >= 0) members[at] = { ...members[at], ...change };
	}

	/** A new object each time, holding the same post objects. */
	snapshot(): Board | undefined {
		const board = this.#board;
		return (
			board && {
				...board,
				members: [...board.members],
				posts: [...board.posts],
				reads: { ...board.reads },
				jobs: board.jobs.map(job => ({ ...job, done: job.done && { ...job.done } })),
			}
		);
	}
}

export function fold(jsonl: string): Board | undefined {
	const state = new BoardFold();
	for (const line of jsonl.split("\n")) state.push(line);
	return state.snapshot();
}

export function load(path: string): Board | undefined {
	return existsSync(path) ? fold(readFileSync(path, "utf8")) : undefined;
}

/** Resolved room board per raw board path, so a refresh does not read the board again to find its link. */
const links = new Map<string, string>();

/** Forgets a cached link: one raw board path, or all of them after the session changes. */
export function forgetLink(path?: string): void {
	if (path === undefined) links.clear();
	else links.delete(path);
}

/**
 * Follows `link` entries to the board that holds the room; `path` when there is none or the target is gone.
 * The resolved path is remembered per raw path, including for a board with no link.
 */
export function linkedBoard(path: string, seen = new Set<string>()): string {
	if (seen.has(path)) return path;
	const cached = links.get(path);
	if (cached !== undefined && (cached === path || existsSync(cached))) return cached;
	if (!existsSync(path)) {
		links.set(path, path);
		return path;
	}
	seen.add(path);
	let target: string | undefined;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.startsWith('{"t":"link"')) continue;
		try {
			const entry = JSON.parse(line) as Entry;
			if (entry.t === "link") target = entry.path;
		} catch {
			// A line cut short links nowhere.
		}
	}
	const resolved = target && existsSync(target) ? linkedBoard(target, seen) : path;
	links.set(path, resolved);
	return resolved;
}

/** The posts `name` has not read yet. Its own posts do not count. */
export function unreadPosts(board: Board, name: string): Post[] {
	const member = board.members.findLast(known => known.name === name);
	const read = board.reads[name] ?? member?.since ?? 0;
	return board.posts.filter(post => post.n > read && post.from !== name);
}

/** Follows a board file, reading only what was added since the last look. */
export class BoardFile {
	readonly path: string;
	#fold = new BoardFold();
	#offset = 0;
	/** The last bytes before `#offset`, to notice a file that was cut and rewritten. */
	#tail = Buffer.alloc(0);

	constructor(path: string) {
		this.path = path;
	}

	/** The board after new lines were read; `undefined` when nothing changed. */
	refresh(): Board | undefined {
		const size = existsSync(this.path) ? statSync(this.path).size : 0;
		const same = size >= this.#offset && this.#sameTail();
		if (size === this.#offset && same) return undefined;
		if (!same) {
			this.#fold = new BoardFold();
			this.#offset = 0;
			this.#tail = Buffer.alloc(0);
			if (size === 0) return undefined;
		}
		const chunk = Buffer.alloc(size - this.#offset);
		const file = openSync(this.path, "r");
		let read: number;
		try {
			read = readSync(file, chunk, 0, chunk.length, this.#offset);
		} finally {
			closeSync(file);
		}
		// A line still being written waits for the next look.
		const end = chunk.lastIndexOf(0x0a, read - 1) + 1;
		if (end === 0) return undefined;
		this.#offset += end;
		this.#tail = Buffer.from(chunk.subarray(Math.max(0, end - 64), end));
		for (const line of chunk.toString("utf8", 0, end).split("\n")) this.#fold.push(line);
		return this.#fold.snapshot();
	}

	/** Whether the bytes just before `#offset` are still the ones that were read. */
	#sameTail(): boolean {
		if (this.#tail.length === 0) return true;
		const file = openSync(this.path, "r");
		try {
			const seen = Buffer.alloc(this.#tail.length);
			const read = readSync(file, seen, 0, seen.length, this.#offset - seen.length);
			return read === seen.length && seen.equals(this.#tail);
		} finally {
			closeSync(file);
		}
	}
}

/** Lowercase names of every member any board of this file ever had. */
export function usedNames(path: string): Set<string> {
	const names = new Set<string>();
	if (!existsSync(path)) return names;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.startsWith('{"t":"member"')) continue;
		try {
			names.add((JSON.parse(line) as Member).name.toLowerCase());
		} catch {
			// A line cut short names nobody.
		}
	}
	return names;
}

/**
 * The two members that have only answered each other for the last `limit`
 * posts of either. A post of the coordinator to one of them starts the count
 * again; what others post in the meantime does not matter.
 */
export function pingPong(posts: readonly Post[], limit: number): [string, string] | undefined {
	const last = posts.at(-1);
	const coordinator = (name: string): boolean => name === LEAD || name === USER;
	if (limit <= 0 || !last || last.to.length !== 1 || coordinator(last.from) || coordinator(last.to[0])) return undefined;
	const pair = [last.from, last.to[0]];
	let count = 0;
	for (let i = posts.length - 1; i >= 0 && count < limit; i--) {
		const { from, to } = posts[i];
		if (coordinator(from) && to.some(name => pair.includes(name))) return undefined;
		if (!pair.includes(from)) continue;
		if (to.length !== 1 || !pair.includes(to[0])) return undefined;
		count++;
	}
	return count >= limit ? [pair[0], pair[1]] : undefined;
}

/** Members `member` still waits for. A retired one no longer counts, nor does a mention through @all or a group. */
export function waitsFor(board: Board, member: BoardMember, upTo = board.posts.length): string[] {
	const waiting: string[] = [];
	for (const name of member.after ?? []) {
		const other = board.members.find(known => known.name === name);
		if (other?.retired !== undefined) continue;
		const handedOver = board.posts.some(
			post =>
				post.n > member.assigned &&
				post.n <= upTo &&
				post.from === name &&
				namesIn(post.text).some(written => written.toLowerCase() === member.name.toLowerCase()),
		);
		if (!handedOver) waiting.push(name);
	}
	return waiting;
}

export type MemberState = "active" | "standing by" | "paused" | "stopped" | "not started" | "waiting" | "retired";

/** `status` is the agent's status in omp's registry; absent while omp does not know the agent. */
export function memberState(
	member: BoardMember,
	status: string | undefined,
	posted: boolean,
	waiting = false,
): MemberState {
	if (member.retired !== undefined) return "retired";
	if (status === "running") return "active";
	if (waiting) return "waiting";
	if (member.paused !== undefined) return "paused";
	if (status === "aborted") return "stopped";
	if (status !== undefined || posted) return "standing by";
	return "not started";
}

/** Who has written to whom, as a Mermaid flowchart. Every member is a node from the start, so the picture keeps its shape. */
export function mentionGraph(members: readonly Member[], posts: readonly Post[]): string {
	const you = posts.some(post => post.from === USER || post.to.includes(USER));
	const names = [LEAD, ...(you ? [USER] : []), ...members.map(member => member.name)];
	const lines = ["flowchart LR", ...names.map((name, i) => `m${i}["${name === LEAD ? "Lead" : name}"]`)];
	const counts = new Map<string, number>();
	for (const { from, to } of posts) {
		for (const name of to) {
			const a = names.indexOf(from);
			const b = names.indexOf(name);
			if (a >= 0 && b >= 0) counts.set(`${a}:${b}`, (counts.get(`${a}:${b}`) ?? 0) + 1);
		}
	}
	for (const [pair, count] of counts) {
		const [a, b] = pair.split(":");
		lines.push(`m${a} -->|${count}| m${b}`);
	}
	return lines.join("\n");
}
