/** @jsxImportSource @oh-my-pi/pi-tui */
// The cards of the swarm tools: what each call and result looks like in the
// transcript, collapsed and expanded. All of it is omp's own nodes, so Tern
// draws it natively and any other terminal gets omp's look.

import {
	type JSXNode,
	type KeyEvent,
	nativeRendering,
	type ScrollRequest,
	signal,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { duration, gist, receivers, shownName } from "./summary";

export type ContentPart = { type: string; text?: string };

export interface OpenMemberCard {
	name: string;
	duty: string;
	role?: string;
	owns: string;
	avoid?: string;
	done?: string;
	checkedBy?: string;
	after?: string[];
	agent?: string;
	group?: string;
}

export interface OpenDetails {
	title: string;
	members: OpenMemberCard[];
	/** Members that already were in the room and were given new work. */
	again?: string[];
}

export interface PostDetails {
	n?: number;
	from?: string;
	to?: string[];
	text: string;
	/** What happened after the post, such as who was woken. */
	outcome?: string;
}

export interface ReadDetails {
	count: number;
	first?: number;
	last?: number;
	left: number;
}

export interface ClosedDetails {
	title: string;
	review?: string;
	lesson?: string;
	ms?: number;
	retired: { name: string; reason: string }[];
	finish: boolean;
}

export interface ClarityDetails {
	settled: number;
	total: number;
	open: { id: string; question: string; score: number }[];
	judged: boolean;
}

/** Code marks mean nothing in a line of plain text. */
const plain = (text: string): string => text.replaceAll("`", "");

/** What a tool answered when it has nothing to draw, such as its error. */
export function answerView(content: readonly ContentPart[]): JSXNode {
	return <text text={content.map(({ text }) => text ?? "").join("\n")} wrap="word" />;
}

/** A post in the transcript; cut to three lines until it is expanded. */
export function postView({ n, from, to = [], text, outcome }: PostDetails, expanded: boolean): JSXNode {
	const head = from ? `#${n} ${shownName(from)}${receivers(to)}` : "Post to the board";
	return (
		<col>
			<text spans={[{ t: head, s: "toolTitle strong" }]} truncate="end" />
			{expanded ? <md text={text} /> : <text text={plain(text.trim().replace(/\n\s*\n/g, "\n"))} wrap="word" lines={3} />}
			{outcome && (
				<text spans={[{ t: outcome, s: "muted" }]} {...(expanded ? { wrap: "word" } : { truncate: "end" })} />
			)}
		</col>
	);
}

/** The members a call of swarm_open added or gave new work to; a button opens the member's own session. */
export function openedView({ title, members, again = [] }: OpenDetails, onOpen: () => void, expanded = false): JSXNode {
	const againSet = new Set(again);
	return (
		<col>
			<text spans={[{ t: `Swarm: ${title}`, s: "toolTitle strong" }]} truncate="end" />
			{members.map(member => (
				<col key={member.name}>
					<row gap="sm">
						<text
							grow={1}
							basis={0}
							truncate="end"
							spans={[
								{ t: member.name, s: "strong" },
								{ t: ` ${member.duty}${member.role ? ` @${member.role}` : ""}`, s: "muted" },
								...(member.after?.length ? [{ t: `  after ${member.after.join(", ")}`, s: "dim" }] : []),
								...(againSet.has(member.name) ? [{ t: "  new work", s: "accent" }] : []),
							]}
						/>
						<button text="Open" size="sm" variant="quiet" actions={{ click: `fleet.open=${member.name}` }} />
					</row>
					{expanded && (
						<row>
							<text shrink={0} text={nativeRendering() ? "\u2003" : "  "} />
							<col grow={1} basis={0} min={{ w: 0 }}>
								<text spans={[{ t: "Owns: ", s: "dim" }, { t: plain(member.owns) }]} wrap="word" />
								{member.done && <text spans={[{ t: "Done when: ", s: "dim" }, { t: plain(member.done) }]} wrap="word" />}
								<text spans={[{ t: "Checked by: ", s: "dim" }, { t: member.checkedBy ?? "Lead" }]} />
							</col>
						</row>
					)}
				</col>
			))}
			<button text="Open board" size="sm" onAction={onOpen} />
		</col>
	);
}

/** A read of the board: how many posts, which range, and the text when expanded. */
export function readView(details: ReadDetails, content: readonly ContentPart[], expanded: boolean): JSXNode {
	const { count, first, last, left } = details;
	const range = first === undefined || last === undefined ? "" : first === last ? `, #${first}` : `, #${first} to #${last}`;
	const head = count === 0 ? "No unread posts" : `Read ${count} post${count === 1 ? "" : "s"}${range}${left > 0 ? ` · ${left} left` : ""}`;
	const answer = content.map(({ text }) => text ?? "").join("\n");
	return (
		<col>
			<text spans={[{ t: head, s: "toolTitle strong" }]} truncate="end" />
			{expanded && <md text={count === 0 ? answer.replace(/^No unread posts\.\s*/, "") : answer} />}
		</col>
	);
}

/** A close: the finished job with its time and review, or the members that were retired. */
export function closedView(details: ClosedDetails, expanded: boolean): JSXNode {
	const { title, review, lesson, ms, retired, finish } = details;
	const head = finish
		? `✓ ${title}${ms !== undefined ? ` · ${duration(ms)}` : ""}`
		: `Retired ${retired.map(({ name }) => name).join(", ")}`;
	return (
		<col>
			<text spans={[{ t: head, s: finish ? "success strong" : "toolTitle strong" }]} truncate="end" />
			{finish &&
				review &&
				(expanded ? <md text={review} /> : <text spans={[{ t: gist(review), s: "muted" }]} truncate="end" />)}
			{finish && expanded && lesson && <md text={`**For next time** ${lesson}`} />}
			{retired.length > 0 && (finish || expanded) && (
				<text
					spans={[
						{
							t: expanded
								? retired.map(({ name, reason }) => `${name}: ${reason}`).join("\n")
								: `Retired ${retired.map(({ name }) => name).join(", ")}`,
							s: "muted",
						},
					]}
					wrap="word"
				/>
			)}
		</col>
	);
}

/** The ambiguity check: how many points are settled and which are still open. */
export function clarityView(
	details: ClarityDetails,
	content: readonly ContentPart[],
	expanded: boolean,
): JSXNode {
	const { settled, total, open, judged } = details;
	const reason = /^Judge unavailable \((.*?)\)\./s.exec(content[0]?.text ?? "")?.[1];
	const head = judged
		? `Clear ${settled}/${total}${open.length > 0 ? ` · open: ${open.map(({ id }) => id).join(", ")}` : ""}`
		: `Judge unavailable${reason ? ` · ${reason}` : ""}`;
	return (
		<col>
			<text spans={[{ t: head, s: judged ? "toolTitle strong" : "warning strong" }]} truncate="end" />
			{expanded &&
				open.map(({ id, question, score }) => (
					<text
						key={id}
						spans={[{ t: id, s: "strong" }, { t: judged ? ` ${score.toFixed(2)}  ` : "  ", s: "muted" }, { t: question }]}
						wrap="word"
					/>
				))}
		</col>
	);
}

/** A yes/no question above any open overlay, such as the session picker. */
export function confirmView(options: { title: string; body: string; done(answer: boolean): void }): JSXNode {
	const { title, body, done } = options;
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		const letter = key.text?.toLowerCase();
		if (key.id === "enter" || letter === "y") {
			done(true);
			return true;
		}
		if (key.id === "escape" || key.id === "ctrl+c" || letter === "n" || letter === "q") {
			done(false);
			return true;
		}
		return false;
	};
	return (
		<overlay key="confirm" size="md" modal head={title} onKey={onKey}>
			<col key="body" gap="sm">
				<text text={body} wrap="word" />
				<text
					spans={[
						{ t: "y", s: "key" },
						{ t: " yes · ", s: "dim" },
						{ t: "n", s: "key" },
						{ t: " no · ", s: "dim" },
						{ t: "Esc", s: "key" },
						{ t: " no", s: "dim" },
					]}
				/>
			</col>
		</overlay>
	);
}

