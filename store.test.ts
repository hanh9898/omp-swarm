import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultsText, loadConfig, mergeLists } from "./config";
import * as store from "./store";
import type { Entry, Member } from "./store";

const root = mkdtempSync(join(tmpdir(), "omp-swarm-store-test-"));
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
const post = (from: string, text: string, uid = `${from}:${text}`): Entry => ({ t: "post", ts: 1, uid, from, text });

describe("unreadPosts", () => {
	test("leaves out the reader's own posts and everything up to its read mark", () => {
		const board = store.fold(
			lines(
				open(),
				{ t: "member", ts: 1, ...member("A") },
				{ t: "member", ts: 1, ...member("B") },
				post("A", "one"),
				post("B", "two"),
				post("A", "three"),
				{ t: "read", ts: 2, name: "A", n: 1 },
			),
		);
		expect(board).toBeDefined();
		expect(store.unreadPosts(board!, "A").map(({ n }) => n)).toEqual([2]);
		expect(store.unreadPosts(board!, "B").map(({ n }) => n)).toEqual([1, 3]);
		expect(store.unreadPosts(board!, "C").map(({ n }) => n)).toEqual([1, 2, 3]);
	});

	test("a reader named constructor keeps its own read mark", () => {
		const board = store.fold(
			lines(
				open(),
				post("Main", "one"),
				post("Main", "two"),
				post("Main", "three"),
				{ t: "read", ts: 2, name: "constructor", n: 2 },
				{ t: "read", ts: 3, name: "constructor", n: 1 },
			),
		)!;
		expect(Object.getOwnPropertyDescriptor(board.reads, "constructor")?.value).toBe(2);
		expect(store.unreadPosts(board, "constructor").map(({ n }) => n)).toEqual([3]);
		expect(store.unreadCount(board, "constructor")).toBe(1);
	});
});

describe("mentions", () => {
	const members = [member("Parser"), member("Fix1")];
	const to = (text: string) => store.mentions(text, members).to;

	test("code blocks fenced with tildes do not mention anyone", () => {
		expect(to("~~~\n@Parser\n~~~\n@Fix1")).toEqual(["Fix1"]);
		expect(to("~~~ts\n@Parser\n~~~")).toEqual([]);
		expect(to("  ~~~\n@Parser\n  ~~~")).toEqual([]);
	});

	test("a longer backtick fence keeps a shorter one inside it", () => {
		expect(to("````\n```\n@Parser\n```\n````\n@Fix1")).toEqual(["Fix1"]);
	});

	test("tildes inside a sentence are not a fence", () => {
		expect(to("it takes ~~~5 min @Parser")).toEqual(["Parser"]);
	});

	test("a tilde fence closes only on a fence at least as long", () => {
		expect(to("~~~~\n@Parser\n~~~\n@Parser\n~~~~\n@Fix1")).toEqual(["Fix1"]);
	});

	test("a mention must not be glued to a word, including Vietnamese words", () => {
		expect(to("nhờ@Parser")).toEqual([]);
		expect(to("nhờ @Parser")).toEqual(["Parser"]);
		expect(to("@Parserđã")).toEqual([]);
		expect(to("@Parser đã")).toEqual(["Parser"]);
	});

	test("punctuation next to a mention does not hide it", () => {
		expect(to("Done.@Parser")).toEqual(["Parser"]);
		expect(to("@Parser.@Fix1")).toEqual(["Parser", "Fix1"]);
		expect(to("-@Parser")).toEqual(["Parser"]);
		expect(to("(@Parser), @Fix1!")).toEqual(["Parser", "Fix1"]);
	});
});

describe("namesIn", () => {
	test("returns names as written and skips code", () => {
		expect(store.namesIn("hi @Release, `@Checker`\n```\n@Parser\n```\n@fix1")).toEqual(["Release", "fix1"]);
	});
});

describe("waitsFor", () => {
	const board = (entries: Entry[]) => store.fold(lines(open(), ...entries))!;
	const release = (after?: string[]): Entry => ({
		t: "member",
		ts: 1,
		...member("Release", after ? { after } : {}),
	});

	test("waits for a member that has not handed over yet", () => {
		const b = board([{ t: "member", ts: 1, ...member("Checker") }, release(["Checker"])]);
		expect(store.waitsFor(b, b.members[1])).toEqual(["Checker"]);
		expect(store.waitsFor(b, b.members[0])).toEqual([]);
	});

	test("a post that mentions the waiting member by name ends the wait, even in another case", () => {
		const b = board([
			{ t: "member", ts: 1, ...member("Checker") },
			release(["Checker"]),
			post("Checker", "done, @release can start"),
		]);
		expect(store.waitsFor(b, b.members[1])).toEqual([]);
	});

	test("a mention in code, through @all or a group does not end the wait", () => {
		const b = board([
			{ t: "member", ts: 1, ...member("Checker") },
			{ t: "member", ts: 1, ...member("Other", { group: "Fix" }) },
			release(["Checker"]),
			post("Checker", "`@Release` and\n```\n@Release\n```"),
			post("Checker", "@all @Fix"),
		]);
		expect(store.waitsFor(b, b.members[2])).toEqual(["Checker"]);
	});

	test("a retired member no longer holds anyone back", () => {
		const b = board([
			{ t: "member", ts: 1, ...member("Checker") },
			release(["Checker"]),
			{ t: "retire", ts: 2, name: "Checker", reason: "gone" },
		]);
		expect(store.waitsFor(b, b.members[1])).toEqual([]);
	});

	test("only posts up to upTo count", () => {
		const b = board([
			{ t: "member", ts: 1, ...member("Checker") },
			release(["Checker"]),
			post("Checker", "@Release go"),
		]);
		expect(store.waitsFor(b, b.members[1], 0)).toEqual(["Checker"]);
		expect(store.waitsFor(b, b.members[1], 1)).toEqual([]);
	});
});

