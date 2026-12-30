import { afterAll, describe, expect, spyOn, test } from "bun:test";
import "./test-omp";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultsText, loadConfig, memberBrief, mergeLists, planPrompt, rulesText } from "./config";
import { saveLesson } from "./config-menu";

const root = mkdtempSync(join(tmpdir(), "omp-swarm-config-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let cases = 0;
const freshDir = (): string => {
	const dir = join(root, String(++cases));
	mkdirSync(dir);
	return dir;
};
const filesIn = (dir: string): string[] => readdirSync(dir).filter(name => !name.endsWith(".lock"));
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

describe("lessons", () => {
	test("lessons from both layers add up and the same sentence is kept once", async () => {
		const defaults = await defaultsText();
		const { lists, warnings } = mergeLists([
			{ source: "defaults.yml", text: defaults },
			{ source: "user", text: "lessons:\n  - Check the docs.\n  - Test first.\n" },
			{ source: "project", text: "lessons:\n  - Test first.\n  - Ask before deleting.\n" },
		]);
		expect(warnings).toEqual([]);
		expect(lists.lessons).toEqual(["Check the docs.", "Test first.", "Ask before deleting."]);
		const kept = mergeLists([
			{ source: "defaults.yml", text: defaults },
			{ source: "user", text: "lessons:\n  - One.\n" },
			{ source: "project", text: "lessons: null\n" },
		]);
		expect(kept.lists.lessons).toEqual(["One."]);
	});

	test("a wrong lessons value warns and is ignored as a whole", async () => {
		const defaults = await defaultsText();
		for (const bad of ["lessons: nope\n", "lessons: [One, 5]\n", "lessons: [\"\"]\n"]) {
			const { lists, warnings } = mergeLists([
				{ source: "defaults.yml", text: defaults },
				{ source: "user", text: "lessons:\n  - One.\n" },
				{ source: "project", text: bad },
			]);
			expect(lists.lessons).toEqual(["One."]);
			expect(warnings).toEqual(["swarm.yml (project), line 1: lessons must be a list of texts"]);
		}
	});

	test("kept lessons appear in the rules and in the plan, and the empty plan has no extra blank", async () => {
		const dir = freshDir();
		write(join(dir, "swarm.yml"), "lessons:\n  - Run the tests before posting.\n");
		const config = await loadConfig(dir, dir, {});
		expect(rulesText(config, host)).toContain("The user kept these lessons from earlier jobs:");
		expect(rulesText(config, host)).toContain("- Run the tests before posting.");
		const plan = planPrompt("Do it", config, host);
		expect(plan).toContain("- Run the tests before posting.");
		expect(plan).not.toContain("{{lessons}}");

		const empty = await loadConfig(freshDir(), freshDir(), {});
		const plain = planPrompt("Do it", empty, host);
		expect(plain).not.toContain("{{lessons}}");
		expect(plain).not.toContain("The user kept these lessons");
		expect(plain).toContain("solve.\n\nDuties a member can have:");
		expect(memberBrief(config, host)).not.toContain("{{");
	});
});

describe("saveLesson", () => {
	// bun test does not resolve omp's packages; run the real reconcileYamlConfig in one omp script-mode helper.
	const helper = join(root, "rewrite-helper.ts");
	writeFileSync(
		helper,
		`import { reconcileYamlConfig } from "@oh-my-pi/pi-coding-agent/config/yaml-reconcile";
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
	buffer += decoder.decode(chunk, { stream: true });
	let end = buffer.indexOf("\\n");
	while (end >= 0) {
		const input = JSON.parse(buffer.slice(0, end)) as { path: string; source: string; target: Record<string, unknown> };
		buffer = buffer.slice(end + 1);
		let reply: { ok: boolean; value?: string; error?: string };
		try {
			reply = { ok: true, value: await reconcileYamlConfig(input.path, input.source, input.target) };
		} catch (error) {
			reply = { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
		process.stdout.write(JSON.stringify(reply) + "\\n");
		end = buffer.indexOf("\\n");
	}
}
`,
	);
	let helperProc: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
	let chunks: AsyncIterator<Uint8Array> | undefined;
	let buffer = "";
	afterAll(() => helperProc?.kill());
	const nextLine = async (): Promise<string> => {
		while (true) {
			const end = buffer.indexOf("\n");
			if (end >= 0) {
				const line = buffer.slice(0, end);
				buffer = buffer.slice(end + 1);
				return line;
			}
			const chunk = await chunks!.next();
			if (chunk.done) throw new Error("rewrite helper stopped");
			buffer += new TextDecoder().decode(chunk.value, { stream: true });
		}
	};
	const rewrite = async (path: string, source: string, target: Record<string, unknown>): Promise<string | undefined> => {
		if (!helperProc) {
			helperProc = Bun.spawn([process.execPath, helper], {
				env: { ...process.env, BUN_BE_BUN: "1" },
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});
			chunks = (helperProc.stdout as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
		}
		helperProc.stdin.write(JSON.stringify({ path, source, target }) + "\n");
		await helperProc.stdin.flush();
		const reply = JSON.parse(await nextLine()) as { ok: boolean; value?: string; error?: string };
		if (!reply.ok) throw new Error(reply.error);
		return reply.value;
	};

	test("creates the file and its folder when they do not exist yet", async () => {
		const dir = freshDir();
		const path = join(dir, ".omp", "swarm.yml");
		expect(await saveLesson(path, "Check the docs first.", rewrite)).toBeUndefined();
		const parsed = Bun.YAML.parse(readFileSync(path, "utf8")) as { lessons: string[] };
		expect(parsed.lessons).toEqual(["Check the docs first."]);
		const config = await loadConfig(dir, dir, {});
		expect(planPrompt("Do it", config, host)).toContain("- Check the docs first.");
	});

	test("keeps comments and the rest of the file", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const source = "# keep me\n# and me\nduties:\n  scout: { use: Mine. }\n";
		write(path, source);
		expect(await saveLesson(path, "Test first.", rewrite)).toBeUndefined();
		const saved = readFileSync(path, "utf8");
		expect(saved).toContain("# keep me");
		expect(saved).toContain("# and me");
		const parsed = Bun.YAML.parse(saved) as { lessons: string[]; duties: { scout: { use: string } } };
		expect(parsed.lessons).toEqual(["Test first."]);
		expect(parsed.duties.scout.use).toBe("Mine.");
	});

	test("a hash inside quotes is text, not a comment", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		write(path, 'prompts:\n  extra: "a # b"\n');
		expect(await saveLesson(path, "Test first.", rewrite)).toBeUndefined();
		expect(readFileSync(path, "utf8")).toContain("a # b");
	});

	test("refuses broken YAML and a lessons value that is not a list, leaving the file alone", async () => {
		const dir = freshDir();
		const broken = join(dir, "broken.yml");
		write(broken, "duties: [unclosed\n");
		expect(await saveLesson(broken, "One.", rewrite)).toBe("the file is not valid YAML");
		expect(readFileSync(broken, "utf8")).toBe("duties: [unclosed\n");

		const wrong = join(dir, "wrong.yml");
		write(wrong, "lessons: hi\n");
		expect(await saveLesson(wrong, "One.", rewrite)).toBe("lessons is not a list");
		expect(readFileSync(wrong, "utf8")).toBe("lessons: hi\n");

		const numbers = join(dir, "numbers.yml");
		write(numbers, "lessons: [1, 2]\n");
		expect(await saveLesson(numbers, "One.", rewrite)).toBe("lessons is not a list");
		expect(readFileSync(numbers, "utf8")).toBe("lessons: [1, 2]\n");
	});

	test("does not write when the sentence is already kept", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const source = "lessons:\n  - Keep this.\n";
		write(path, source);
		expect(await saveLesson(path, "Keep this.", rewrite)).toBeUndefined();
		expect(readFileSync(path, "utf8")).toBe(source);
	});

	test("refuses when rewriting is unavailable or a comment would be lost", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		write(path, "lessons:\n  - One.\n");
		expect(await saveLesson(path, "Two.", async () => undefined)).toBe("omp cannot rewrite the file");
		expect(readFileSync(path, "utf8")).toBe("lessons:\n  - One.\n");

		for (const source of ["lessons:\n  - one # why\n", "lessons: [x] # n\n", "lessons: # none yet\n"]) {
			const file = join(freshDir(), "swarm.yml");
			write(file, source);
			expect(await saveLesson(file, "two", rewrite)).toBe("its comments would be lost");
			expect(readFileSync(file, "utf8")).toBe(source);
		}
	});

	test("a write-only file is refused and left alone", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		write(path, "maxMembers: 3\n");
		chmodSync(path, 0o200);
		let result: string | undefined;
		try {
			result = await saveLesson(path, "New one.", rewrite);
			expect(statSync(path).mode & 0o777).toBe(0o200);
			expect(filesIn(dir)).toEqual(["swarm.yml"]);
		} finally {
			chmodSync(path, 0o600);
		}
		expect(typeof result).toBe("string");
		expect(result).toContain("EACCES");
		expect(readFileSync(path, "utf8")).toBe("maxMembers: 3\n");
	});

	test("a read-only file is refused and modes are kept when saving", async () => {
		const readOnlyDir = freshDir();
		const readOnly = join(readOnlyDir, "swarm.yml");
		write(readOnly, "maxMembers: 3\n");
		chmodSync(readOnly, 0o444);
		let refused: string | undefined;
		try {
			refused = await saveLesson(readOnly, "New one.", rewrite);
			expect(filesIn(readOnlyDir)).toEqual(["swarm.yml"]);
		} finally {
			chmodSync(readOnly, 0o600);
		}
		expect(typeof refused).toBe("string");
		expect(refused).toContain("EACCES");
		expect(readFileSync(readOnly, "utf8")).toBe("maxMembers: 3\n");

		for (const mode of [0o600, 0o640]) {
			const dir = freshDir();
			const path = join(dir, "swarm.yml");
			write(path, "maxMembers: 3\n");
			chmodSync(path, mode);
			expect(await saveLesson(path, "New one.", rewrite)).toBeUndefined();
			expect(statSync(path).mode & 0o777).toBe(mode);
			expect(readFileSync(path, "utf8")).toContain("New one.");
			expect(filesIn(dir)).toEqual(["swarm.yml"]);
		}
	});

	test("a temporary file for an existing file is never readable by others, and a new file follows umask", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		write(path, "maxMembers: 3\n");
		chmodSync(path, 0o600);
		const realChmod = fsp.chmod;
		const beforeChmod: number[] = [];
		const chmodSpy = spyOn(fsp, "chmod").mockImplementation(async (file, mode) => {
			beforeChmod.push(statSync(String(file)).mode & 0o777);
			return realChmod(file, mode);
		});
		try {
			expect(await saveLesson(path, "New one.", rewrite)).toBeUndefined();
		} finally {
			chmodSpy.mockRestore();
		}
		expect(beforeChmod).toEqual([0o600]);
		expect(statSync(path).mode & 0o777).toBe(0o600);

		const newDir = freshDir();
		const newPath = join(newDir, "swarm.yml");
		expect(await saveLesson(newPath, "New one.", rewrite)).toBeUndefined();
		expect(statSync(newPath).mode & 0o777).toBe(0o666 & ~process.umask());
	});

	test("a symlink is followed and stays a link, including a link to a missing file", async () => {
		const dir = freshDir();
		const targetDir = join(dir, "target");
		mkdirSync(targetDir);
		const target = join(targetDir, "swarm.yml");
		write(target, "maxMembers: 3\n");
		chmodSync(target, 0o640);
		const linkDir = join(dir, "link");
		mkdirSync(linkDir);
		const link = join(linkDir, "swarm.yml");
		symlinkSync("../target/swarm.yml", link);
		expect(await saveLesson(link, "New one.", rewrite)).toBeUndefined();
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(readFileSync(target, "utf8")).toContain("New one.");
		expect(statSync(target).mode & 0o777).toBe(0o640);
		expect(filesIn(linkDir)).toEqual(["swarm.yml"]);
		expect(filesIn(targetDir)).toEqual(["swarm.yml"]);

		const danglingDir = freshDir();
		const dangling = join(danglingDir, "swarm.yml");
		symlinkSync("./real.yml", dangling);
		expect(await saveLesson(dangling, "New one.", rewrite)).toBeUndefined();
		expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(danglingDir, "real.yml"), "utf8")).toContain("New one.");
		expect(filesIn(danglingDir).sort()).toEqual(["real.yml", "swarm.yml"]);

		const chainDir = freshDir();
		for (const folder of ["target", "link", "link2"]) mkdirSync(join(chainDir, folder));
		symlinkSync("../target/swarm.yml", join(chainDir, "link", "swarm.yml"));
		symlinkSync("../link/swarm.yml", join(chainDir, "link2", "swarm.yml"));
		const entry = join(chainDir, "link2", "swarm.yml");
		expect(await saveLesson(entry, "New one.", rewrite)).toBeUndefined();
		expect(lstatSync(entry).isSymbolicLink()).toBe(true);
		expect(lstatSync(join(chainDir, "link", "swarm.yml")).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(chainDir, "target", "swarm.yml"), "utf8")).toContain("New one.");
		expect(filesIn(join(chainDir, "target"))).toEqual(["swarm.yml"]);
	});

	test("two saves from the same read: one wins and the other reports the change", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		write(path, "lessons: []\n");
		let startedA!: () => void;
		let startedB!: () => void;
		const aReady = new Promise<void>(resolve => (startedA = resolve));
		const bReady = new Promise<void>(resolve => (startedB = resolve));
		let releaseA!: (text: string) => void;
		let releaseB!: (text: string) => void;
		const gateA = new Promise<string>(resolve => (releaseA = resolve));
		const gateB = new Promise<string>(resolve => (releaseB = resolve));
		const first = saveLesson(path, "One.", async () => {
			startedA();
			return gateA;
		});
		const second = saveLesson(path, "Two.", async () => {
			startedB();
			return gateB;
		});
		await Promise.all([aReady, bReady]);
		releaseA(Bun.YAML.stringify({ lessons: ["One."] }));
		expect(await first).toBeUndefined();
		releaseB(Bun.YAML.stringify({ lessons: ["Two."] }));
		expect(await second).toBe("the file changed while you were editing it");
		expect(readFileSync(path, "utf8")).toContain("One.");
		expect(readFileSync(path, "utf8")).not.toContain("Two.");
		expect(filesIn(dir)).toEqual(["swarm.yml"]);
	});

	test("five concurrent saves keep every lesson that reported success", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		write(path, "lessons: []\n");
		const lessons = ["One.", "Two.", "Three.", "Four.", "Five."];
		let reached = 0;
		let releaseAll!: () => void;
		const allReady = new Promise<void>(resolve => (releaseAll = resolve));
		const results = await Promise.all(
			lessons.map(lesson =>
				saveLesson(path, lesson, async (_path, _source, target) => {
					if (++reached === lessons.length) releaseAll();
					await allReady;
					return Bun.YAML.stringify(target);
				}),
			),
		);
		const saved = (Bun.YAML.parse(readFileSync(path, "utf8")) as { lessons?: string[] }).lessons ?? [];
		const succeeded = lessons.filter((_, index) => results[index] === undefined);
		expect(succeeded.length).toBeGreaterThan(0);
		expect(saved).toEqual(succeeded);
		expect(results.filter(result => result !== undefined).every(result => typeof result === "string")).toBe(true);
		expect(filesIn(dir)).toEqual(["swarm.yml"]);
	});

	test("a file created between the read and the write is not overwritten", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		expect(
			await saveLesson(path, "One.", async (_path, _source, target) => {
				writeFileSync(path, "other: true\n");
				return Bun.YAML.stringify(target);
			}),
		).toBe("the file changed while you were editing it");
		expect(readFileSync(path, "utf8")).toBe("other: true\n");
		expect(filesIn(dir)).toEqual(["swarm.yml"]);
	});

	test("a failed write or rename leaves the old file and no temporary file", async () => {
		const dir = freshDir();
		const path = join(dir, "swarm.yml");
		const source = "maxMembers: 3\n";
		write(path, source);

		const writeSpy = spyOn(fsp, "writeFile").mockImplementationOnce(async () => {
			throw new Error("disk full");
		});
		try {
			expect(await saveLesson(path, "New one.", rewrite)).toBe("disk full");
		} finally {
			writeSpy.mockRestore();
		}
		expect(readFileSync(path, "utf8")).toBe(source);
		expect(filesIn(dir)).toEqual(["swarm.yml"]);

		const renameSpy = spyOn(fsp, "rename").mockImplementationOnce(async () => {
			throw new Error("rename failed");
		});
		try {
			expect(await saveLesson(path, "New one.", rewrite)).toBe("rename failed");
		} finally {
			renameSpy.mockRestore();
		}
		expect(readFileSync(path, "utf8")).toBe(source);
		expect(filesIn(dir)).toEqual(["swarm.yml"]);
	});
});
