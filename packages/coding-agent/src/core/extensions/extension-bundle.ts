/**
 * Extension bundle cache for the bundled Node runtime.
 *
 * Loading extensions module by module costs roughly 0.7 ms per module, and a typical
 * configuration pulls in thousands of modules (each package's copy of Effect alone is ~400).
 * This module bundles every enabled extension entry in one esbuild build (ESM with code
 * splitting, so code shared between extensions stays a single instance) and caches the output on
 * disk. A warm startup validates the cache and imports about a hundred files natively.
 *
 * Collaborators: `loader.ts` calls {@link prepareExtensionBundle} with the resolved entry paths
 * and the exact host specifiers served by `native-loader.ts` (the keys of `VIRTUAL_MODULES`).
 * esbuild leaves those imports unresolved; at import time the native hooks satisfy them with
 * Pi's already-loaded modules. If preparation fails, `loader.ts` loads the extensions with jiti.
 *
 * Cache layout, under `cacheRoot`:
 * - `<key>.json` — the pointer for one extension set. `key` hashes the entry list, Pi version,
 *   and esbuild version, so changing any of those starts a new key. Builds under other keys are
 *   never pruned; delete them by hand only while no Pi process uses this cache directory, since
 *   a running process may still read lazy chunks from them. The pointer names the current build
 *   directory and records the mtime and size of its inputs: every bundled file, each file's
 *   nearest `package.json`, each tsconfig used, and the package-manager install-state files
 *   (`.modules.yaml`, `.pnpm/lock.yaml`, `.package-lock.json`) of every enclosing
 *   `node_modules`. The cache is reused while all of those match (contents are not hashed);
 *   otherwise Pi rebuilds into a new directory. Files are stamped before esbuild reads them, so a file saved
 *   during a build triggers another rebuild on the next start.
 * - `.staging-<key>-<id>/` — a build in progress, marked `.in-use-<pid>` by its writer and moved
 *   to `<key>-<id>-<pid>/` when published. Lazily imported chunks are read from disk long after
 *   startup, so a process that uses a build also writes its `.in-use-<pid>` marker into it.
 * - `.retired-<key>-<id>-<pid>` — written by the writer that replaced that build as the pointer
 *   target. Retired builds without a live user, and staging directories whose writer died, are
 *   deleted by later rebuilds.
 *
 * Why deletion cannot hit a build in use: a reader marks a build and then re-reads the pointer,
 * using the build only if it is still current; a build is retired only after it stopped being
 * current, and is never current again. So any reader still using it marked it before retirement.
 *
 * Bundling must not change what a module observes about its own location: free references to
 * `import.meta.url/dirname/filename`, `__dirname`, `__filename`, `require.resolve`, and
 * `import.meta.resolve` are bound to the original source file ({@link rewriteLocationGlobals}).
 * `require(x)`/`import(x)` calls esbuild cannot bundle are reported by esbuild with their exact
 * location; a second build pass anchors each of them to its source file ({@link anchorCallSites}).
 * Indirect uses of `require` cannot be anchored and make the bundle unavailable. Native addons and
 * packages that locate files with computed paths stay external, imported by absolute path from
 * their installed location.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type * as Esbuild from "esbuild";

const BUNDLE_FORMAT_VERSION = 5;
/** Packages that locate native binaries or data files with computed paths at runtime. */
const EXTERNAL_PACKAGES = /^(sharp|fsevents|@img\/[^/]+|playwright-core|playwright|esbuild)(\/.*)?$/;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
/**
 * Global through which bundled code performs runtime loads. `native-loader.ts` installs it with
 * {@link RuntimeLoader} semantics before any bundle is imported.
 */
export const RUNTIME_LOADER_KEY = "__piExtensionRuntimeLoader";

/**
 * Loads that bundled code performs at runtime, each relative to the original source file `parent`
 * (a file URL). Module loads (`import`, `require`) and `require.resolve` go through a fresh,
 * non-caching jiti instance configured like the jiti extension loader, so resolution and
 * TypeScript handling match loading without the bundle; a module loaded this way is evaluated
 * separately from any copy of it inside the bundle. Builtins and non-file URLs (`data:`,
 * `node:`) load natively. `resolve` (`import.meta.resolve`) only resolves: host packages give
 * their `pi-virtual:` URL, other specifiers resolve through jiti.
 */