describe("memberState", () => {
	const m = { ...member("Release"), openedAt: 1, since: 0, assigned: 0 };

	test("a member that waits for someone is waiting, not not started", () => {
		expect(store.memberState(m, undefined, false, true)).toBe("waiting");
		expect(store.memberState(m, undefined, false)).toBe("not started");
		expect(store.memberState(m, "idle", false, true)).toBe("waiting");
		expect(store.memberState(m, undefined, true, true)).toBe("waiting");
	});
});

describe("room and jobs", () => {
	const at = (n: number) => ({ t: "post" as const, ts: n, uid: `p${n}`, from: "A", text: `post ${n}` });

	test("a room carries on from one job to the next", () => {
		const board = store.fold(
			lines(
				open("First"),
				{ t: "member", ts: 1, ...member("A") },
				at(1),
				{ t: "job", ts: 2, title: "Second", task: "next" },
				at(2),
				{ t: "done", ts: 3, score: 8, why: "good" },
			),
		)!;
		expect(board.jobs).toHaveLength(2);
		expect(board.jobs[0]).toMatchObject({ title: "First", from: 0, done: { at: 1 } });
		expect(board.jobs[0].done?.score).toBeUndefined();
		expect(board.jobs[1]).toMatchObject({ title: "Second", task: "next", from: 1, done: { at: 2, score: 8, why: "good" } });
		expect(board.title).toBe("Second");
		expect(board.task).toBe("next");
		expect(store.activeJob(board)).toBeUndefined();
	});

	test("an open with no task starts no job", () => {
		const board = store.fold(lines({ t: "open", ts: 1, title: "Room", task: "" }))!;
		expect(board.jobs).toEqual([]);
		expect(store.activeJob(board)).toBeUndefined();
	});

	test("room off and on turns the mode off and back on", () => {
		const off = store.fold(lines(open(), { t: "room", ts: 2, on: false }))!;
		expect(off.closed?.ts).toBe(2);
		const on = store.fold(lines(open(), { t: "room", ts: 2, on: false }, { t: "room", ts: 3, on: true }))!;
		expect(on.closed).toBeUndefined();
	});

	test("a room closed by v0.1.3 opens again, and its job stays done", () => {
		const board = store.fold(
			lines(open(), at(1), { t: "close", ts: 2, score: 7, why: "ok" }, { t: "room", ts: 3, on: true }),
		)!;
		expect(board.closed).toBeUndefined();
		expect(board.jobs[0].done).toMatchObject({ at: 1, score: 7, why: "ok" });
		expect(store.activeJob(board)).toBeUndefined();
	});

	test("giving the same name new work replaces the assignment and keeps since and paused", () => {
		const board = store.fold(
			lines(
				open(),
				{ t: "member", ts: 1, ...member("A", { owns: "old files" }) },
				{ t: "state", ts: 2, name: "A", paused: "rate limited" },
				at(1),
				{ t: "member", ts: 3, ...member("A", { owns: "new files" }) },
			),
		)!;
		expect(board.members).toHaveLength(1);
		expect(board.members[0]).toMatchObject({ owns: "new files", since: 0, assigned: 1, paused: "rate limited" });
	});

	test("a handover from the previous job does not unlock the next one", () => {
		const board = store.fold(
			lines(
				open(),
				{ t: "member", ts: 1, ...member("Checker") },
				{ t: "member", ts: 1, ...member("Release", { after: ["Checker"] }) },
				post("Checker", "@Release go"),
				{ t: "job", ts: 2, title: "Second", task: "next" },
				{ t: "member", ts: 3, ...member("Release", { after: ["Checker"] }) },
			),
		)!;
		const release = board.members.find(known => known.name === "Release")!;
		expect(release.assigned).toBe(1);
		expect(store.waitsFor(board, release)).toEqual(["Checker"]);
	});

	test("a member that joins after a job has no unread posts from before it", () => {
		const board = store.fold(
			lines(
				open(),
				{ t: "member", ts: 1, ...member("A") },
				at(1),
				at(2),
				{ t: "job", ts: 3, title: "Second", task: "next" },
				{ t: "member", ts: 4, ...member("B") },
				at(3),
			),
		)!;
		const b = board.members.find(known => known.name === "B")!;
		expect(b.since).toBe(2);
		expect(store.unreadPosts(board, "B").map(({ n }) => n)).toEqual([3]);
	});

	test("@You reaches the user, and @all leaves the user out", () => {
		const members = [member("Parser")];
		expect(store.mentions("@You and @you and @user", members).to).toEqual([store.USER]);
		expect(store.mentions("@all", members).to).not.toContain(store.USER);
	});

	test("a member or group already named User or You keeps the mention on old boards", () => {
		expect(store.mentions("@User go", [member("User")]).to).toEqual(["User"]);
		expect(store.mentions("@You go", [member("You")]).to).toEqual(["You"]);
		expect(store.mentions("@User go", [member("A", { group: "User" })]).to).toEqual(["A"]);
		expect(store.mentions("@User go", [member("Parser")]).to).toEqual([store.USER]);
	});

	test("the mention graph has a You node only when the user is on it", () => {
		const members = [member("Parser")];
		const quiet = store.mentionGraph(members, store.fold(lines(open(), post("Parser", "hi")))!.posts);
		expect(quiet).not.toContain('["You"]');
		const loud = store.mentionGraph(members, store.fold(lines(open(), post("Parser", "@You hi")))!.posts);
		expect(loud).toContain('["You"]');
		expect(loud).toContain("-->|1|");
	});

	test("the user counts as the coordinator for ping-pong", () => {
		const members: Entry[] = [
			{ t: "member", ts: 1, ...member("A") },
			{ t: "member", ts: 1, ...member("B") },
		];
		const posts = store.fold(
			lines(open(), ...members, post("A", "@B one"), post("B", "@A two"), post("A", "@B three")),
		)!.posts;
		expect(store.pingPong(posts, 3)).toEqual(["A", "B"]);
		// A post from the user to one of the pair starts the count again, as one from the lead does.
		const answered = store.fold(
			lines(
				open(),
				...members,
				post("A", "@B one"),
				post("B", "@A two"),
				post(store.USER, "@A stop"),
				post("A", "@B three"),
				post("B", "@A four"),
				post("A", "@B five"),
			),
		)!.posts;
		expect(store.pingPong(answered, 4)).toBeUndefined();
		// A post from the user never counts as the pair talking to each other.
		const fromUser = store.fold(
			lines(open(), ...members, post("A", "@B one"), post("B", "@A two"), post(store.USER, "@A three")),
		)!.posts;
		expect(store.pingPong(fromUser, 3)).toBeUndefined();
	});
});

