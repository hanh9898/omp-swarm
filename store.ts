// The board: one append-only JSONL file next to the main session's transcript.
// It is a file because it is the only thing every agent shares: subagents can
// run in other threads, where neither module variables nor `pi.events` reach.

import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
	writeSync,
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

/** Appends entries in one write, so agents that write at the same time never mix their lines. */
export function appendAll(path: string, entries: readonly Entry[]): void {
	if (entries.length === 0) return;
	let block = entries.map(entry => `${JSON.stringify(entry)}\n`).join("");
	for (let attempt = 0; ; attempt++) {
		let file: number;
		try {
			file = openSync(path, "a+");
		} catch (error) {
			if (attempt === 0 && (error as NodeJS.ErrnoException).code === "ENOENT") {
				mkdirSync(dirname(path), { recursive: true });
				continue;
			}
			throw error;
		}
		try {
			const { size } = fstatSync(file);
			if (size > 0) {
				const last = Buffer.alloc(1);
				if (readSync(file, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) block = `\n${block}`;
			}
			const data = Buffer.from(block, "utf8");
			let written = 0;
			while (written < data.length) written += writeSync(file, data, written, data.length - written);
		} finally {
			closeSync(file);
		}
		return;
	}
}

/** One write per entry, so agents that append at the same time never mix their lines. */
export function append(path: string, entry: Entry): void {
	appendAll(path, [entry]);
}

const NAME_AT = /(?<![\p{L}\p{N}_@])@([a-z](?:[\w-]*\w)?)(?![\p{L}\p{N}_]|-[\p{L}\p{N}_]|\/[\p{L}\p{N}_])/giuy;

/** The names written as @name in a text, as written. Code does not count. */
export function namesIn(text: string): string[] {
	if (!text.includes("@")) return [];
	let prose = text;
	if (text.includes("```") || text.includes("~~~")) {
		prose = prose.replace(
			/(`{3,})[\s\S]*?(?:\1|(?![\s\S]))|^ {0,3}(~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\2~*[ \t]*\r?$|(?![\s\S]))/gm,
			" ",
		);
	}
	if (prose.includes("`")) prose = prose.replace(/`[^`\n]*`/g, " ");
	const names: string[] = [];
	let from = 0;
	for (;;) {
		const at = prose.indexOf("@", from);
		if (at < 0) break;
		NAME_AT.lastIndex = at;
		const match = NAME_AT.exec(prose);
		if (match) {
			names.push(match[1]);
			from = NAME_AT.lastIndex;
		} else {
			from = at + 1;
		}
	}
	return names;
}

type AnyMember = Member & { retired?: string };

interface MentionLookup {
	byName: Map<string, AnyMember>;
	groups: Map<string, AnyMember[]>;
	all: string[];
}

function buildLookup(members: readonly AnyMember[]): MentionLookup {
	const byName = new Map<string, AnyMember>();
	const groups = new Map<string, AnyMember[]>();
	const all = [LEAD];
	for (const member of members) {
		const key = member.name.toLowerCase();
		if (!byName.has(key)) byName.set(key, member);
		if (member.retired === undefined) {
			all.push(member.name);
			const group = member.group?.toLowerCase();
			if (group !== undefined) {
				const list = groups.get(group);
				if (list) list.push(member);
				else groups.set(group, [member]);
			}
		}
	}
	return { byName, groups, all };
}

function mentionsFrom(names: readonly string[], lookup: MentionLookup): Mentions {
	const to = new Set<string>();
	const unknown = new Set<string>();
	const retired = new Set<string>();
	for (const name of names) {
		const wanted = name.toLowerCase();
		const named = lookup.byName.get(wanted);
		if (wanted === "lead" || wanted === LEAD.toLowerCase()) to.add(LEAD);
		else if (wanted === "all") for (const id of lookup.all) to.add(id);
		else if (named?.retired !== undefined) retired.add(named.name);
		else if (named) to.add(named.name);
		else {
			const group = lookup.groups.get(wanted);
			if (group) for (const member of group) to.add(member.name);
			else if (wanted === "you" || wanted === "user") to.add(USER);
			else unknown.add(name);
		}
	}
	return { to: [...to], unknown: [...unknown], retired: [...retired] };
}

/**
 * The names a text mentions. Code spans and blocks do not count, nor do
 * e-mail addresses and package scopes (`@scope/name`).
 */
export function mentions(text: string, members: readonly (Member & { retired?: string })[]): Mentions {
	return mentionsFrom(namesIn(text), buildLookup(members));
}

interface BoardIndex {
	/** Author → lowercase name written → ascending post numbers, once per post. */
	handovers: Map<string, Map<string, number[]>>;
	/** Author → ascending post numbers. */
	by: Map<string, number[]>;
	/** Post uid → post number of its first occurrence. */
	uids: Map<string, number>;
}

function emptyIndex(): BoardIndex {
	return { handovers: new Map(), by: new Map(), uids: new Map() };
}

function indexPost(index: BoardIndex, n: number, from: string, uid: string, names: readonly string[]): void {
	const by = index.by.get(from);
	if (by) by.push(n);
	else index.by.set(from, [n]);
	if (!index.uids.has(uid)) index.uids.set(uid, n);
	if (names.length === 0) return;
	let handovers = index.handovers.get(from);
	if (!handovers) {
		handovers = new Map();
		index.handovers.set(from, handovers);
	}
	const seen = new Set<string>();
	for (const written of names) {
		const key = written.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		const list = handovers.get(key);
		if (list) list.push(n);
		else handovers.set(key, [n]);
	}
}

const indexes = new WeakMap<Board, BoardIndex>();

function buildIndex(posts: readonly Post[]): BoardIndex {
	const index = emptyIndex();
	for (const post of posts) indexPost(index, post.n, post.from, post.uid, namesIn(post.text));
	return index;
}

function indexOf(board: Board): BoardIndex {
	let index = indexes.get(board);
	if (!index) {
		index = buildIndex(board.posts);
		indexes.set(board, index);
	}
	return index;
}

/** First index in an ascending list whose value is greater than `value`. */
function upperBound(list: readonly number[], value: number): number {
	let lo = 0;
	let hi = list.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (list[mid] <= value) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** Builds the board from its entries. A new `open` starts over; lines that are not entries are skipped. */
export class BoardFold {
	#board: Board | undefined;
	#index: BoardIndex = emptyIndex();
	#lookup: MentionLookup | undefined;
	#sessions: string[] = [];
	#sessionSet = new Set<string>();
	#names = new Set<string>();

	push(line: string): void {
		if (line.trim() === "") return;
		let entry: Entry;
		try {
			entry = JSON.parse(line) as Entry;
		} catch {
			return;
		}
		if (entry?.t === "session") {
			const path: unknown = entry.path;
			if (typeof path === "string" && path !== "" && !this.#sessionSet.has(path)) {
				this.#sessionSet.add(path);
				this.#sessions.push(path);
			}
		} else if (entry?.t === "member") {
			const name: unknown = entry.name;
			if (typeof name === "string") this.#names.add(name.toLowerCase());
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
			this.#index = emptyIndex();
			this.#lookup = undefined;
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
				this.#lookup = undefined;
				break;
			}
			case "post": {
				const { t: _t, ...post } = entry;
				const names = namesIn(post.text);
				const lookup = this.#lookup ?? (this.#lookup = buildLookup(board.members));
				const { to, unknown, retired } = mentionsFrom(names, lookup);
				const n = board.posts.length + 1;
				board.posts.push({
					n,
					...post,
					to: to.filter(name => name !== post.from),
					unknown,
					retired,
				});
				indexPost(this.#index, n, post.from, post.uid, names);
				break;
			}
			case "retire":
				this.#change(entry.name, { retired: entry.reason });
				break;
			case "state":
				this.#change(entry.name, { paused: entry.paused });
				break;
			case "read": {
				const previous = Object.hasOwn(board.reads, entry.name) ? board.reads[entry.name] : 0;
				board.reads[entry.name] = Math.max(entry.n, previous);
				break;
			}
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
		this.#lookup = undefined;
	}

	/** Sessions and member names seen anywhere in the file, across every `open`. */
	facts(): { sessions: readonly string[]; names: ReadonlySet<string> } {
		return { sessions: this.#sessions, names: this.#names };
	}

	/** A new object each time, holding the same post objects. */
	snapshot(): Board | undefined {
		const board = this.#board;
		if (!board) return undefined;
		const snapshot: Board = {
			...board,
			members: [...board.members],
			posts: [...board.posts],
			reads: { ...board.reads },
			jobs: board.jobs.map(job => ({ ...job, done: job.done && { ...job.done } })),
		};
		indexes.set(snapshot, this.#index);
		return snapshot;
	}
}

export function fold(jsonl: string): Board | undefined {
	const state = new BoardFold();
	for (const line of jsonl.split("\n")) state.push(line);
	return state.snapshot();
}

interface Stamp {
	ino: number;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
}

function stampOf(path: string): Stamp | undefined {
	try {
		const stat = statSync(path);
		return { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
	} catch {
		return undefined;
	}
}

function sameStamp(a: Stamp, b: Stamp): boolean {
	return a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function isENOENT(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** Boards read through {@link load}, least recently used first. */
const boards = new Map<string, BoardFile>();
const BOARD_CACHE_MAX = 4;

/** Forgets every board remembered by {@link load} and {@link roomFacts}. */
export function forgetBoards(): void {
	boards.clear();
}

function boardFile(path: string): BoardFile {
	let file = boards.get(path);
	if (file) {
		boards.delete(path);
		boards.set(path, file);
		return file;
	}
	file = new BoardFile(path);
	boards.set(path, file);
	if (boards.size > BOARD_CACHE_MAX) {
		const oldest = boards.keys().next().value;
		if (oldest !== undefined) boards.delete(oldest);
	}
	return file;
}

export function load(path: string): Board | undefined {
	const stamp = stampOf(path);
	if (!stamp) {
		boards.delete(path);
		return undefined;
	}
	try {
		return boardFile(path).load(stamp);
	} catch (error) {
		if (!isENOENT(error)) throw error;
		boards.delete(path);
		return undefined;
	}
}

/** Session files and lowercase member names seen anywhere in the board file. */
export function roomFacts(path: string): { sessions: readonly string[]; names: ReadonlySet<string> } {
	const stamp = stampOf(path);
	if (!stamp) {
		boards.delete(path);
		return { sessions: [], names: new Set() };
	}
	try {
		return boardFile(path).facts(stamp);
	} catch (error) {
		if (!isENOENT(error)) throw error;
		boards.delete(path);
		return { sessions: [], names: new Set() };
	}
}

/** Resolved room board per raw board path, so a refresh does not read the board again to find its link. */
const links = new Map<string, string>();
/** Raw board paths whose resolved link target was missing when last checked. */
const missingTargets = new Map<string, string>();

/** Forgets a cached link: one raw board path, or all of them after the session changes. */
export function forgetLink(path?: string): void {
	if (path === undefined) {
		links.clear();
		missingTargets.clear();
	} else {
		links.delete(path);
		missingTargets.delete(path);
	}
}

/**
 * Follows `link` entries to the board that holds the room; `path` when there is none or the target is gone.
 * The resolved path is remembered per raw path, including for a board with no link.
 */
export function linkedBoard(path: string, seen = new Set<string>()): string {
	if (seen.has(path)) return path;
	const gone = missingTargets.get(path);
	if (gone !== undefined) {
		if (!existsSync(gone)) return path;
		missingTargets.delete(path);
		links.delete(path);
	}
	const cached = links.get(path);
	if (cached !== undefined && (cached === path || existsSync(cached))) return cached;
	if (!existsSync(path)) {
		links.set(path, path);
		missingTargets.delete(path);
		return path;
	}
	seen.add(path);
	let target: string | undefined;
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (!isENOENT(error)) throw error;
		links.delete(path);
		missingTargets.delete(path);
		return path;
	}
	for (const line of text.split("\n")) {
		if (!line.startsWith('{"t":"link"')) continue;
		try {
			const entry = JSON.parse(line) as Entry;
			if (entry.t === "link") target = entry.path;
		} catch {
			// A line cut short links nowhere.
		}
	}
	if (target === undefined) {
		links.set(path, path);
		missingTargets.delete(path);
		return path;
	}
	if (!existsSync(target)) {
		missingTargets.set(path, target);
		return path;
	}
	const resolved = linkedBoard(target, seen);
	missingTargets.delete(path);
	links.set(path, resolved);
	return resolved;
}

/** The posts `name` has not read yet. Its own posts do not count. */
export function unreadPosts(board: Board, name: string): Post[] {
	const member = board.members.findLast(known => known.name === name);
	const read = (Object.hasOwn(board.reads, name) ? board.reads[name] : undefined) ?? member?.since ?? 0;
	return board.posts.slice(Math.max(0, Math.floor(read))).filter(post => post.from !== name);
}

/** How many posts `name` has not read yet; its own posts do not count. */
export function unreadCount(board: Board, name: string): number {
	const member = board.members.findLast(known => known.name === name);
	const read = (Object.hasOwn(board.reads, name) ? board.reads[name] : undefined) ?? member?.since ?? 0;
	const start = Math.max(0, Math.floor(read));
	const total = Math.max(0, board.posts.length - start);
	if (total === 0) return 0;
	const by = indexOf(board).by.get(name);
	if (!by) return total;
	const first = upperBound(by, start);
	const stop = upperBound(by, board.posts.length);
	return total - (stop - first);
}

/** The last post `name` wrote on this board, if any. */
export function lastPostOf(board: Board, name: string): Post | undefined {
	const by = indexOf(board).by.get(name);
	if (!by) return undefined;
	const at = upperBound(by, board.posts.length) - 1;
	return at >= 0 ? board.posts[by[at] - 1] : undefined;
}

/** Whether `name` wrote any post on this board. */
export function hasPosted(board: Board, name: string): boolean {
	const by = indexOf(board).by.get(name);
	return by !== undefined && by.length > 0 && by[0] <= board.posts.length;
}

/** The post with this uid on this board, if any. */
export function postByUid(board: Board, uid: string): Post | undefined {
	const n = indexOf(board).uids.get(uid);
	if (n === undefined || n > board.posts.length) return undefined;
	return board.posts[n - 1];
}

/** Post numbers by `from` that mention `name`, up to this snapshot's last post, ascending. */
export function handoversTo(board: Board, from: string, name: string): readonly number[] {
	const list = indexOf(board).handovers.get(from)?.get(name.toLowerCase());
	if (!list) return [];
	return list.slice(0, upperBound(list, board.posts.length));
}

/** Follows a board file, reading only what was added since the last look. */
export class BoardFile {
	readonly path: string;
	#fold = new BoardFold();
	#offset = 0;
	/** The last bytes before `#offset`, to notice a file that was cut and rewritten. */
	#tail = Buffer.alloc(0);
	#ino = 0;
	#stamp: Stamp | undefined;
	#board: Board | undefined;
	/** A result read from a file with bytes after its last newline, kept for that exact file state. */
	#partial: { board: Board | undefined; facts: { sessions: readonly string[]; names: ReadonlySet<string> } } | undefined;

	constructor(path: string) {
		this.path = path;
	}

	/** The board from the last look, without reading the file again. */
	current(): Board | undefined {
		return this.#board;
	}

	#reset(ino: number): void {
		this.#fold = new BoardFold();
		this.#offset = 0;
		this.#tail = Buffer.alloc(0);
		this.#ino = ino;
		this.#board = undefined;
		this.#partial = undefined;
	}

	/** Adds the complete lines in `chunk[0, end)` and keeps the last 64 bytes before the new offset. */
	#advance(chunk: Buffer, end: number): void {
		this.#offset += end;
		const added = chunk.subarray(0, end);
		const tail = added.length >= 64 ? added.subarray(added.length - 64) : Buffer.concat([this.#tail, added]).subarray(-64);
		this.#tail = Buffer.from(tail);
		for (const line of chunk.toString("utf8", 0, end).split("\n")) this.#fold.push(line);
	}

	/** Reads up to `length` bytes at `position` from an open file; shorter when the file ends early. */
	#readAt(fd: number, position: number, length: number): Buffer {
		const buffer = Buffer.alloc(length);
		let filled = 0;
		while (filled < length) {
			const read = readSync(fd, buffer, filled, length - filled, position + filled);
			if (read <= 0) break;
			filled += read;
		}
		return filled === length ? buffer : buffer.subarray(0, filled);
	}

	/** Whether the bytes just before `#offset` in this open file are still the ones that were read. */
	#tailMatches(fd: number): boolean {
		if (this.#tail.length === 0) return true;
		const seen = this.#readAt(fd, this.#offset - this.#tail.length, this.#tail.length);
		return seen.length === this.#tail.length && seen.equals(this.#tail);
	}

	/** The board after new lines were read; `undefined` when nothing changed. */
	refresh(): Board | undefined {
		const stamp = stampOf(this.path);
		if (!stamp) {
			this.#reset(0);
			this.#stamp = undefined;
			return undefined;
		}
		let fd: number;
		try {
			fd = openSync(this.path, "r");
		} catch (error) {
			if (!isENOENT(error)) throw error;
			this.#reset(0);
			this.#stamp = undefined;
			return undefined;
		}
		try {
			const stat = fstatSync(fd);
			const current: Stamp = { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
			const same = current.ino === this.#ino && current.size >= this.#offset && this.#tailMatches(fd);
			if (!same) {
				this.#reset(current.ino);
				if (current.size === 0) {
					this.#stamp = current;
					return undefined;
				}
			} else if (current.size === this.#offset) {
				this.#stamp = current;
				return undefined;
			}
			const chunk = this.#readAt(fd, this.#offset, current.size - this.#offset);
			// A line still being written waits for the next look.
			const end = chunk.lastIndexOf(0x0a, chunk.length - 1) + 1;
			if (end === 0) {
				this.#stamp = undefined;
				return undefined;
			}
			this.#advance(chunk, end);
			const board = this.#fold.snapshot();
			this.#board = board;
			this.#stamp = this.#offset === current.size ? current : undefined;
			return board;
		} catch (error) {
			if (!isENOENT(error)) throw error;
			this.#reset(0);
			this.#stamp = undefined;
			return undefined;
		} finally {
			closeSync(fd);
		}
	}

	/**
	 * Reads the file for {@link load} with a stat already taken: unchanged stamps return the same object,
	 * appended bytes are read from `#offset`, and anything else starts over.
	 */
	load(stamp: Stamp): Board | undefined {
		const state = this.#sync(stamp);
		if (state === "partial") return this.#partial?.board;
		return this.#board;
	}

	/** Sessions and member names for {@link roomFacts}, read with the same rules as {@link load}. */
	facts(stamp: Stamp): { sessions: readonly string[]; names: ReadonlySet<string> } {
		const state = this.#sync(stamp);
		if (state === "partial") return this.#partial?.facts ?? { sessions: [], names: new Set() };
		return this.#fold.facts();
	}

	#sync(stamp: Stamp): "cached" | "partial" | "clean" {
		if (this.#stamp !== undefined && sameStamp(this.#stamp, stamp)) return this.#partial ? "partial" : "cached";
		const fd = openSync(this.path, "r");
		try {
			this.#partial = undefined;
			const stat = fstatSync(fd);
			const current: Stamp = { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
			const append =
				this.#stamp !== undefined &&
				current.ino === this.#ino &&
				current.size > this.#offset &&
				this.#tailMatches(fd);
			if (!append) {
				this.#reset(current.ino);
				if (current.size === 0) {
					this.#stamp = current;
					return "clean";
				}
			}
			const length = current.size - this.#offset;
			if (length <= 0) {
				this.#stamp = undefined;
				return "clean";
			}
			const chunk = this.#readAt(fd, this.#offset, length);
			const read = chunk.length;
			const end = chunk.lastIndexOf(0x0a, read - 1) + 1;
			if (end < read || this.#offset + read < current.size) {
				// Bytes after the last newline count, as in `fold` of the whole file; keep the result for this exact
				// stamp and start over from scratch if the file changes.
				const text =
					!append && read === current.size
						? chunk.toString("utf8", 0, read)
						: this.#readAt(fd, 0, current.size).toString("utf8");
				const state = new BoardFold();
				for (const line of text.split("\n")) state.push(line);
				const board = state.snapshot();
				const facts = state.facts();
				this.#reset(current.ino);
				this.#partial = { board, facts };
				this.#stamp = current;
				this.#board = board;
				return "partial";
			}
			this.#advance(chunk, end);
			this.#board = this.#fold.snapshot();
			this.#stamp = current;
			return "clean";
		} finally {
			closeSync(fd);
		}
	}
}

/** Lowercase names of every member any board of this file ever had. */
export function usedNames(path: string): Set<string> {
	return new Set(roomFacts(path).names);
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
	const handovers = indexOf(board).handovers;
	const wanted = member.name.toLowerCase();
	const limit = Math.min(upTo, board.posts.length);
	for (const name of member.after ?? []) {
		const other = board.members.find(known => known.name === name);
		if (other?.retired !== undefined) continue;
		const list = handovers.get(name)?.get(wanted);
		const at = list ? upperBound(list, member.assigned) : 0;
		if (!list || at >= list.length || list[at] > limit) waiting.push(name);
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
	const positions = new Map<string, number>();
	for (let i = 0; i < names.length; i++) if (!positions.has(names[i])) positions.set(names[i], i);
	const counts = new Map<string, number>();
	for (const { from, to } of posts) {
		const a = positions.get(from);
		if (a === undefined) continue;
		for (const name of to) {
			const b = positions.get(name);
			if (b === undefined) continue;
			const key = `${a}:${b}`;
			counts.set(key, (counts.get(key) ?? 0) + 1);
		}
	}
	for (const [pair, count] of counts) {
		const [a, b] = pair.split(":");
		lines.push(`m${a} -->|${count}| m${b}`);
	}
	return lines.join("\n");
}
