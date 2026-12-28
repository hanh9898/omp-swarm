import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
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
	const m = { ...member("Release"), openedAt: 1 };

	test("a member that waits for someone is waiting, not not started", () => {
		expect(store.memberState(m, undefined, false, true)).toBe("waiting");
		expect(store.memberState(m, undefined, false)).toBe("not started");
		expect(store.memberState(m, "idle", false, true)).toBe("standing by");
		expect(store.memberState(m, undefined, true, true)).toBe("standing by");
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