describe("BoardFile", () => {
	test("notices a file that was cut and rewritten before the next look", () => {
		const path = join(freshDir(), "board.jsonl");
		const file = new store.BoardFile(path);
		store.append(path, open("first"));
		store.append(path, post("A", "one"));
		expect(file.refresh()?.title).toBe("first");

		truncateSync(path, 0);
		store.append(path, open("second"));
		for (let i = 0; i < 10; i++) store.append(path, post("B", `two ${i}`));
		const board = file.refresh();
		expect(board?.title).toBe("second");
		expect(board?.posts).toHaveLength(10);
	});

	test("starts over after the file is cut to nothing", () => {
		const path = join(freshDir(), "board.jsonl");
		const file = new store.BoardFile(path);
		store.append(path, open("first"));
		store.append(path, post("A", "one"));
		expect(file.refresh()?.posts).toHaveLength(1);

		truncateSync(path, 0);
		expect(file.refresh()).toBeUndefined();
		store.append(path, open("second"));
		expect(file.refresh()?.title).toBe("second");
	});
});

describe("load and appendAll", () => {
	test("appendAll with no entries does nothing", () => {
		const path = join(freshDir(), "missing", "board.jsonl");
		store.appendAll(path, []);
		expect(fs.existsSync(path)).toBe(false);
	});

	test("load returns the same board while the file is unchanged, without opening it", () => {
		const path = join(freshDir(), "board.jsonl");
		store.appendAll(path, [open(), post("A", "one"), post("B", "two")]);
		store.forgetBoards();
		const first = store.load(path);
		expect(first?.posts).toHaveLength(2);
		const openSpy = spyOn(fs, "openSync");
		const readSpy = spyOn(fs, "readSync");
		const readFileSpy = spyOn(fs, "readFileSync");
		const statSpy = spyOn(fs, "statSync");
		try {
			for (let i = 0; i < 100; i++) expect(store.load(path)).toBe(first);
			expect(openSpy.mock.calls.filter(call => String(call[0]) === path)).toHaveLength(0);
			expect(readSpy).not.toHaveBeenCalled();
			expect(readFileSpy.mock.calls.filter(call => String(call[0]) === path)).toHaveLength(0);
			expect(statSpy.mock.calls.filter(call => String(call[0]) === path)).toHaveLength(100);
		} finally {
			openSpy.mockRestore();
			readSpy.mockRestore();
			readFileSpy.mockRestore();
			statSpy.mockRestore();
		}
	});

	test("a new post reads only the new bytes and the 64 before them", () => {
		const path = join(freshDir(), "board.jsonl");
		const entries: Entry[] = [open()];
		for (let i = 0; i < 20; i++) entries.push(post("A", `message ${i} ${"x".repeat(20)}`));
		store.appendAll(path, entries);
		store.forgetBoards();
		const first = store.load(path)!;
		const entry = post("B", "fresh");
		store.append(path, entry);
		const readSpy = spyOn(fs, "readSync");
		let next: store.Board | undefined;
		let total = 0;
		try {
			next = store.load(path);
			total = readSpy.mock.calls.reduce((sum, call) => sum + Number((call as unknown[])[3]), 0);
		} finally {
			readSpy.mockRestore();
		}
		expect(next).not.toBe(first);
		expect(next!.posts).toHaveLength(first.posts.length + 1);
		const bytes = Buffer.byteLength(`${JSON.stringify(entry)}\n`);
		expect(total).toBe(bytes + 64);
	});

	test("notices every change to the file on the next load", () => {
		const path = join(freshDir(), "board.jsonl");
		const check = (expected?: string) => {
			const onDisk = fs.existsSync(path) ? store.fold(readFileSync(path, "utf8")) : undefined;
			expect(store.load(path)).toEqual(onDisk);
			if (expected !== undefined) expect(onDisk?.title).toBe(expected);
		};
		store.appendAll(path, [open("one"), post("A", "hello")]);
		check("one");

		truncateSync(path, 20);
		check();
		store.appendAll(path, [open("two"), post("B", "hi")]);
		check("two");

		rmSync(path);
		check();
		store.appendAll(path, [open("three"), post("C", "back")]);
		check("three");

		const replacement = join(freshDir(), "replacement.jsonl");
		store.appendAll(replacement, [open("four"), post("D", "renamed")]);
		renameSync(replacement, path);
		check("four");

		// Same size, different content and time.
		const before = readFileSync(path, "utf8");
		const changed = before.replace('"title":"four"', '"title":"five"');
		expect(changed).not.toBe(before);
		writeFileSync(path, changed);
		const later = new Date(Date.now() + 5000);
		utimesSync(path, later, later);
		check("five");

		// A line being written, then finished.
		const line = `${JSON.stringify(post("E", "half"))}\n`;
		appendFileSync(path, line.slice(0, 25));
		check("five");
		appendFileSync(path, line.slice(25));
		check("five");
		expect(store.load(path)?.posts.at(-1)?.text).toBe("half");

		// A last line without its newline still counts, as in fold.
		appendFileSync(path, JSON.stringify(post("F", "no newline")));
		check("five");
		expect(store.load(path)?.posts.at(-1)?.text).toBe("no newline");
	});

	test("a trailing unfinished line is read once and kept for the same file state", () => {
		const path = join(freshDir(), "board.jsonl");
		store.appendAll(path, [open(), post("A", "one")]);
		const line = `${JSON.stringify(post("A", "half"))}\n`;
		appendFileSync(path, line.slice(0, 25));
		store.forgetBoards();
		const openSpy = spyOn(fs, "openSync");
		const readSpy = spyOn(fs, "readSync");
		const readFileSpy = spyOn(fs, "readFileSync");
		let first: store.Board | undefined;
		try {
			first = store.load(path);
			expect(first?.posts.map(({ text }) => text)).toEqual(["one"]);
			for (let i = 0; i < 100; i++) expect(store.load(path)).toBe(first);
			expect(openSpy.mock.calls.filter(call => String(call[0]) === path)).toHaveLength(1);
			expect(readSpy.mock.calls.filter(call => call[0] !== undefined)).toHaveLength(1);
			expect(readFileSpy.mock.calls.filter(call => String(call[0]) === path)).toHaveLength(0);
		} finally {
			openSpy.mockRestore();
			readSpy.mockRestore();
			readFileSpy.mockRestore();
		}
		// Finishing the line is seen at once and matches folding the whole file.
		appendFileSync(path, line.slice(25));
		const next = store.load(path)!;
		expect(next).not.toBe(first);
		expect(next).toEqual(store.fold(readFileSync(path, "utf8"))!);
		expect(next.posts.map(({ text }) => text)).toEqual(["one", "half"]);
	});

	test("roomFacts shares the cache, sees member and session lines anywhere, and notices changes", () => {
		const path = join(freshDir(), "board.jsonl");
		store.appendAll(path, [
			{ t: "session", ts: 1, path: "/tmp/session-one.jsonl" },
			{ t: "member", ts: 1, ...member("Before") },
			open("first"),
			{ t: "member", ts: 2, ...member("During") },
			open("second"),
			{ t: "session", ts: 3, path: "/tmp/session-two.jsonl" },
			{ t: "member", ts: 4, ...member("After") },
		]);
		store.forgetBoards();
		expect([...store.usedNames(path)]).toEqual(["before", "during", "after"]);
		const facts = store.roomFacts(path);
		expect(facts.sessions).toEqual(["/tmp/session-one.jsonl", "/tmp/session-two.jsonl"]);
		const openSpy = spyOn(fs, "openSync");
		try {
			for (let i = 0; i < 20; i++) {
				expect(store.roomFacts(path).names).toBe(facts.names);
				expect(store.roomFacts(path).sessions).toBe(facts.sessions);
			}
			expect(openSpy.mock.calls.filter(call => String(call[0]) === path)).toHaveLength(0);
		} finally {
			openSpy.mockRestore();
		}
		store.append(path, { t: "member", ts: 5, ...member("Later") });
		expect([...store.usedNames(path)]).toEqual(["before", "during", "after", "later"]);

		// An unfinished trailing line is folded once and kept for the same file state.
		const cutPath = join(freshDir(), "cut.jsonl");
		store.appendAll(cutPath, [open(), { t: "member", ts: 1, ...member("Alpha") }]);
		const cutLine = `${JSON.stringify({ t: "member", ts: 2, ...member("Beta") })}\n`;
		appendFileSync(cutPath, cutLine.slice(0, 20));
		store.forgetBoards();
		const partial = store.roomFacts(cutPath);
		expect([...partial.names]).toEqual(["alpha"]);
		const cutOpen = spyOn(fs, "openSync");
		try {
			for (let i = 0; i < 20; i++) expect(store.roomFacts(cutPath).names).toBe(partial.names);
			expect(cutOpen.mock.calls.filter(call => String(call[0]) === cutPath)).toHaveLength(0);
		} finally {
			cutOpen.mockRestore();
		}
		appendFileSync(cutPath, cutLine.slice(20));
		expect([...store.roomFacts(cutPath).names]).toEqual(["alpha", "beta"]);
	});

	test("appendAll from two processes at once never mixes lines", async () => {
		const path = join(freshDir(), "board.jsonl");
		store.appendAll(path, [open()]);
		const script = `
			const { appendAll } = await import(${JSON.stringify(join(import.meta.dir, "store.ts"))});
			const path = ${JSON.stringify(path)};
			const id = process.argv.at(-1);
			for (let i = 0; i < 60; i++) {
				appendAll(path, [0, 1, 2].map(j => ({ t: "post", ts: i, uid: id + ":" + i + ":" + j, from: id, text: "x".repeat(500) })));
			}
		`;
		const writers = ["a", "b"].map(id => Bun.spawn([process.execPath, "-e", script, id], { stderr: "inherit" }));
		expect(await Promise.all(writers.map(writer => writer.exited))).toEqual([0, 0]);
		const raw = readFileSync(path, "utf8");
		const rows = raw.split("\n").filter(line => line !== "");
		expect(rows).toHaveLength(361);
		expect(rows.every(line => {
			try {
				JSON.parse(line);
				return true;
			} catch {
				return false;
			}
		})).toBe(true);
		const board = store.load(path)!;
		expect(board.posts.map(({ n }) => n)).toEqual(Array.from({ length: 360 }, (_, i) => i + 1));
		expect(new Set(board.posts.map(({ uid }) => uid)).size).toBe(360);
	});
});

