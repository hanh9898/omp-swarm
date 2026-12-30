import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultsText, loadConfig, mergeLists, rulesText } from "./config";

const root = mkdtempSync(join(tmpdir(), "omp-swarm-config-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let cases = 0;
const freshDir = (): string => {
	const dir = join(root, String(++cases));
	mkdirSync(dir);
	return dir;
};
const host = { roles: [], maxConcurrency: 32 };
const write = (path: string, text: string): void => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
};
const scoutUse = async (dir: string, trusted = true): Promise<string> =>
	(await loadConfig(dir, dir, {}, trusted)).lists.duties.scout.use;

describe("configuration cache", () => {
	test("the second load reads no file and still applies stored settings", async () => {
		const dir = freshDir();
		write(join(dir, "swarm.yml"), "duties:\n  scout: { use: Mine. }\n");
		write(join(dir, ".omp", "swarm.yml"), "duties:\n  scout: { use: Project. }\n");
		const reads = spyOn(fsp, "readFile");
		const stats = spyOn(fs, "statSync");
		try {
			reads.mockClear();
			stats.mockClear();
			const first = await loadConfig(dir, dir, {});
			expect(reads.mock.calls.length).toBe(4);
			expect(stats.mock.calls.length).toBe(4);
			reads.mockClear();
			stats.mockClear();
			const second = await loadConfig(dir, dir, { maxMembers: 3 });
			expect(reads.mock.calls.length).toBe(0);
			expect(stats.mock.calls.length).toBe(4);
			expect(second.lists.duties.scout.use).toBe("Project.");
			expect(second.values.maxMembers).toBe(3);
			expect(second.lists).toBe(first.lists);
		} finally {
			reads.mockRestore();
			stats.mockRestore();
		}
	});

	test("an edit, delete, create or rename applies on the next load", async () => {
		const dir = freshDir();
		const user = join(dir, "swarm.yml");
		const project = join(dir, ".omp", "swarm.yml");
		write(user, "duties:\n  scout: { use: User1. }\n");
		write(project, "duties:\n  scout: { use: Proj1. }\n");
		expect(await scoutUse(dir)).toBe("Proj1.");
		expect(await scoutUse(dir)).toBe("Proj1.");

		// edit with the same size; the stamp has to notice the new mtime
		write(project, "duties:\n  scout: { use: Proj2. }\n");
		utimesSync(project, new Date(1_000_000), new Date(1_000_000));
		expect(await scoutUse(dir)).toBe("Proj2.");

		rmSync(project);
		expect(await scoutUse(dir)).toBe("User1.");

		write(project, "duties:\n  scout: { use: Proj3. }\n");
		expect(await scoutUse(dir)).toBe("Proj3.");

		const replacement = join(dir, "replacement.yml");
		write(replacement, "duties:\n  scout: { use: Proj4. }\n");
		renameSync(replacement, project);
		expect(await scoutUse(dir)).toBe("Proj4.");

		// the user's file changes on its own too
		write(user, "duties:\n  scout: { use: User2. }\n");
		utimesSync(user, new Date(1_000_000), new Date(1_000_000));
		rmSync(project);
		expect(await scoutUse(dir)).toBe("User2.");
	});

	test("an untrusted project is neither read nor looked at", async () => {
		const dir = freshDir();
		write(join(dir, "swarm.yml"), "duties:\n  scout: { use: User. }\n");
		write(join(dir, ".omp", "swarm.yml"), "duties:\n  scout: { use: Secret. }\n");
		const reads = spyOn(fsp, "readFile");
		const stats = spyOn(fs, "statSync");
		try {
			reads.mockClear();
			stats.mockClear();
			expect(await scoutUse(dir, false)).toBe("User.");
			expect(reads.mock.calls.length).toBe(3);
			expect(stats.mock.calls.length).toBe(3);
			reads.mockClear();
			stats.mockClear();
			expect(await scoutUse(dir, false)).toBe("User.");
			expect(reads.mock.calls.length).toBe(0);
			expect(stats.mock.calls.length).toBe(3);
		} finally {
			reads.mockRestore();
			stats.mockRestore();
		}
	});

	test("warnings do not pile up between loads", async () => {
		const dir = freshDir();
		write(join(dir, "swarm.yml"), "prompts:\n  extra: '{{missing}}'\n");
		const first = await loadConfig(dir, dir, {});
		const second = await loadConfig(dir, dir, {});
		expect(first.warnings).not.toBe(second.warnings);
		const before = first.warnings.length;
		const firstText = rulesText(first, host);
		const secondText = rulesText(second, host);
		expect(firstText).toBe(secondText);
		expect(first.warnings.filter(w => w.includes("{{missing}}"))).toHaveLength(1);
		expect(second.warnings.filter(w => w.includes("{{missing}}"))).toHaveLength(1);
		expect(second.warnings.length).toBe(before + 1);
	});

	test("an unreadable project path is the same as no project file", async () => {
		const fileDir = freshDir();
		write(join(fileDir, "swarm.yml"), "duties:\n  scout: { use: User. }\n");
		writeFileSync(join(fileDir, ".omp"), "not a folder");
		expect(await scoutUse(fileDir)).toBe("User.");

		const lockedDir = freshDir();
		write(join(lockedDir, "swarm.yml"), "duties:\n  scout: { use: User. }\n");
		write(join(lockedDir, ".omp", "swarm.yml"), "duties:\n  scout: { use: Secret. }\n");
		chmodSync(join(lockedDir, ".omp"), 0o000);
		try {
			expect(await scoutUse(lockedDir)).toBe("User.");
		} finally {
			chmodSync(join(lockedDir, ".omp"), 0o755);
		}
		expect(await scoutUse(lockedDir)).toBe("Secret.");
	});

	test("a file that could not be read is not remembered as missing", async () => {
		const dir = freshDir();
		write(join(dir, "swarm.yml"), "duties:\n  scout: { use: User. }\n");
		const project = join(dir, ".omp", "swarm.yml");
		write(project, "duties:\n  scout: { use: Project. }\n");
		expect(await scoutUse(dir)).toBe("Project.");
		// Make the read fail while the file still stats as present, then restore it.
		chmodSync(project, 0o000);
		try {
			// An unreadable file is not cached; once readable again its content applies.
			expect(await scoutUse(dir)).toBe("User.");
		} finally {
			chmodSync(project, 0o644);
		}
		expect(await scoutUse(dir)).toBe("Project.");
	});

	test("two projects do not mix, and the cache keeps at most eight", async () => {
		const dirs = Array.from({ length: 9 }, (_, i) => {
			const dir = freshDir();
			write(join(dir, ".omp", "swarm.yml"), `duties:\n  scout: { use: Project${i}. }\n`);
			return dir;
		});
		for (let i = 0; i < dirs.length; i++) expect(await scoutUse(dirs[i])).toBe(`Project${i}.`);
		const reads = spyOn(fsp, "readFile");
		try {
			reads.mockClear();
			expect(await scoutUse(dirs[0])).toBe("Project0.");
			expect(reads.mock.calls.length).toBe(4);
		} finally {
			reads.mockRestore();
		}
	});
});

describe("configuration keys that are object properties", () => {
	test("a duty field named like an object property is warned about, not thrown", async () => {
		const { lists, warnings } = mergeLists([
			{ source: "defaults.yml", text: await defaultsText() },
			{ source: "swarm.yml", text: "duties:\n  worker:\n    constructor: x\n" },
		]);
		expect(warnings).toEqual(["swarm.yml (swarm.yml), line 3: duties.worker.constructor is not known"]);
		expect(lists.duties.worker.use).toBe("The main work.");
	});

	test("a key or prompt named like an object property is warned about and left out", async () => {
		const { lists, warnings } = mergeLists([
			{ source: "defaults.yml", text: await defaultsText() },
			{ source: "swarm.yml", text: "keys:\n  constructor: [x]\nprompts:\n  rules:\n    toString: hi\n" },
		]);
		expect(warnings).toContain("swarm.yml (swarm.yml), line 2: keys.constructor is not known");
		expect(warnings).toContain("swarm.yml (swarm.yml), line 5: prompts.rules.toString is not known");
		expect(Object.hasOwn(lists.keys, "constructor")).toBe(false);
		expect(Object.values(lists.prompts.rules)).not.toContain("hi");
	});
});