export interface RuntimeLoader {
	import(parent: string, id: unknown, options?: unknown): Promise<unknown>;
	require(parent: string, id: unknown): unknown;
	/** `require.resolve` semantics. */
	requireResolve(parent: string, id: string, options?: unknown): string;
	/** `import.meta.resolve` semantics. */
	resolve(parent: string, id: string): string;
}

/**
 * Prepended to every output file. Bundled modules run from the cache directory, so these helpers
 * take the original source URL: `__piRequireFrom(url)` for computed `require`, `__piImportFrom(url)`
 * for computed `import()`, and `__piResolveFrom(url, id)` for `import.meta.resolve`.
 */
const BANNER = [
	"import { createRequire as __piCreateRequire } from 'node:module';",
	"const require = __piCreateRequire(import.meta.url);",
	`const __piRuntime = () => globalThis[${JSON.stringify(RUNTIME_LOADER_KEY)}];`,
	"const __piRequireFrom = (parent) => (id) => __piRuntime().require(parent, id);",
	"const __piImportFrom = (parent) => (id, options) => __piRuntime().import(parent, id, options);",
	"const __piResolveFrom = (parent, id) => __piRuntime().resolve(parent, id);",
	"const __piRequireResolveFrom = (parent) => (id, options) => __piRuntime().requireResolve(parent, id, options);",
].join(" ");
/** esbuild diagnostics for loads it cannot bundle; each names the exact call site. */
const RUNTIME_LOAD_WARNINGS = {
	"unsupported-require-call": "require",
	"unsupported-dynamic-import": "import",
} as const;
const LOCATION_TOKENS = /\bimport\s*\.\s*meta\b|\b__dirname\b|\b__filename\b|\brequire\s*\.\s*resolve\b/;
const IN_USE_PREFIX = ".in-use-";
/** Files package managers rewrite on every install; stamping them catches retargeted links. */
const INSTALL_STATE_FILES = [".modules.yaml", ".pnpm/lock.yaml", ".package-lock.json"];

/** [absolute path, mtimeMs, size]; a missing file is recorded with -1 for both. */
type InputStamp = [string, number, number];

interface BundlePointer {
	formatVersion: number;
	buildDir: string;
	/** Source entry path → bundled entry file, both absolute. */
	entries: Record<string, string>;
	inputs: InputStamp[];
}

export type ExtensionBundleResult =
	| { kind: "ready"; entries: Map<string, string>; buildDir: string; rebuilt: boolean }
	| { kind: "unavailable"; reason: string };

interface PrepareOptions {
	/** Absolute, canonical entry paths in load order. */
	entries: string[];
	/** Specifiers left unresolved for the native loader to serve from the host. */
	hostSpecifiers: readonly string[];
	cacheRoot: string;
	piVersion: string;
	/**
	 * Build even if the cache is valid. Used for `/reload`: native ESM caches modules by URL for
	 * the life of the process, so new code needs new URLs, and a rebuild also picks up changes
	 * the stamps cannot see.
	 */
	forceRebuild?: boolean;
}

/** esbuild is a runtime dependency of the bundled Node distribution; load it only when needed. */
export function loadEsbuild(): typeof Esbuild {
	return createRequire(import.meta.url)("esbuild") as typeof Esbuild;
}

function stamp(file: string): InputStamp {
	try {
		const stat = fs.statSync(file);
		return [file, stat.mtimeMs, stat.size];
	} catch {
		return [file, -1, -1];
	}
}

function inputsUnchanged(inputs: InputStamp[]): boolean {
	return inputs.every(([file, mtimeMs, size]) => {
		const [, nowMtime, nowSize] = stamp(file);
		return nowMtime === mtimeMs && nowSize === size;
	});
}