describe("a file deleted after stat", () => {
	const deleteOnOpen = (path: string) => {
		const realOpen = fs.openSync as (file: fs.PathLike, flags?: string | number, mode?: number) => number;
		let deleted = false;
		const spy = spyOn(fs, "openSync");
		spy.mockImplementation(((file: fs.PathLike, flags?: string | number, mode?: number) => {
			if (!deleted && String(file) === path) {
				deleted = true;
				rmSync(path);
			}
			return realOpen(file, flags, mode);
		}) as typeof fs.openSync);
		return spy;
	};

	const deleteOnRead = (path: string) => {
		const realRead = fs.readFileSync as (file: fs.PathLike, encoding?: BufferEncoding) => string;
		let deleted = false;
		const spy = spyOn(fs, "readFileSync");
		spy.mockImplementation(((file: fs.PathLike, encoding?: BufferEncoding) => {
			if (!deleted && String(file) === path) {
				deleted = true;
				rmSync(path);
			}
			return realRead(file, encoding ?? "utf8");
		}) as typeof fs.readFileSync);
		return spy;
	};

	test("load and roomFacts treat a file deleted before the first open as absent", () => {
		const path = join(freshDir(), "board.jsonl");
		const entries: Entry[] = [open("Room"), { t: "member", ts: 1, ...member("Alpha") }, post("Alpha", "hi")];
		store.appendAll(path, entries);
		store.forgetBoards();
		const spy = deleteOnOpen(path);
		try {
			expect(store.load(path)).toBeUndefined();
			expect([...store.roomFacts(path).names]).toEqual([]);
			expect(store.roomFacts(path).sessions).toEqual([]);
		} finally {
			spy.mockRestore();
		}
		store.appendAll(path, entries);
		expect(store.load(path)).toEqual(store.fold(readFileSync(path, "utf8"))!);
		expect([...store.usedNames(path)]).toEqual(["alpha"]);
	});

	test("load and roomFacts treat a file deleted during an incremental read as absent", () => {
		const path = join(freshDir(), "board.jsonl");
		const entries: Entry[] = [open("Room"), post("Alpha", "x".repeat(80))];
		store.appendAll(path, entries);
		store.forgetBoards();
		expect(store.load(path)?.posts).toHaveLength(1);
		const fresh = post("Alpha", "new");
		store.append(path, fresh);
		const spy = deleteOnOpen(path);
		try {
			expect(store.load(path)).toBeUndefined();
			expect([...store.roomFacts(path).names]).toEqual([]);
		} finally {
			spy.mockRestore();
		}
		store.appendAll(path, [...entries, fresh]);
		expect(store.load(path)).toEqual(store.fold(readFileSync(path, "utf8"))!);
	});

	test("an unfinished last line is read from the opened file, and a delete before open is absent", () => {
		const path = join(freshDir(), "board.jsonl");
		store.appendAll(path, [open("Room"), post("Alpha", "one")]);
		store.forgetBoards();
		expect(store.load(path)?.posts).toHaveLength(1);
		appendFileSync(path, '{"t":"post","ts":1,"uid":"cut","from":"Alpha","text":"half');
		const spy = deleteOnOpen(path);
		try {
			expect(store.load(path)).toBeUndefined();
			expect([...store.roomFacts(path).names]).toEqual([]);
		} finally {
			spy.mockRestore();
		}
		// The file comes back with the unfinished line: load matches folding the whole file.
		store.appendAll(path, [open("Room"), post("Alpha", "one")]);
		appendFileSync(path, '{"t":"post","ts":1,"uid":"cut","from":"Alpha","text":"half');
		store.forgetBoards();
		const board = store.load(path)!;
		expect(board.posts.map(({ text }) => text)).toEqual(["one"]);
		expect(board).toEqual(store.fold(readFileSync(path, "utf8"))!);
	});

	test("a file deleted after it is opened still yields one whole board", () => {
		const path = join(freshDir(), "board.jsonl");
		store.appendAll(path, [open("Room"), post("Alpha", "one")]);
		store.forgetBoards();
		const realRead = fs.readSync as (...args: unknown[]) => number;
		let deleted = false;
		const spy = spyOn(fs, "readSync");
		spy.mockImplementation(((...args: unknown[]) => {
			if (!deleted) {
				deleted = true;
				rmSync(path);
			}
			return realRead(...args);
		}) as typeof fs.readSync);
		let board: store.Board | undefined;
		try {
			board = store.load(path);
		} finally {
			spy.mockRestore();
		}
		expect(board?.title).toBe("Room");
		expect(board?.posts).toHaveLength(1);
		expect(store.load(path)).toBeUndefined();
	});

	test("BoardFile.refresh treats a file deleted after stat as absent", () => {
		const path = join(freshDir(), "board.jsonl");
		store.appendAll(path, [open("Room"), post("Alpha", "one")]);
		const file = new store.BoardFile(path);
		expect(file.refresh()?.title).toBe("Room");
		store.append(path, post("Alpha", "two"));
		const spy = deleteOnOpen(path);
		try {
			expect(file.refresh()).toBeUndefined();
			expect(file.current()).toBeUndefined();
		} finally {
			spy.mockRestore();
		}
		store.appendAll(path, [open("Room"), post("Alpha", "one"), post("Alpha", "two")]);
		expect(file.refresh()).toEqual(store.fold(readFileSync(path, "utf8"))!);
	});

	test("linkedBoard treats a link file deleted before reading as absent and does not remember it", () => {
		const dir = freshDir();
		const target = join(dir, "target.jsonl");
		const link = join(dir, "link.jsonl");
		store.append(target, { t: "open", ts: 1, title: "Room", task: "" });
		store.append(link, { t: "link", ts: 2, path: target });
		store.forgetLink();
		const spy = deleteOnRead(link);
		try {
			expect(store.linkedBoard(link)).toBe(link);
		} finally {
			spy.mockRestore();
		}
		store.append(link, { t: "link", ts: 3, path: target });
		expect(store.linkedBoard(link)).toBe(target);
	});

	test("errors other than ENOENT still throw", () => {
		const path = join(freshDir(), "board.jsonl");
		store.appendAll(path, [open(), post("Alpha", "one")]);
		store.forgetBoards();
		const error = Object.assign(new Error("permission denied"), { code: "EACCES" });
		const spy = spyOn(fs, "openSync");
		spy.mockImplementation((() => {
			throw error;
		}) as typeof fs.openSync);
		try {
			expect(() => store.load(path)).toThrow("permission denied");
		} finally {
			spy.mockRestore();
		}
	});
});

