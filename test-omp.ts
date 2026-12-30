// Makes omp's own packages (the real file lock and YAML rewrite) resolvable under `bun test`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

const cache = join(homedir(), ".bun", "install", "cache", "@oh-my-pi");

function packageDir(name: string, version: string): string | undefined {
	const dir = join(cache, `${name}@${version}@@@1`);
	return existsSync(dir) ? dir : undefined;
}

function entryOf(dir: string, subpath: string): string | undefined {
	const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
		exports?: Record<string, unknown>;
		main?: string;
	};
	const key = subpath ? `./${subpath}` : ".";
	let target = pkg.exports?.[key];
	if (target === undefined && !subpath && pkg.exports) target = pkg.exports;
	if (target === undefined) target = pkg.main;
	if (typeof target === "string") return join(dir, target);
	if (target && typeof target === "object") {
		const map = target as Record<string, unknown>;
		const pick = map.import ?? map.default ?? map.browser ?? Object.values(map).find(value => typeof value === "string");
		if (typeof pick === "string") return join(dir, pick);
	}
	return undefined;
}

function installedVersion(): string | undefined {
	if (!existsSync(cache)) return undefined;
	const versions = [
		...new Set(
			readdirSync(cache)
				.map(name => name.split("@@@")[0]!.split("@").pop()!)
				.filter(version => /^\d+\.\d+\.\d+$/.test(version)),
		),
	].sort();
	const running = basename(process.execPath);
	return versions.includes(running) ? running : versions.at(-1);
}

const version = installedVersion();
if (version) {
	Bun.plugin({
		name: "omp-cache",
		setup(build) {
			build.onResolve({ filter: /^@oh-my-pi\// }, args => {
				const [name, ...rest] = args.path.slice("@oh-my-pi/".length).split("/");
				const dir = name ? packageDir(name, version) : undefined;
				if (!dir) return undefined;
				const entry = entryOf(dir, rest.join("/"));
				return entry && existsSync(entry) ? { path: entry } : undefined;
			});
		},
	});
}
