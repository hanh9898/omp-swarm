import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatMarkdown, transcriptTail } from "./transcript";

const root = mkdtempSync(join(tmpdir(), "omp-swarm-transcript-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let cases = 0;
const transcript = (lines: string[]): string => {
	const path = join(root, String(++cases));
	writeFileSync(path, `${lines.join("\n")}\n`);
	return path;
};
const message = (role: string, text: string): string =>
	JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } });

describe("transcriptTail", () => {
	test("reads the messages at the end of a transcript", () => {
		const path = transcript([
			JSON.stringify({ type: "session", id: "s" }),
			message("user", "hello"),
			message("assistant", "hi there"),
		]);
		expect(transcriptTail(path).map(({ role }) => role)).toEqual(["user", "assistant"]);
	});

	test("finds the last message when it is larger than the first tail read", () => {
		const huge = `HUGE-LAST-MESSAGE\n${"x".repeat(400 * 1024)}`;
		const path = transcript([
			JSON.stringify({ type: "session", id: "s" }),
			message("user", "earlier"),
			message("assistant", huge),
		]);
		const messages = transcriptTail(path);
		expect(messages.at(-1)?.role).toBe("assistant");
		expect(chatMarkdown(messages)).toContain("HUGE-LAST-MESSAGE");
	});

	test("returns nothing for a transcript without messages", () => {
		const path = transcript([JSON.stringify({ type: "session", id: "s" })]);
		expect(transcriptTail(path)).toEqual([]);
	});
});

describe("chatMarkdown", () => {
	test("shows what the agent said and one line per tool call", () => {
		const text = chatMarkdown([
			{ role: "user", content: "do it" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "Done." },
					{ type: "toolCall", name: "bash", arguments: { i: "Running tests", command: "bun test" } },
				],
			},
			{ role: "toolResult", toolName: "bash", isError: true, content: "failed\nmore" },
		]);
		expect(text).toBe("> do it\n\nDone.\n\n- `bash` Running tests\n\n- ✗ `bash` failed");
	});

	test("draws a message again when its content changes, and the last one as it is written", () => {
		const first = { role: "user", content: "one" };
		const last = { role: "assistant", content: "two" };
		const messages = [first, last];
		expect(chatMarkdown(messages)).toBe("> one\n\ntwo");
		first.content = "changed";
		last.content = "three";
		expect(chatMarkdown(messages)).toBe("> changed\n\nthree");
	});

	test("draws a message again when a block of its content is replaced, or its error flag changes", () => {
		const blocks = [{ type: "text", text: "alpha" }];
		const said = { role: "user", content: blocks };
		const after = { role: "assistant", content: "z" };
		expect(chatMarkdown([said, after])).toBe("> alpha\n\nz");
		blocks[0] = { type: "text", text: "beta" };
		expect(chatMarkdown([said, after])).toBe("> beta\n\nz");
		const failed = { role: "toolResult", toolName: "bash", isError: false, content: "oops" };
		expect(chatMarkdown([failed, after])).toBe("z");
		failed.isError = true;
		expect(chatMarkdown([failed, after])).toBe("- ✗ `bash` oops\n\nz");
	});

	test("does not read an earlier message's blocks again", () => {
		let reads = 0;
		const block = {
			type: "text",
			get text(): string {
				reads++;
				return "hello";
			},
		};
		const first = { role: "user", content: [block] };
		const last = { role: "assistant", content: "bye" };
		expect(chatMarkdown([first, last])).toBe("> hello\n\nbye");
		const afterFirst = reads;
		expect(afterFirst).toBeGreaterThan(0);
		expect(chatMarkdown([first, last])).toBe("> hello\n\nbye");
		expect(reads).toBe(afterFirst);
	});
});
