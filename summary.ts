// Shared wording for the board, the status line and the tool cards.

import { LEAD, type MemberState, USER } from "./store";

/** How a name reads on screen: the coordinator is Lead, the user is You. */
export const shownName = (name: string): string => (name === LEAD ? "Lead" : name === USER ? "You" : name);

/** The receivers of a post, as ` → A, B`; empty when nobody was mentioned. */
export const receivers = (to: readonly string[]): string => (to.length > 0 ? ` → ${to.map(shownName).join(", ")}` : "");

/** The first line of a post that says something, as plain text. */
export const gist = (text: string): string => {
	let start = 0;
	for (;;) {
		const end = text.indexOf("\n", start);
		const line = text.slice(start, end === -1 ? undefined : end);
		if (line.trim() !== "") return line.replace(/[*_`#>]+/g, "").trim();
		if (end === -1) return "";
		start = end + 1;
	}
};

/** A short age: now, 5m, 3h, 2d. */
export function ago(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return "now";
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	return `${Math.floor(hours / 24)}d`;
}

/** How long something took: <1m, 12m, 1h 5m. */
export function duration(ms: number): string {
	const minutes = Math.floor(Math.max(0, ms) / 60000);
	if (minutes < 1) return "<1m";
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

export interface Progress {
	working: number;
	waiting: number;
	trouble: number;
	idle: number;
	notStarted: number;
}

/** Counts members by what they are doing; retired members do not count. */
export function progress(states: readonly MemberState[]): Progress {
	const counts: Progress = { working: 0, waiting: 0, trouble: 0, idle: 0, notStarted: 0 };
	for (const state of states) {
		if (state === "active") counts.working++;
		else if (state === "waiting") counts.waiting++;
		else if (state === "paused" || state === "stopped") counts.trouble++;
		else if (state === "standing by") counts.idle++;
		else if (state === "not started") counts.notStarted++;
	}
	return counts;
}

/** One line saying what a member is doing now. */
export function stateLine(o: {
	state: MemberState;
	activity?: string;
	paused?: string;
	waits: string[];
	retired?: string;
	last?: string;
}): string {
	switch (o.state) {
		case "active":
			return o.activity || "working";
		case "waiting":
			return o.waits.length > 0 ? `waits for ${o.waits.join(", ")}` : "waiting";
		case "paused":
			return `paused: ${o.paused ?? "error"}`;
		case "stopped":
			return "stopped";
		case "not started":
			return "not started";
		case "retired":
			return o.retired ? `retired: ${o.retired}` : "retired";
		case "standing by":
			return o.last ? `idle · ${o.last}` : "idle";
	}
}
