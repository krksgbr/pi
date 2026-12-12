import type { ExtensionFactory } from "./extensions/types.ts";
import type { SourceInfo } from "./source-info.ts";

export interface CompiledExtensionDescriptor {
	readonly sourceInfo: SourceInfo;
	readonly factory: ExtensionFactory;
}

let catalog: readonly CompiledExtensionDescriptor[] | undefined;

/** The native entry installs its compiled factories once before starting Pi. Each resource loader
 * creates fresh extension registrations from this catalog rather than loading extension source files. */
export function installCompiledExtensions(descriptors: readonly CompiledExtensionDescriptor[]): void {
	if (catalog !== undefined) throw new Error("Compiled extension catalog is already installed");
	catalog = descriptors.map(({ sourceInfo, factory }) => ({ sourceInfo: { ...sourceInfo }, factory }));
}

export function getCompiledExtensions(): readonly CompiledExtensionDescriptor[] | undefined {
	return catalog;
}