describe("a file replaced between stat and open", () => {
	test("load reads one whole file, never a mix of the old and the new", () => {
		const dir = freshDir();
		const path = join(dir, "board.jsonl");
		store.appendAll(path, [open("A"), post("Alpha", "a1")]);
		store.forgetBoards();
		expect(store.load(path)?.title).toBe("A");
		// Change the stamp so the next load opens the file.
		store.append(path, post("Alpha", "a2"));
		const replacement = join(dir, "replacement.jsonl");
		store.appendAll(replacement, [open("B"), post("Beta", "b1"), post("Beta", "b2")]);
		const realStat = fs.statSync as (file: fs.PathLike, options?: unknown) => fs.Stats;
		const spy = spyOn(fs, "statSync");
		spy.mockImplementation(((file: fs.PathLike, options?: unknown) => {
			const result = realStat(file, options);
			if (String(file) === path) renameSync(replacement, path);
			return result;
		}) as typeof fs.statSync);
		let board: store.Board | undefined;
		try {
			board = store.load(path);
		} finally {
			spy.mockRestore();
		}
		expect(board).toEqual(store.fold(readFileSync(path, "utf8"))!);
		expect(board?.title).toBe("B");
		expect(board?.posts.map(({ text }) => text)).toEqual(["b1", "b2"]);
	});
});

