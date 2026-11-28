/**
 * Native ESM import of bundled extensions on the bundled Node runtime.
 *
 * Extensions import Pi's host packages (`@earendil-works/pi-coding-agent`, `typebox`, …) by bare
 * specifier and must receive the running Pi's module instances, not copies from their own
 * `node_modules`. `extension-bundle.ts` leaves exactly those specifiers (the keys of
 * `VIRTUAL_MODULES`) unresolved. This module installs one process-wide `module.registerHooks`
 * pair that resolves each of them to a `pi-virtual:<specifier>` URL and loads it as a generated
 * ESM wrapper re-exporting the already-loaded host module from a global registry. Every other
 * specifier resolves normally.
 *
 * Bundled modules run from the cache directory, so loads they perform at runtime (computed
 * `require(x)`/`import(x)` and `import.meta.resolve`) are rewritten by `extension-bundle.ts` to
 * call the {@link RuntimeLoader} installed here with their original source file. It loads through
 * jiti anchored at that file, as extensions loaded before bundling, so TypeScript targets and
 * `.js`→`.ts` mapping keep working. As a backstop, a bare specifier resolved from a registered
 * bundle directory to a location outside it raises an error naming it, rather than silently
 * loading whatever the cache directory's ancestors provide.
 */
// A namespace import, because Bun's `node:module` lacks `registerHooks` and `bun --compile` links
// this file even though Bun runtimes load extensions with jiti and never call it.
import * as nodeModule from "node:module";
import { pathToFileURL } from "node:url";
import { RUNTIME_LOADER_KEY, type RuntimeLoader } from "./extension-bundle.ts";

const VIRTUAL_PREFIX = "pi-virtual:";
// A string key: host modules export a binding named `Symbol`, which would shadow the global
// inside the generated wrapper.
const REGISTRY_KEY = "__piExtensionVirtualModules";
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** A jiti instance resolving from `parent`, configured as the extension loader configures jiti. */
export type JitiForParent = (parent: string) => {
	(id: string): unknown;
	import(id: string): Promise<unknown>;
	resolve(id: string, options?: { paths?: string[] }): string;
	esmResolve(id: string, options: { parentURL: string; try: true }): string | undefined;
};

let installed = false;
/** URL prefixes (`file:///…/build/`) of bundle directories imported by this process. */
const bundleUrlPrefixes = new Set<string>();

/** Declare `dir` as a bundle directory so resolutions from its modules are checked. */
export function registerBundleDir(dir: string): void {
	bundleUrlPrefixes.add(pathToFileURL(`${dir}/`).href);
}

function bundleOf(url: string | undefined): string | undefined {
	if (!url) return undefined;
	for (const prefix of bundleUrlPrefixes) if (url.startsWith(prefix)) return prefix;
	return undefined;
}

function isBare(specifier: string): boolean {
	return !/^(?:\.{0,2}\/|[a-zA-Z][a-zA-Z\d+.-]*:)/.test(specifier) && !nodeModule.isBuiltin(specifier);
}

/** Specifiers jiti cannot or need not load: builtins and non-file URLs such as `data:`. */
function loadsNatively(id: unknown): boolean {
	return (
		typeof id !== "string" ||
		nodeModule.isBuiltin(id) ||
		(/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(id) && !id.startsWith("file:"))
	);
}

function virtualModuleSource(specifier: string, mod: Record<string, unknown>): string {
	const names = Object.keys(mod).filter((name) => name !== "default" && IDENTIFIER.test(name));
	const ref = `globalThis[${JSON.stringify(REGISTRY_KEY)}][${JSON.stringify(specifier)}]`;
	return [
		`const __piVirtual = ${ref};`,
		"export default (__piVirtual.default ?? __piVirtual);",
		names.length > 0 ? `export const { ${names.join(", ")} } = __piVirtual;` : "",
	].join("\n");
}

function createRuntimeLoader(virtualModules: Record<string, unknown>, jitiFor: JitiForParent): RuntimeLoader {
	return {
		import: (parent, id, options) => {
			if (!loadsNatively(id)) return jitiFor(parent).import(id as string);
			// JSON is the only import attribute Node supports; literal calls keep Pi's own build analysable.
			return (options as ImportCallOptions | undefined)?.with?.type === "json"
				? import(id as string, { with: { type: "json" } })
				: import(id as string);
		},
		require: (parent, id) =>
			loadsNatively(id) ? nodeModule.createRequire(parent)(id as string) : jitiFor(parent)(id as string),
		requireResolve: (parent, id, options) =>
			loadsNatively(id)
				? nodeModule.createRequire(parent).resolve(id, options as { paths?: string[] })
				: jitiFor(parent).resolve(id, options as { paths?: string[] }),
		resolve: (parent, id) => {
			if (Object.hasOwn(virtualModules, id)) return `${VIRTUAL_PREFIX}${id}`;
			const resolved = jitiFor(parent).esmResolve(id, { parentURL: parent, try: true });
			if (resolved === undefined) throw new Error(`Cannot resolve "${id}" from ${parent}`);
			return resolved;
		},
	};
}

/**
 * Install the hooks and the runtime loader once per process. Returns an importer for bundled
 * extension entry files.
 */
export function installNativeExtensionLoader(
	virtualModules: Record<string, unknown>,
	jitiFor: JitiForParent,
): (file: string) => Promise<unknown> {
	if (!installed) {
		(globalThis as Record<string, unknown>)[REGISTRY_KEY] = virtualModules;
		(globalThis as Record<string, unknown>)[RUNTIME_LOADER_KEY] = createRuntimeLoader(virtualModules, jitiFor);
		nodeModule.registerHooks({
			resolve(specifier, context, nextResolve) {
				if (Object.hasOwn(virtualModules, specifier)) {
					return { url: `${VIRTUAL_PREFIX}${specifier}`, shortCircuit: true };
				}
				const resolved = nextResolve(specifier, context);
				const bundle = bundleOf(context.parentURL);
				if (bundle && isBare(specifier) && !resolved.url.startsWith(bundle)) {
					throw new Error(
						`Bundled extension code resolved "${specifier}" at runtime from the extension bundle directory, not from the importing module's source location. Set PI_EXTENSION_LOADER=jiti to load extensions without bundling.`,
					);
				}
				return resolved;
			},
			load(url, context, nextLoad) {
				if (!url.startsWith(VIRTUAL_PREFIX)) return nextLoad(url, context);
				const specifier = url.slice(VIRTUAL_PREFIX.length);
				return {
					format: "module",
					source: virtualModuleSource(specifier, virtualModules[specifier] as Record<string, unknown>),
					shortCircuit: true,
				};
			},
		});
		installed = true;
	}
	return async (file) => {
		const mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
		const value = mod.default ?? mod;
		// A bundled CommonJS entry that sets `exports.default = factory` arrives as
		// `{ default: factory }`; unwrap it as jiti's interopDefault does.
		const nested = (value as { default?: unknown } | null)?.default;
		return typeof value !== "function" && typeof nested === "function" ? nested : value;
	};
}
