// The end of an agent's conversation, read from its transcript file.

import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** Most messages shown in a chat. */
const CHAT_MESSAGES = 50;
/** Bytes read from the end of a transcript at first; doubled until a message is found. */
const CHAT_TAIL_BYTES = 256 * 1024;

export interface ChatMessage {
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
			const first = (text.split("\n").find(line => line.trim() !== "") ?? "").replace(/[*_`#>]+/g, "").trim();
			if (isError) parts.push(`- ✗ \`${toolName}\` ${first.slice(0, 200)}`);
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
export function transcriptTail(path: string): ChatMessage[] {
	const file = openSync(path, "r");
	try {
		const { size } = fstatSync(file);
		let bytes = CHAT_TAIL_BYTES;
		for (;;) {
			const from = Math.max(0, size - bytes);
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
			if (messages.length > 0 || from === 0) return messages;
			bytes *= 2;
		}
	} finally {
		closeSync(file);
	}
}