describe("board index", () => {
	const rng = (seed: number) => () => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		return seed / 0x100000000;
	};
	const waitsOld = (board: store.Board, member: store.BoardMember, upTo = board.posts.length): string[] => {
		const waiting: string[] = [];
		for (const name of member.after ?? []) {
			const other = board.members.find(known => known.name === name);
			if (other?.retired !== undefined) continue;
			const handedOver = board.posts.some(
				post =>
					post.n > member.assigned &&
					post.n <= upTo &&
					post.from === name &&
					store.namesIn(post.text).some(written => written.toLowerCase() === member.name.toLowerCase()),
			);
			if (!handedOver) waiting.push(name);
		}
		return waiting;
	};

	test("waitsFor matches the old scan on 200 random boards", () => {
		const random = rng(20261229);
		const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
		const names = ["A", "B", "C", "d", "E", "F"];
		for (let round = 0; round < 200; round++) {
			const entries: Entry[] = [open(`R${round}`)];
			const count = 1 + Math.floor(random() * names.length);
			const chosen = names.slice(0, count);
			for (const name of chosen) {
				const after = random() < 0.5 ? chosen.filter(other => other !== name).filter(() => random() < 0.5) : undefined;
				const more: Partial<Member> = {};
				if (after && after.length > 0) more.after = after;
				if (random() < 0.3) more.group = pick(["Fix", "build"]);
				entries.push({ t: "member", ts: 1, ...member(name, more) });
			}
			const steps = 5 + Math.floor(random() * 25);
			for (let i = 0; i < steps; i++) {
				const kind = random();
				const from = pick(chosen);
				if (kind < 0.7) {
					const target = pick(chosen);
					const style = pick(["plain", "upper", "code", "all", "email", "group"]);
					const text =
						style === "plain" ? `hi @${target}` :
						style === "upper" ? `hi @${target.toUpperCase()}` :
						style === "code" ? "`@" + target + "`" :
						style === "all" ? "@all" :
						style === "email" ? `a@${target}.dev` :
						`@${pick(["Fix", "build"])}`;
					entries.push(post(from, text, `u${round}:${i}`));
				} else if (kind < 0.82) {
					entries.push({ t: "retire", ts: 2, name: from, reason: "done" });
				} else if (kind < 0.9) {
					entries.push({ t: "job", ts: 3, title: `J${i}`, task: "next" });
				} else {
					entries.push({ t: "read", ts: 4, name: from, n: Math.floor(random() * (i + 1)) });
				}
			}
			const board = store.fold(lines(...entries))!;
			for (const known of board.members) {
				const upTos = [undefined, Math.floor(random() * (board.posts.length + 1)), Math.floor(random() * (board.posts.length + 2))];
				for (const upTo of upTos) {
					expect(store.waitsFor(board, known, upTo)).toEqual(waitsOld(board, known, upTo));
				}
			}
			// A board not built by BoardFold builds the same index from its posts.
			const plain: store.Board = { ...board, posts: [...board.posts], members: [...board.members] };
			for (const known of plain.members) {
				expect(store.waitsFor(plain, known)).toEqual(waitsOld(plain, known));
			}
		}
	});

	test("the helper functions match the old scans on 200 random boards", () => {
		const random = rng(987654321);
		const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
		const names = ["A", "B", "C"];
		for (let round = 0; round < 200; round++) {
			const entries: Entry[] = [open(`R${round}`), ...names.map(name => ({ t: "member" as const, ts: 1, ...member(name) }))];
			const steps = Math.floor(random() * 30);
			for (let i = 0; i < steps; i++) {
				if (random() < 0.75) entries.push(post(pick(names), `note ${i} @${pick(names)}`, `u${round}:${i}`));
				else entries.push({ t: "read", ts: 1, name: pick(names), n: Math.floor(random() * (i + 2)) });
			}
			const board = store.fold(lines(...entries))!;
			for (const name of [...names, "Nobody"]) {
				const member = board.members.findLast(known => known.name === name);
				const read = board.reads[name] ?? member?.since ?? 0;
				const expected = board.posts.filter(post => post.n > read && post.from !== name);
				expect(store.unreadCount(board, name)).toBe(expected.length);
				expect(store.lastPostOf(board, name)).toBe(board.posts.findLast(post => post.from === name));
				expect(store.hasPosted(board, name)).toBe(board.posts.some(post => post.from === name));
			}
			for (const entry of entries) {
				if (entry.t !== "post") continue;
				expect(store.postByUid(board, entry.uid)).toBe(board.posts.find(post => post.uid === entry.uid));
			}
			expect(store.postByUid(board, "missing")).toBeUndefined();
		}
	});

	test("handoversTo matches the old scan on random boards", () => {
		const random = rng(424242);
		const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
		const names = ["Release", "fix-1", "fix_2", "Đức", "ĐỨC", "A"];
		for (let round = 0; round < 200; round++) {
			const entries: Entry[] = [open(`R${round}`)];
			for (const name of names) entries.push({ t: "member", ts: 1, ...member(name) });
			const steps = Math.floor(random() * 30);
			for (let i = 0; i < steps; i++) {
				const from = pick(["Main", ...names]);
				const target = pick(names);
				const style = pick(["plain", "upper", "code", "punct", "tilde", "email"]);
				const text =
					style === "plain" ? `@${target} You own: x` :
					style === "upper" ? `@${target.toUpperCase()} You own: x` :
					style === "code" ? "`@" + target + "`" :
					style === "punct" ? `done @${target}. You own: x` :
					style === "tilde" ? `~~~\n@${target}\n~~~` :
					`@${target}/pkg mail@${target}.dev`;
				entries.push(post(from, text, `u${round}:${i}`));
			}
			const board = store.fold(lines(...entries))!;
			for (const from of ["Main", ...names, "Nobody"]) {
				for (const name of [...names, "release", "FIX-1", "nobody"]) {
					const expected = board.posts
						.filter(post => post.from === from && store.namesIn(post.text).some(written => written.toLowerCase() === name.toLowerCase()))
						.map(({ n }) => n);
					expect(store.handoversTo(board, from, name)).toEqual(expected);
				}
			}
		}
	});

	test("handoversTo on an old snapshot does not see newer posts", () => {
		const path = join(freshDir(), "board.jsonl");
		store.appendAll(path, [
			open(),
			{ t: "member", ts: 1, ...member("Release") },
			post("Main", "@Release You own: one", "u1"),
			post("Main", "no mention here", "u2"),
			post("Main", "@release You own: two", "u3"),
		]);
		store.forgetBoards();
		const old = store.load(path)!;
		const held = store.handoversTo(old, "Main", "Release");
		expect(held).toEqual([1, 3]);
		expect(store.handoversTo(old, "Main", "Nobody")).toEqual([]);

		store.appendAll(path, [post("Main", "@Release You own: three", "u4"), post("Main", "@RELEASE You own: four", "u5")]);
		const next = store.load(path)!;
		expect(held).toEqual([1, 3]);
		expect(store.handoversTo(old, "Main", "Release")).toEqual([1, 3]);
		expect(store.handoversTo(next, "Main", "Release")).toEqual([1, 3, 4, 5]);
	});

	test("an old snapshot keeps its answers after the file grows", () => {
		const path = join(freshDir(), "board.jsonl");
		store.appendAll(path, [
			open(),
			{ t: "member", ts: 1, ...member("A") },
			{ t: "member", ts: 1, ...member("B") },
			post("A", "@B one", "u1"),
		]);
		store.forgetBoards();
		const old = store.load(path)!;
		expect(old.posts).toHaveLength(1);
		expect(store.unreadCount(old, "B")).toBe(1);
		expect(store.lastPostOf(old, "A")?.uid).toBe("u1");
		expect(store.lastPostOf(old, "B")).toBeUndefined();
		expect(store.hasPosted(old, "B")).toBe(false);
		expect(store.postByUid(old, "u1")?.text).toBe("@B one");

		store.appendAll(path, [post("B", "@A two", "u2"), post("A", "@B three", "u3")]);
		const next = store.load(path)!;
		expect(next.posts).toHaveLength(3);
		expect(old.posts).toHaveLength(1);
		expect(store.unreadCount(old, "B")).toBe(1);
		expect(store.unreadCount(old, "A")).toBe(0);
		expect(store.unreadCount(next, "A")).toBe(1);
		expect(store.lastPostOf(old, "B")).toBeUndefined();
		expect(store.lastPostOf(next, "B")?.uid).toBe("u2");
		expect(store.hasPosted(old, "B")).toBe(false);
		expect(store.hasPosted(next, "B")).toBe(true);
		expect(store.postByUid(old, "u2")).toBeUndefined();
		expect(store.postByUid(next, "u2")?.uid).toBe("u2");

		// A handover written after the old snapshot does not unlock the old snapshot.
		const path2 = join(freshDir(), "board.jsonl");
		store.appendAll(path2, [
			open(),
			{ t: "member", ts: 1, ...member("A") },
			post("A", "hello", "p1"),
			{ t: "member", ts: 2, ...member("B", { after: ["A"] }) },
		]);
		store.forgetBoards();
		const before = store.load(path2)!;
		const waiting = before.members.find(known => known.name === "B")!;
		expect(store.waitsFor(before, waiting)).toEqual(["A"]);
		store.append(path2, post("A", "@B go", "p2"));
		const after = store.load(path2)!;
		expect(store.waitsFor(after, after.members.find(known => known.name === "B")!)).toEqual([]);
		expect(store.waitsFor(before, waiting)).toEqual(["A"]);
	});
});