function readPointer(pointerFile: string): BundlePointer | undefined {
	try {
		const pointer = JSON.parse(fs.readFileSync(pointerFile, "utf8")) as BundlePointer;
		return pointer.formatVersion === BUNDLE_FORMAT_VERSION ? pointer : undefined;
	} catch {
		return undefined;
	}
}

/** Nearest file named `name` at or above `dir`, stopping after the package root. */
function nearest(dir: string, name: string): string | undefined {
	for (let current = dir; ; current = path.dirname(current)) {
		const candidate = path.join(current, name);
		if (fs.existsSync(candidate)) return candidate;
		if (fs.existsSync(path.join(current, "package.json")) || path.dirname(current) === current) return undefined;
	}
}

function loaderFor(file: string): Esbuild.Loader {
	if (/\.[cm]?tsx$/.test(file)) return "tsx";
	if (/\.[cm]?ts$/.test(file)) return "ts";
	if (file.endsWith(".jsx")) return "jsx";
	return "js";
}

/**
 * Bind a module's location globals to its original source path, since the bundle runs from the
 * cache directory. Uses esbuild `define`, which replaces only free references: strings,
 * comments, and a module's own bindings of these names are left alone. `require.resolve` and
 * `import.meta.resolve` are routed to resolvers anchored at the source file (helpers from
 * {@link BANNER}). Returns undefined when the source cannot reference any of them, so esbuild compiles
 * the file itself. TypeScript is compiled here with the nearest tsconfig.json, without following
 * its `extends`.
 */
export function rewriteLocationGlobals(
	esbuild: typeof Esbuild,
	source: string,
	file: string,
	tsconfig?: string,
): string | undefined {
	if (!LOCATION_TOKENS.test(source)) return undefined;
	const url = JSON.stringify(pathToFileURL(file).href);
	const usesRequireResolve = /\brequire\s*\.\s*resolve\b/.test(source);
	const usesMetaResolve = /\bimport\s*\.\s*meta\s*\.\s*resolve\b/.test(source);
	const { code } = esbuild.transformSync(source, {
		loader: loaderFor(file),
		sourcefile: file,
		tsconfigRaw: tsconfig,
		define: {
			"import.meta.url": url,
			"import.meta.dirname": JSON.stringify(path.dirname(file)),
			"import.meta.filename": JSON.stringify(file),
			__dirname: JSON.stringify(path.dirname(file)),
			__filename: JSON.stringify(file),
			...(usesRequireResolve ? { "require.resolve": "__piRequireResolve" } : {}),
			...(usesMetaResolve ? { "import.meta.resolve": "__piMetaResolve" } : {}),
		},
	});
	// One prelude line keeps reported line numbers close to the source's.
	const prelude = [
		usesRequireResolve ? `var __piRequireResolve = __piRequireResolveFrom(${url});` : "",
		usesMetaResolve ? `var __piMetaResolve = (id) => __piResolveFrom(${url}, id);` : "",
	].join("");
	return prelude + code;
}

/** Record that this process builds or imports from `buildDir`. False if the build is gone. */
function markBuildInUse(buildDir: string): boolean {
	try {
		fs.writeFileSync(path.join(buildDir, `${IN_USE_PREFIX}${process.pid}`), "");
		return true;
	} catch {
		return false;
	}
}

