import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	loadEsbuild,
	prepareExtensionBundle,
	rewriteLocationGlobals,
} from "../src/core/extensions/extension-bundle.ts";

/** Import bundled entries in a plain Node process with the native loader installed, as Pi does. */
function importInNode(files: string[], expression: string): unknown {
	const body = `
		const mods = await Promise.all(${JSON.stringify(files.map((f) => pathToFileURL(f).href))}.map((u) => import(u)));
		process.stdout.write(JSON.stringify(${expression}));
	`;
	return JSON.parse(runWithNativeLoader({ buildDir: path.dirname(files[0]) }, body));
}

const nativeLoaderModule = fileURLToPath(new URL("../src/core/extensions/native-loader.ts", import.meta.url));

/** Run `body` in a plain Node process with the native loader's hooks installed for `buildDir`. */
function runWithNativeLoader(bundle: { buildDir: string }, body: string): string {
	const script = `
		const { installNativeExtensionLoader, registerBundleDir } = await import(${JSON.stringify(pathToFileURL(nativeLoaderModule).href)});
		const { createJiti } = await import("jiti");
		installNativeExtensionLoader({}, (parent) => createJiti(parent, { moduleCache: false, tryNative: false }));
		registerBundleDir(${JSON.stringify(bundle.buildDir)});
		${body}
	`;
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout;
}