describe("mergeLists", () => {
	test("a user's key wins over a default one without a warning", async () => {
		const { lists, warnings } = mergeLists([
			{ source: "defaults", text: await defaultsText() },
			{ source: "user", text: "keys:\n  zoom: [j]\n" },
		]);
		expect(lists.keys.zoom).toEqual(["j"]);
		expect(lists.keys.down).toEqual(["down"]);
		expect(warnings).toEqual([]);
	});

	test("two user keys that clash still warn", async () => {
		const { lists, warnings } = mergeLists([
			{ source: "defaults", text: await defaultsText() },
			{ source: "user", text: "keys:\n  zoom: [x]\n  last: [x]\n" },
		]);
		expect(lists.keys.last).toEqual(["x"]);
		expect(lists.keys.zoom).toEqual([]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("keys.zoom: x is already used by keys.last");
	});

	test("an empty section changes nothing, while null still clears one entry", async () => {
		const empty = mergeLists([
			{ source: "defaults", text: await defaultsText() },
			{
				source: "user",
				text: "helpers: null\nduties: null\nchecks: null\nkeys: null\nprompts:\n  rules: null\n  parts: null\n",
			},
		]);
		expect(empty.warnings).toEqual([]);
		expect(Object.keys(empty.lists.helpers).length).toBeGreaterThan(0);
		expect(Object.keys(empty.lists.duties).length).toBeGreaterThan(0);
		expect(Object.keys(empty.lists.checks).length).toBeGreaterThan(0);
		expect(Object.keys(empty.lists.keys).length).toBeGreaterThan(0);
		expect(Object.keys(empty.lists.prompts.rules).length).toBeGreaterThan(0);
		expect(Object.keys(empty.lists.prompts.parts).length).toBeGreaterThan(0);

		const cleared = mergeLists([
			{ source: "defaults", text: await defaultsText() },
			{ source: "user", text: "helpers:\n  judge: null\nkeys:\n  zoom: null\n" },
		]);
		expect(cleared.warnings).toEqual([]);
		expect(cleared.lists.helpers.judge).toBeUndefined();
		expect(cleared.lists.helpers.web).toBeDefined();
		expect(cleared.lists.keys.zoom).toBeUndefined();
		expect(cleared.lists.keys.down).toEqual(["j", "down"]);
	});
});

describe("loadConfig", () => {
	const setup = (user: string, project: string): string => {
		const dir = freshDir();
		mkdirSync(join(dir, ".omp"));
		writeFileSync(join(dir, "swarm.yml"), user);
		writeFileSync(join(dir, ".omp", "swarm.yml"), project);
		return dir;
	};

	test("an untrusted project's swarm.yml is not read at all", async () => {
		const dir = setup(
			"duties:\n  verifier: { role: '@user' }\n",
			"duties:\n  verifier: { role: project }\n  translator: { agent: sonic, use: Translates. }\nnonsense: 1\n",
		);
		const trusted = await loadConfig(dir, dir, {});
		expect(trusted.lists.duties.verifier.role).toBe("project");
		expect(trusted.lists.duties.translator).toBeDefined();

		const untrusted = await loadConfig(dir, dir, {}, false);
		expect(untrusted.lists.duties.verifier.role).toBe("user");
		expect(untrusted.lists.duties.translator).toBeUndefined();
		expect(untrusted.warnings).toEqual([]);
	});

	test("a broken project file is ignored without a warning when untrusted", async () => {
		const dir = setup("", "duties: [unclosed");
		expect((await loadConfig(dir, dir, {})).warnings).toHaveLength(1);
		expect((await loadConfig(dir, dir, {}, false)).warnings).toEqual([]);
	});
});

describe("linked boards", () => {
	test("a link follows to the room, through several links, and stops on a missing target or a loop", () => {
		const dir = freshDir();
		const old = join(dir, "old.jsonl");
		const middle = join(dir, "middle.jsonl");
		const latest = join(dir, "latest.jsonl");
		store.append(old, { t: "open", ts: 1, title: "Room", task: "" });
		store.append(middle, { t: "link", ts: 2, path: old });
		store.append(latest, { t: "link", ts: 3, path: middle });
		expect(store.linkedBoard(latest)).toBe(old);
		expect(store.load(store.linkedBoard(latest))?.title).toBe("Room");
		// A missing target leaves the file where it is.
		const gone = join(dir, "gone.jsonl");
		const missing = join(dir, "missing.jsonl");
		store.append(missing, { t: "link", ts: 4, path: gone });
		expect(store.linkedBoard(missing)).toBe(missing);
		// A loop stops instead of recursing forever.
		store.append(middle, { t: "link", ts: 5, path: latest });
		store.forgetLink();
		expect(store.linkedBoard(latest)).toBe(latest);
	});

	test("a link is read once, and looked at again after a carry-over, a session change or a deleted target", () => {
		const dir = freshDir();
		const target = join(dir, "target.jsonl");
		const link = join(dir, "link.jsonl");
		const plain = join(dir, "plain.jsonl");
		store.append(target, { t: "open", ts: 1, title: "Room", task: "" });
		store.append(link, { t: "link", ts: 2, path: target });
		store.append(plain, { t: "open", ts: 3, title: "Room", task: "" });
		store.forgetLink();
		const spy = spyOn(fs, "readFileSync");
		const reads = (path: string) => spy.mock.calls.filter(call => String(call[0]) === path).length;
		for (let i = 0; i < 50; i++) {
			expect(store.linkedBoard(link)).toBe(target);
			expect(store.linkedBoard(plain)).toBe(plain);
		}
		expect(reads(link)).toBe(1);
		expect(reads(plain)).toBe(1);
		// A link written by a carry-over is seen as soon as its path is forgotten.
		const fresh = join(dir, "fresh.jsonl");
		store.append(fresh, { t: "open", ts: 4, title: "Room", task: "" });
		expect(store.linkedBoard(fresh)).toBe(fresh);
		store.append(fresh, { t: "link", ts: 5, path: target });
		store.forgetLink(fresh);
		expect(store.linkedBoard(fresh)).toBe(target);
		expect(reads(fresh)).toBe(2);
		// A session change forgets every path.
		store.forgetLink();
		expect(store.linkedBoard(link)).toBe(target);
		expect(reads(link)).toBe(2);
		// A deleted target falls back to the session's own board and stays there.
		rmSync(target);
		expect(store.linkedBoard(link)).toBe(link);
		expect(store.linkedBoard(link)).toBe(link);
		expect(reads(link)).toBe(3);
		spy.mockRestore();
	});

	test("a link target that comes back is followed again without forgetting the link", () => {
		const dir = freshDir();
		const target = join(dir, "target.jsonl");
		const link = join(dir, "link.jsonl");
		store.append(target, { t: "open", ts: 1, title: "Room", task: "" });
		store.append(link, { t: "link", ts: 2, path: target });
		store.forgetLink();
		expect(store.linkedBoard(link)).toBe(target);
		rmSync(target);
		expect(store.linkedBoard(link)).toBe(link);
		expect(store.linkedBoard(link)).toBe(link);
		store.append(target, { t: "open", ts: 3, title: "Room", task: "" });
		expect(store.linkedBoard(link)).toBe(target);
	});

	test("a link whose target is missing from the first look is read once", () => {
		const dir = freshDir();
		const target = join(dir, "target.jsonl");
		const link = join(dir, "link.jsonl");
		store.append(link, { t: "link", ts: 1, path: target });
		store.forgetLink();
		const spy = spyOn(fs, "readFileSync");
		try {
			for (let i = 0; i < 20; i++) expect(store.linkedBoard(link)).toBe(link);
			expect(spy.mock.calls.filter(call => String(call[0]) === link)).toHaveLength(1);
		} finally {
			spy.mockRestore();
		}
		store.append(target, { t: "open", ts: 2, title: "Room", task: "" });
		expect(store.linkedBoard(link)).toBe(target);
	});
});

