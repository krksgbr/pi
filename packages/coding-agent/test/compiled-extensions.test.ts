import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { installCompiledExtensions } from "../src/core/compiled-extensions.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { SourceInfo } from "../src/core/source-info.ts";

it("selects compiled factories before registration, preserves identity, and never loads disk extensions", async () => {
	const root = mkdtempSync(join(tmpdir(), "compiled-extensions-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(cwd);
	writeFileSync(join(agentDir, "extensions", "disk.ts"), 'throw new Error("disk code ran")');
	writeFileSync(join(cwd, "AGENTS.md"), "child context");
	const selected: SourceInfo = {
		path: join(root, "pkg", "selected.ts"),
		source: "my-package",
		scope: "user",
		origin: "package",
		baseDir: join(root, "pkg"),
	};
	const excluded: SourceInfo = { ...selected, path: join(root, "pkg", "excluded.ts") };
	let selectedRuns = 0;
	let excludedRuns = 0;
	installCompiledExtensions([
		{
			sourceInfo: selected,
			factory: (pi) => {
				selectedRuns++;
				pi.registerCommand("compiled", { handler: async () => {} });
			},
		},
		{
			sourceInfo: excluded,
			factory: () => {
				excludedRuns++;
				throw new Error("excluded factory ran");
			},
		},
	]);
	try {
		const makeLoader = () =>
			new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager: SettingsManager.inMemory(),
				extensionSelector: (source) => source.path === selected.path,
			});
		const first = makeLoader();
		await first.reload();
		const result = first.getExtensions();
		expect(result.errors).toEqual([]);
		expect(result.extensions.map((extension) => extension.sourceInfo)).toEqual([selected]);
		expect(result.extensions[0].commands.get("compiled")?.sourceInfo).toEqual(selected);
		expect(first.getAgentsFiles().agentsFiles.some((file) => file.content === "child context")).toBe(true);
		const second = makeLoader();
		await second.reload();
		expect(second.getExtensions().extensions[0]).not.toBe(result.extensions[0]);
		expect(selectedRuns).toBe(2);
		expect(excludedRuns).toBe(0);
		const builtins = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			additionalExtensionPaths: ["builtin:test"],
			extensionFactories: [{ name: "test", builtin: true, factory: () => {} }],
		});
		await builtins.reload();
		expect(builtins.getExtensions().errors).toEqual([]);
		expect(builtins.getExtensions().extensions.map((extension) => extension.sourceInfo.source)).toEqual(["builtin"]);
		const disabled = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
		});
		await disabled.reload();
		expect(disabled.getExtensions().extensions).toEqual([]);
		const explicit = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			additionalExtensionPaths: [join(agentDir, "extensions", "disk.ts")],
		});
		await explicit.reload();
		expect(explicit.getExtensions().errors[0]?.error).toContain("not supported by the compiled runtime");
		expect(() => installCompiledExtensions([])).toThrow("already installed");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