describe("extension bundle cache", () => {
	let root: string;
	let cacheRoot: string;
	let entryA: string;
	let entryB: string;
	let shared: string;

	const prepare = (entries = [entryA, entryB], hostSpecifiers: string[] = [], forceRebuild = false) =>
		prepareExtensionBundle({ entries, hostSpecifiers, cacheRoot, piVersion: "test", forceRebuild });
	const ready = async (...args: Parameters<typeof prepare>) => {
		const result = await prepare(...args);
		if (result.kind !== "ready") throw new Error(result.reason);
		return result;
	};

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-bundle-test-")));
		cacheRoot = path.join(root, "cache");
		const src = path.join(root, "ext");
		fs.mkdirSync(path.join(src, "lib"), { recursive: true });
		shared = path.join(src, "lib", "shared.ts");
		fs.writeFileSync(shared, "export const state: { loads: number } = { loads: 0 };\nstate.loads++;\n");
		fs.writeFileSync(
			path.join(src, "lib", "legacy.cjs"),
			'module.exports = { dir: __dirname, file: __filename, sibling: require.resolve("./shared.ts") };\n',
		);
		entryA = path.join(src, "a.ts");
		fs.writeFileSync(
			entryA,
			[
				'import { state } from "./lib/shared.js";',
				'import legacy from "./lib/legacy.cjs";',
				"const literal = 'import.meta.url';",
				"const template = `import.meta.url`;",
				"const spaced = import . meta . url;",
				'const { __dirname } = { __dirname: "own binding" };',
				"export const where = { url: import.meta.url, dir: import.meta.dirname, legacy, state, literal, template, spaced, own: __dirname };",
				"export default function a() {}",
			].join("\n"),
		);
		entryB = path.join(src, "b.ts");
		fs.writeFileSync(
			entryB,
			'import { state } from "./lib/shared.js";\nexport const state2 = state;\nexport default function b() {}\n',
		);
	});

	afterEach(() => {
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("bundles entries with one shared module instance and original source locations", async () => {
		const result = await prepare();
		expect(result.kind).toBe("ready");
		if (result.kind !== "ready") return;
		const observed = importInNode(
			[result.entries.get(entryA)!, result.entries.get(entryB)!],
			`{
			sameState: mods[0].where.state === mods[1].state2,
			loads: mods[0].where.state.loads,
			url: mods[0].where.url,
			dir: mods[0].where.dir,
			legacyDir: mods[0].where.legacy.dir,
			legacyFile: mods[0].where.legacy.file,
			sibling: mods[0].where.legacy.sibling,
			literal: mods[0].where.literal,
			template: mods[0].where.template,
			spaced: mods[0].where.spaced,
			own: mods[0].where.own,
		}`,
		);
		expect(observed).toEqual({
			sameState: true,
			loads: 1,
			url: pathToFileURL(entryA).href,
			dir: path.dirname(entryA),
			legacyDir: path.join(path.dirname(entryA), "lib"),
			legacyFile: path.join(path.dirname(entryA), "lib", "legacy.cjs"),
			sibling: shared,
			literal: "import.meta.url",
			template: "import.meta.url",
			spaced: pathToFileURL(entryA).href,
			own: "own binding",
		});
	});

	it("leaves host specifiers as bare imports for the native loader to serve", async () => {
		fs.writeFileSync(entryB, 'import { host } from "pi-host-fake";\nexport default function b() { return host; }\n');
		const result = await prepare([entryB], ["pi-host-fake"]);
		expect(result.kind).toBe("ready");
		if (result.kind !== "ready") return;
		expect(fs.readFileSync(result.entries.get(entryB)!, "utf8")).toMatch(/from\s*["']pi-host-fake["']/);
	});

	it("reuses an unchanged build and rebuilds into a new directory after an input changes", async () => {
		const first = await prepare();
		const second = await prepare();
		expect(first.kind === "ready" && second.kind === "ready").toBe(true);
		if (first.kind !== "ready" || second.kind !== "ready") return;
		expect(second.rebuilt).toBe(false);
		expect(second.buildDir).toBe(first.buildDir);

		fs.writeFileSync(shared, "export const state = { loads: 100 };\n");
		const third = await prepare();
		expect(third.kind).toBe("ready");
		if (third.kind !== "ready") return;
		expect(third.rebuilt).toBe(true);
		expect(third.buildDir).not.toBe(first.buildDir);
		expect(importInNode([third.entries.get(entryB)!], "mods[0].state2.loads")).toBe(100);
	});

	it("prunes a superseded build only when no live process has marked it", async () => {
		const deadPid = Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout);
		const ready = async () => {
			const result = await prepare();
			if (result.kind !== "ready") throw new Error(result.reason);
			return result;
		};

		const abandoned = await ready();
		fs.rmSync(path.join(abandoned.buildDir, `.in-use-${process.pid}`));
		fs.writeFileSync(path.join(abandoned.buildDir, `.in-use-${deadPid}`), "");
		fs.writeFileSync(shared, "export const state = { loads: 2 };\n");
		const inUse = await ready();
		expect(fs.existsSync(abandoned.buildDir)).toBe(false);

		fs.writeFileSync(shared, "export const state = { loads: 3 };\n");
		await ready();
		expect(fs.existsSync(inUse.buildDir)).toBe(true); // still marked by this live process
	});

	it("removes staging directories left by writers that died", async () => {
		await ready();
		const key = fs
			.readdirSync(cacheRoot)
			.find((name) => name.endsWith(".json"))!
			.slice(0, -".json".length);
		const deadPid = Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).stdout);
		const abandoned = path.join(cacheRoot, `.staging-${key}-crashed`);
		fs.mkdirSync(abandoned);
		fs.writeFileSync(path.join(abandoned, `.in-use-${deadPid}`), "");
		fs.writeFileSync(shared, "export const state = { loads: 9 };\n");
		await ready();
		expect(fs.existsSync(abandoned)).toBe(false);
	});

	it("rebuilds when a package.json that guided resolution changes", async () => {
		const pkg = path.join(root, "ext", "package.json");
		fs.writeFileSync(pkg, JSON.stringify({ name: "ext", type: "module" }));
		const first = await prepare();
		fs.writeFileSync(pkg, JSON.stringify({ name: "ext", type: "module", version: "2.0.0" }));
		const second = await prepare();
		expect(first.kind === "ready" && second.kind === "ready" && second.rebuilt).toBe(true);
	});

	it("keeps builds usable for lazy imports when two processes start cold at once", async () => {
		fs.writeFileSync(path.join(root, "ext", "lib", "lazy.ts"), "export const lazyValue = 'lazy';\n");
		fs.writeFileSync(
			entryB,
			"export const loadLazy = () => import('./lib/lazy.js');\nexport default function b() {}\n",
		);
		const bundleModule = fileURLToPath(new URL("../src/core/extensions/extension-bundle.ts", import.meta.url));
		const script = `
			const { prepareExtensionBundle } = await import(${JSON.stringify(pathToFileURL(bundleModule).href)});
			const result = await prepareExtensionBundle(${JSON.stringify({ entries: [entryA, entryB], hostSpecifiers: [], cacheRoot, piVersion: "test" })});
			if (result.kind !== "ready") throw new Error(result.reason);
			const entry = await import(new URL("file://" + result.entries.get(${JSON.stringify(entryB)})).href);
			await new Promise((resolve) => setTimeout(resolve, 1500));
			process.stdout.write((await entry.loadLazy()).lazyValue);
		`;
		const run = () =>
			new Promise<string>((resolve, reject) => {
				const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
					stdio: ["ignore", "pipe", "pipe"],
				});
				let out = "";
				let err = "";
				child.stdout.on("data", (d) => {
					out += d;
				});
				child.stderr.on("data", (d) => {
					err += d;
				});
				child.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(err))));
			});
		expect(await Promise.all([run(), run()])).toEqual(["lazy", "lazy"]);
	});

	it("reports an unusable cache directory instead of throwing", async () => {
		fs.writeFileSync(cacheRoot, "not a directory");
		const result = await prepare();
		expect(result.kind).toBe("unavailable");
	});

	it("rebuilds into new URLs when forced, as /reload does", async () => {
		const first = await ready();
		const second = await ready(undefined, undefined, true);
		expect(second.rebuilt).toBe(true);
		expect(second.entries.get(entryA)).not.toBe(first.entries.get(entryA));
	});

	it("emits .mjs so output stays ESM under any enclosing package scope", async () => {
		fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "commonjs" }));
		const result = await ready();
		expect(result.entries.get(entryA)).toMatch(/\.mjs$/);
		expect(importInNode([result.entries.get(entryB)!], "typeof mods[0].default")).toBe("function");
	});

	it("rebuilds after a package manager install changes node_modules state", async () => {
		const dep = path.join(root, "ext", "node_modules", "dep");
		fs.mkdirSync(dep, { recursive: true });
		fs.writeFileSync(path.join(dep, "package.json"), JSON.stringify({ name: "dep", main: "index.js" }));
		fs.writeFileSync(path.join(dep, "index.js"), "module.exports = 1;\n");
		fs.writeFileSync(entryB, 'import dep from "dep";\nexport default function b() { return dep; }\n');
		await ready();
		fs.writeFileSync(path.join(root, "ext", "node_modules", ".package-lock.json"), "{}");
		expect((await ready()).rebuilt).toBe(true);
	});

	it("loads computed require, import, and import.meta.resolve from the source file as jiti did", async () => {
		fs.writeFileSync(path.join(root, "ext", "lib", "helper.cjs"), "module.exports = 'helper';\n");
		// Only TypeScript exists for this target, and it uses syntax Node cannot strip.
		fs.writeFileSync(
			path.join(root, "ext", "lib", "ts-helper.ts"),
			"class Holder { constructor(private readonly value: string) {} read() { return this.value; } }\nexport const value = new Holder('ts').read();\n",
		);
		fs.writeFileSync(
			entryB,
			[
				"export const viaRequire = (n: string) => require(n);",
				"export const viaConcat = (n: string) => require('./lib/' + n);",
				"export const viaImport = (n: string) => import /* lazy */ (n);",
				// biome-ignore lint/suspicious/noTemplateCurlyInString: fixture source text, not a template
				"export const viaTemplate = (n: string) => import(`${n}`);",
				"export const viaMeta = (n: string) => import.meta.resolve(n);",
				"export const viaResolve = (n: string) => require.resolve(n);",
				"export default function b() {}",
			].join("\n"),
		);
		const result = await ready();
		const out = runWithNativeLoader(
			result,
			`const m = await import(${JSON.stringify(pathToFileURL(result.entries.get(entryB)!).href)});
			process.stdout.write(JSON.stringify([
				m.viaRequire("./lib/helper.cjs"),
				m.viaConcat("helper.cjs"),
				(await m.viaImport("./lib/helper.cjs")).default,
				(await m.viaTemplate("./lib/helper.cjs")).default,
				m.viaMeta("./lib/helper.cjs"),
				m.viaRequire("./lib/ts-helper.js").value,
				(await m.viaImport("./lib/ts-helper.js")).value,
				m.viaResolve("./lib/ts-helper.js"),
			]));`,
		);
		const helperUrl = pathToFileURL(path.join(root, "ext", "lib", "helper.cjs")).href;
		expect(JSON.parse(out)).toEqual([
			"helper",
			"helper",
			"helper",
			"helper",
			helperUrl,
			"ts",
			"ts",
			path.join(root, "ext", "lib", "ts-helper.ts"),
		]);
	});

	it("routes indirect require, which cannot be anchored, to the caller's fallback", async () => {
		fs.writeFileSync(entryB, "const r = require;\nexport default function b(n: string) { return r(n); }\n");
		const result = await prepare();
		expect(result.kind).toBe("unavailable");
		if (result.kind === "unavailable") expect(result.reason).toContain("indirect use of require");
	});

	it("fails loudly if a bare specifier from bundle code escapes the bundle directory", async () => {
		const bundleDir = path.join(root, "fake-bundle");
		fs.mkdirSync(bundleDir);
		fs.writeFileSync(path.join(bundleDir, "e0.mjs"), "export const load = () => import('escapee');\n");
		const escapee = path.join(root, "node_modules", "escapee");
		fs.mkdirSync(escapee, { recursive: true });
		fs.writeFileSync(path.join(escapee, "index.js"), "module.exports = 'wrong module';\n");
		const out = runWithNativeLoader(
			{ buildDir: bundleDir },
			`const m = await import(${JSON.stringify(pathToFileURL(path.join(bundleDir, "e0.mjs")).href)});
			try { await m.load(); process.stdout.write("loaded"); } catch (error) { process.stdout.write(error.message); }`,
		);
		expect(out).toContain('resolved "escapee" at runtime from the extension bundle directory');
	});

	it("reports a build failure instead of throwing", async () => {
		fs.writeFileSync(entryB, "export default function b( {\n");
		const result = await prepare();
		expect(result.kind).toBe("unavailable");
		if (result.kind === "unavailable") expect(result.reason).toContain("b.ts");
	});
});

describe("rewriteLocationGlobals", () => {
	const esbuild = loadEsbuild();

	it("leaves files without location globals to esbuild's native loading", () => {
		expect(rewriteLocationGlobals(esbuild, "export const x = 1;", "/x/a.ts")).toBeUndefined();
	});
});