function isLive(pid: number): boolean {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function liveUsers(dir: string): { marked: boolean; live: boolean } {
	const users = fs
		.readdirSync(dir)
		.filter((file) => file.startsWith(IN_USE_PREFIX))
		.map((file) => Number(file.slice(IN_USE_PREFIX.length)));
	return { marked: users.length > 0, live: users.some(isLive) };
}

const RETIRED_PREFIX = ".retired-";

/**
 * Delete retired builds of `key` that no live process uses, and staging directories of writers
 * that died. A build is retired only by the writer that replaced it as the pointer target, so it
 * can never become current again; a reader that adopted it marked it while it was current, which
 * is before it was retired. Builds still in use stay retired until a later sweep.
 */
function sweepBuilds(cacheRoot: string, key: string): void {
	for (const name of fs.readdirSync(cacheRoot)) {
		try {
			if (name.startsWith(`.staging-${key}-`)) {
				const users = liveUsers(path.join(cacheRoot, name));
				if (users.marked && !users.live) fs.rmSync(path.join(cacheRoot, name), { recursive: true, force: true });
			} else if (name.startsWith(`${RETIRED_PREFIX}${key}-`)) {
				const dir = path.join(cacheRoot, name.slice(RETIRED_PREFIX.length));
				if (fs.existsSync(dir) && liveUsers(dir).live) continue;
				fs.rmSync(dir, { recursive: true, force: true });
				fs.rmSync(path.join(cacheRoot, name), { force: true });
			}
		} catch {
			// Another process is sweeping concurrently; leave the entry to it.
		}
	}
}

/** A `require(x)` or `import(x)` esbuild could not bundle, located in the loaded contents. */
interface CallSite {
	kind: "require" | "import";
	/** 1-based line. */
	line: number;
	/** 0-based column in UTF-8 bytes, as esbuild reports it. */
	column: number;
}

/** Group esbuild's runtime-load diagnostics by absolute file. */
function collectCallSites(warnings: Esbuild.Message[]): Map<string, CallSite[]> {
	const sites = new Map<string, CallSite[]>();
	for (const warning of warnings) {
		const kind = RUNTIME_LOAD_WARNINGS[warning.id as keyof typeof RUNTIME_LOAD_WARNINGS];
		if (!kind || !warning.location) continue;
		const file = path.resolve("/", warning.location.file);
		sites.set(file, [
			...(sites.get(file) ?? []),
			{ kind, line: warning.location.line, column: warning.location.column },
		]);
	}
	return sites;
}

/**
 * Rewrite each reported call so it loads relative to `file` through the runtime loader:
 * `require(x)` becomes `__piRequireFrom(url)(x)` and `import(x)` becomes `__piImportFrom(url)(x)`.
 * The call sites come from esbuild's parser, so only real calls are touched.
 */
function anchorCallSites(contents: string, file: string, sites: CallSite[]): string {
	const url = JSON.stringify(pathToFileURL(file).href);
	const lines = contents.split("\n");
	const ordered = [...sites].sort((a, b) => b.line - a.line || b.column - a.column);
	for (const site of ordered) {
		const text = lines[site.line - 1] ?? "";
		const index = Buffer.from(text).subarray(0, site.column).toString().length;
		if (!text.startsWith(site.kind, index)) {
			throw new UnsupportedSourceError(`cannot locate the ${site.kind}() call at ${file}:${site.line}`);
		}
		const helper = site.kind === "require" ? `__piRequireFrom(${url})` : `__piImportFrom(${url})`;
		lines[site.line - 1] = text.slice(0, index) + helper + text.slice(index + site.kind.length);
	}
	return lines.join("\n");
}

/**
 * The esbuild plugin that keeps host specifiers and location-sensitive packages external, binds
 * location globals, and stamps every loaded file (plus its package.json and tsconfig) before
 * esbuild reads it.
 */
function bundlePlugin(
	esbuild: typeof Esbuild,
	hostSpecifiers: ReadonlySet<string>,
	stamps: Map<string, InputStamp>,
	callSites: ReadonlyMap<string, CallSite[]>,
): Esbuild.Plugin {
	const record = (file: string | undefined) => {
		if (file && !stamps.has(file)) stamps.set(file, stamp(file));
	};
	const recordInstallState = (file: string) => {
		const parts = file.split(`${path.sep}node_modules${path.sep}`);
		for (let i = 1; i < parts.length; i++) {
			const nodeModules = `${parts.slice(0, i).join(`${path.sep}node_modules${path.sep}`)}${path.sep}node_modules`;
			for (const name of INSTALL_STATE_FILES) record(path.join(nodeModules, name));
		}
	};
	return {
		name: "pi-extension-bundle",
		setup(build) {
			build.onResolve({ filter: /.*/ }, (args) => {
				if (hostSpecifiers.has(args.path)) return { path: args.path, external: true };
				if (!args.path.endsWith(".node") && !EXTERNAL_PACKAGES.test(args.path)) return undefined;
				try {
					return { path: createRequire(args.importer).resolve(args.path), external: true };
				} catch {
					return { path: args.path, external: true };
				}
			});
			build.onLoad({ filter: /.*/, namespace: "file" }, (args) => {
				record(args.path);
				record(nearest(path.dirname(args.path), "package.json"));
				recordInstallState(args.path);
				if (!SOURCE_FILE.test(args.path)) return undefined;
				const source = fs.readFileSync(args.path, "utf8");
				const isTs = /\.[cm]?tsx?$/.test(args.path);
				const tsconfigPath = isTs ? nearest(path.dirname(args.path), "tsconfig.json") : undefined;
				record(tsconfigPath);
				const tsconfig = tsconfigPath ? fs.readFileSync(tsconfigPath, "utf8") : undefined;
				const rewritten = rewriteLocationGlobals(esbuild, source, args.path, tsconfig);
				const sites = callSites.get(args.path);
				if (sites) {
					return {
						contents: anchorCallSites(rewritten ?? source, args.path, sites),
						loader: rewritten ? "js" : loaderFor(args.path),
					};
				}
				return rewritten === undefined
					? { contents: source, loader: loaderFor(args.path) }
					: { contents: rewritten, loader: "js" };
			});
		},
	};
}

async function build(
	esbuild: typeof Esbuild,
	entries: string[],
	hostSpecifiers: ReadonlySet<string>,
	buildDir: string,
): Promise<BundlePointer> {
	const run = (stamps: Map<string, InputStamp>, callSites: ReadonlyMap<string, CallSite[]>) =>
		esbuild.build({
			entryPoints: entries.map((entry, index) => ({ in: entry, out: `e${index}` })),
			outdir: buildDir,
			absWorkingDir: "/",
			bundle: true,
			splitting: true,
			format: "esm",
			platform: "node",
			target: "node22",
			// Bundling renames colliding top-level bindings; keep Function.name/Class.name intact.
			keepNames: true,
			metafile: true,
			logLevel: "silent",
			logOverride: {
				...Object.fromEntries(Object.keys(RUNTIME_LOAD_WARNINGS).map((id) => [id, "warning"])),
				"indirect-require": "warning",
			},
			legalComments: "none",
			chunkNames: "chunks/[name]-[hash]",
			// .mjs keeps the output ESM regardless of any package.json above the cache directory.
			outExtension: { ".js": ".mjs" },
			banner: { js: BANNER },
			plugins: [bundlePlugin(esbuild, hostSpecifiers, stamps, callSites)],
		});

	let stamps = new Map<string, InputStamp>();
	let result = await run(stamps, new Map());
	const callSites = collectCallSites(result.warnings);
	if (callSites.size > 0) {
		// Second pass with the reported calls anchored to their source files.
		stamps = new Map();
		result = await run(stamps, callSites);
		const remaining = collectCallSites(result.warnings);
		if (remaining.size > 0) {
			throw new UnsupportedSourceError(`could not anchor runtime loads in ${[...remaining.keys()].join(", ")}`);
		}
	}
	const indirect = result.warnings.filter((w) => w.id === "indirect-require" && w.location);
	if (indirect.length > 0) {
		throw new UnsupportedSourceError(
			`indirect use of require cannot keep resolving from the source: ${indirect.map((w) => `${w.location?.file}:${w.location?.line}`).join(", ")}`,
		);
	}
	const bundledEntries: Record<string, string> = {};
	for (const [output, meta] of Object.entries(result.metafile.outputs)) {
		if (meta.entryPoint) bundledEntries[path.resolve("/", meta.entryPoint)] = path.resolve("/", output);
	}
	return {
		formatVersion: BUNDLE_FORMAT_VERSION,
		buildDir,
		entries: Object.fromEntries(entries.map((entry) => [entry, bundledEntries[entry]])),
		inputs: [...stamps.values()],
	};
}

/** Extension source the bundle cannot preserve; the caller loads the extension set with jiti. */
class UnsupportedSourceError extends Error {}

function describeBuildFailure(error: unknown): string {
	if (error instanceof UnsupportedSourceError) return error.message;
	const errors = (error as { errors?: Esbuild.Message[] }).errors;
	if (!errors?.length) return error instanceof Error ? error.message : String(error);
	return errors
		.slice(0, 3)
		.map((e) => `${e.location ? `${e.location.file}:${e.location.line}: ` : ""}${e.text}`)
		.join("; ");
}

/** Use the current build if it is valid, marked by this process, and still current after marking. */
function useCurrentBuild(pointerFile: string): ExtensionBundleResult | undefined {
	const current = readPointer(pointerFile);
	if (!current || !inputsUnchanged(current.inputs) || !markBuildInUse(current.buildDir)) return undefined;
	if (readPointer(pointerFile)?.buildDir !== current.buildDir) return undefined;
	return {
		kind: "ready",
		entries: new Map(Object.entries(current.entries)),
		buildDir: current.buildDir,
		rebuilt: false,
	};
}

async function prepare(options: PrepareOptions): Promise<ExtensionBundleResult> {
	const { entries, cacheRoot, piVersion } = options;
	let esbuild: typeof Esbuild;
	try {
		esbuild = loadEsbuild();
	} catch (error) {
		return { kind: "unavailable", reason: `esbuild unavailable: ${(error as Error).message}` };
	}
	const key = createHash("sha1")
		.update(JSON.stringify([BUNDLE_FORMAT_VERSION, piVersion, esbuild.version, entries]))
		.digest("hex")
		.slice(0, 16);
	const pointerFile = path.join(cacheRoot, `${key}.json`);
	const cached = options.forceRebuild ? undefined : useCurrentBuild(pointerFile);
	if (cached) return cached;

	// Build under a staging name, marked by this process, and move it into the build namespace
	// only to publish it. Staging directories are deleted only once their writer has died.
	fs.mkdirSync(cacheRoot, { recursive: true });
	const staging = fs.mkdtempSync(path.join(cacheRoot, `.staging-${key}-`));
	if (!markBuildInUse(staging)) throw new Error(`cannot write to ${staging}`);
	let built: BundlePointer;
	try {
		built = await build(esbuild, entries, new Set(options.hostSpecifiers), staging);
	} catch (error) {
		fs.rmSync(staging, { recursive: true, force: true });
		return { kind: "unavailable", reason: `bundle build failed: ${describeBuildFailure(error)}` };
	}
	const missing = entries.filter((entry) => !built.entries[entry]);
	if (missing.length > 0) {
		fs.rmSync(staging, { recursive: true, force: true });
		return { kind: "unavailable", reason: `bundle has no output for ${missing.join(", ")}` };
	}
	const buildDir = path.join(
		cacheRoot,
		`${key}-${path.basename(staging).slice(`.staging-${key}-`.length)}-${process.pid}`,
	);
	const pointer: BundlePointer = {
		...built,
		buildDir,
		entries: Object.fromEntries(
			Object.entries(built.entries).map(([entry, file]) => [
				entry,
				path.join(buildDir, path.relative(staging, file)),
			]),
		),
	};
	const previous = readPointer(pointerFile)?.buildDir;
	fs.renameSync(staging, buildDir);
	const tmpPointer = `${pointerFile}.${process.pid}.tmp`;
	fs.writeFileSync(tmpPointer, JSON.stringify(pointer));
	fs.renameSync(tmpPointer, pointerFile);
	if (previous && previous !== buildDir) {
		fs.writeFileSync(path.join(cacheRoot, `${RETIRED_PREFIX}${path.basename(previous)}`), "");
	}
	sweepBuilds(cacheRoot, key);
	return { kind: "ready", entries: new Map(Object.entries(pointer.entries)), buildDir, rebuilt: true };
}

/**
 * Return the bundled entry file for every path in `entries`, rebuilding the cache when any
 * recorded input changed. Build and cache I/O failures are returned as `unavailable`, not thrown.
 */
export async function prepareExtensionBundle(options: PrepareOptions): Promise<ExtensionBundleResult> {
	try {
		return await prepare(options);
	} catch (error) {
		return { kind: "unavailable", reason: `extension bundle cache error: ${(error as Error).message}` };
	}
}
