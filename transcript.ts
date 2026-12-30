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

/** The Markdown lines of one message. */
function messageParts({ role, content, isError, toolName }: ChatMessage): string[] {
	const parts: string[] = [];
	const quote = (text: string): void => {
		const lines = text.trim().split("\n");
		const cut = lines.length > 12 ? [...lines.slice(0, 12), "…"] : lines;
		if (text.trim() !== "") parts.push(cut.map(line => `> ${line}`).join("\n"));
	};
	const blocks: { type?: string; text?: string; name?: string; arguments?: Record<string, unknown> }[] =
		typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
	const text = blocks.flatMap(block => (block.type === "text" && block.text ? [block.text] : [])).join("\n");
	if (role === "toolResult") {
		const first = (text.split("\n").find(line => line.trim() !== "") ?? "").replace(/[*_`#>]+/g, "").trim();
		if (isError) parts.push(`- ✗ \`${toolName}\` ${first.slice(0, 200)}`);
		return parts;
	}
	if (role !== "assistant") {
		quote(text);
		return parts;
	}
	for (const block of blocks) {
		if (block.type === "text" && block.text?.trim()) parts.push(block.text.trim());
		if (block.type !== "toolCall") continue;
		const { i: intent, ...args } = block.arguments ?? {};
		const about = typeof intent === "string" && intent ? intent : JSON.stringify(args);
		parts.push(`- \`${block.name}\` ${about.replace(/\s+/g, " ").replaceAll("`", "'").slice(0, 160)}`);
	}
	return parts;
}

/** What one message drew last time, and the content it drew from. */
interface DrawnMessage {
	isError: boolean | undefined;
	content: unknown;
	parts: string[];
}

/** What each message drew last time; the last one is still being written and is drawn afresh. */
const drawnMessages = new WeakMap<ChatMessage, DrawnMessage>();

/** A shallow copy of `content`; its blocks are replaced, not edited in place, when a message changes. */
const contentSnapshot = (content: unknown): unknown => (Array.isArray(content) ? content.slice() : content);

const sameContent = (a: unknown, b: unknown): boolean => {
	if (a === b) return true;
	if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
};

/** The end of an agent's conversation as Markdown: what it said, and one line per tool call. */
export function chatMarkdown(messages: readonly ChatMessage[]): string {
	const tail = messages.slice(-CHAT_MESSAGES);
	const parts: string[] = [];
	for (let i = 0; i < tail.length; i++) {
		const message = tail[i];
		const last = i === tail.length - 1;
		let own: string[] | undefined;
		if (!last) {
			const drawn = drawnMessages.get(message);
			if (drawn && drawn.isError === message.isError && sameContent(drawn.content, message.content)) {
				own = drawn.parts;
			}
		}
		if (!own) {
			own = messageParts(message);
			if (!last) {
				drawnMessages.set(message, {
					isError: message.isError,
					content: contentSnapshot(message.content),
					parts: own,
				});
			}
		}
		parts.push(...own);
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