/** The help page as a scrollable overlay; `?`, `q` or Esc closes it. */
export function helpView(markdown: string, done: () => void): JSXNode {
	const top = signal(0);
	const scroll = signal<ScrollRequest | undefined>(undefined);
	let moves = 0;
	/** The last start row the terminal branch painted; 0 until it paints. */
	let maxTop = 0;
	const move = (by: ScrollRequest["by"]): void => {
		const step = by === "line-up" ? -1 : by === "line-down" ? 1 : by === "page-up" ? -10 : 10;
		top.set(Math.max(0, Math.min(maxTop, top() + step)));
		scroll.set({ by, n: ++moves });
	};
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		const letter = key.text?.toLowerCase();
		if (key.id === "escape" || key.id === "q" || letter === "q" || key.text === "?") {
			done();
			return true;
		}
		if (key.id === "down" || letter === "j") {
			move("line-down");
			return true;
		}
		if (key.id === "up" || letter === "k") {
			move("line-up");
			return true;
		}
		if (key.id === "pagedown" || key.id === "space") {
			move("page-down");
			return true;
		}
		if (key.id === "pageup") {
			move("page-up");
			return true;
		}
		return false;
	};
	const body = (<md text={markdown} />) as UiNode;
	if (nativeRendering()) {
		return (
			<overlay key="help" size="lg" modal head="Swarm help" onKey={onKey}>
				<col key="body" gap="sm" scroll={scroll}>
					{body}
					<text spans={[{ t: "? / Esc / q", s: "key" }, { t: " close", s: "dim" }]} />
				</col>
			</overlay>
		);
	}
	let drawn: { width: number; theme: unknown; rows: readonly string[] } | undefined;
	const paint = (width: number): readonly string[] => {
		const theme = currentTheme();
		if (drawn?.width !== width || drawn.theme !== theme) {
			drawn = { width, theme, rows: renderBlock(body, width, { theme }).rows };
		}
		const rows = drawn.rows;
		// The overlay adds a border row above and below the body.
		const total = Math.max(5, (process.stdout.rows ?? 24) - 2);
		// The last two rows are the gap and the keys.
		const height = total - 2;
		maxTop = Math.max(0, rows.length - height);
		const start = Math.min(maxTop, top());
		const hint = rows.length > height ? "j k scroll · ? / Esc / q close" : "? / Esc / q close";
		return [...rows.slice(start, start + height), "", hint];
	};
	return (
		<overlay key="help" size="lg" modal head="Swarm help" onKey={onKey}>
			<canvas key="body" paint={paint} />
		</overlay>
	);
}
