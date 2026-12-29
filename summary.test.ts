import { describe, expect, test } from "bun:test";
import { ago, duration, gist, progress, receivers, shownName, stateLine } from "./summary";
import { LEAD, USER } from "./store";

describe("ago", () => {
	test("reads now under a minute, then minutes, hours and days", () => {
		expect(ago(0)).toBe("now");
		expect(ago(59_000)).toBe("now");
		expect(ago(60_000)).toBe("1m");
		expect(ago(59 * 60_000)).toBe("59m");
		expect(ago(60 * 60_000)).toBe("1h");
		expect(ago(23 * 3_600_000)).toBe("23h");
		expect(ago(24 * 3_600_000)).toBe("1d");
	});
});

describe("duration", () => {
	test("reads under a minute, then minutes, then hours and minutes", () => {
		expect(duration(0)).toBe("<1m");
		expect(duration(59_000)).toBe("<1m");
		expect(duration(60_000)).toBe("1m");
		expect(duration(59 * 60_000)).toBe("59m");
		expect(duration(60 * 60_000)).toBe("1h");
		expect(duration(65 * 60_000)).toBe("1h 5m");
	});
});

describe("progress", () => {
	test("counts every state and leaves retired out", () => {
		expect(
			progress(["active", "active", "waiting", "paused", "stopped", "standing by", "not started", "retired"]),
		).toEqual({ working: 2, waiting: 1, trouble: 2, idle: 1, notStarted: 1 });
	});
});

describe("stateLine", () => {
	const base = { waits: [] as string[] };

	test("says what each state is doing", () => {
		expect(stateLine({ ...base, state: "active" })).toBe("working");
		expect(stateLine({ ...base, state: "active", activity: "running tests" })).toBe("running tests");
		expect(stateLine({ ...base, state: "waiting", waits: ["Checker", "Store"] })).toBe("waits for Checker, Store");
		expect(stateLine({ ...base, state: "paused", paused: "rate limited" })).toBe("paused: rate limited");
		expect(stateLine({ ...base, state: "stopped" })).toBe("stopped");
		expect(stateLine({ ...base, state: "not started" })).toBe("not started");
		expect(stateLine({ ...base, state: "retired", retired: "done" })).toBe("retired: done");
		expect(stateLine({ ...base, state: "standing by" })).toBe("idle");
		expect(stateLine({ ...base, state: "standing by", last: "posted #4" })).toBe("idle · posted #4");
	});
});

describe("names and gist", () => {
	test("shows the coordinator as Lead and the user as You", () => {
		expect(shownName(LEAD)).toBe("Lead");
		expect(shownName(USER)).toBe("You");
		expect(shownName("Parser")).toBe("Parser");
		expect(receivers([])).toBe("");
		expect(receivers([LEAD, USER, "Parser"])).toBe(" → Lead, You, Parser");
	});

	test("gist takes the first non-empty line and strips markdown marks", () => {
		expect(gist("\n\n## **Bold** `code`\nsecond")).toBe("Bold code");
		expect(gist("   ")).toBe("");
	});
});
