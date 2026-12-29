// Help text, command completions and the short notes shown after a command.

export const HELP = `# Swarm mode

Swarm mode turns this thread into one room, and the room stays open from one job to the next. Every agent the lead starts joins the same room, and posts and members are kept when a job ends. A job is one piece of work the lead splits between members; a small question or change is faster without one.

## Examples

- \`/swarm Add CSV, JSON and XML export, with tests for each\`
- \`/swarm Review this branch: security, performance, tests\`
- \`/swarm-plan Move the app from REST to GraphQL\`

## Commands

- \`/swarm\` — turn swarm mode on, or open the room's board
- \`/swarm <task>\` — give the lead a task to split into a job
- \`/swarm board\` — open the board
- \`/swarm post <text>\` — write to the room as You, e.g. \`/swarm post @Parser use tabs\`
- \`/swarm off\` — turn swarm mode off; the room stays
- \`/swarm config\` — edit duties, questions, keys and prompts
- \`/swarm help\` — this page
- \`/swarm-plan [task]\` — plan a task with questions first

## On the board

- \`w\` writes a post; \`tab\` completes \`@Name\`
- \`?\` shows the symbols and keys
- \`@You\` is you; \`@lead\` is the coordinator; \`@all\` wakes everyone

Best for work that splits into independent pieces. A small change is faster without a swarm.`;

/** What follows `/swarm ` in the command menu. */
export const COMPLETIONS: Record<string, string> = {
	board: "Open the room's board",
	post: "Write to a member: post @Parser use tabs",
	off: "Turn swarm mode off",
	config: "Edit duties, questions, keys and prompts",
	help: "How it works, with examples",
};

/** Short notes after a command; `{key}` is the board key, `{path}` the saved file. */
export const NEXT: Record<"on" | "task" | "plan" | "off" | "config", string> = {
	on: "Swarm mode is on. Give the lead a task, or press {key} for the board.",
	task: "The lead is splitting the work. {key} opens the board.",
	plan: "Answer the questions. Approving the plan starts the swarm in this thread's room.",
	off: "Swarm mode is off. /swarm brings the room back.",
	config: "Saved {path}. It applies to the next command.",
};
