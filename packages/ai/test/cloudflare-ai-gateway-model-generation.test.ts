import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelsDevV2Model } from "../catalog/sources/models-dev.ts";
import type { Api, Model } from "../src/types.ts";
import { writeUpstreamMock } from "./catalog-generation-utils.ts";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const temporaryRoots: string[] = [];

afterEach(() => {
	for (const root of temporaryRoots.splice(0)) rmSync(root, { force: true, recursive: true });
});

describe("Cloudflare AI Gateway model generation", () => {
	// Regression for the Cloudflare AI Gateway Workers AI mirror: an explicit `workers-ai/`
	// route keeps the gateway's own metadata, and only routes the gateway catalog omits are derived.
	it("derives only missing Cloudflare Gateway Workers AI routes", () => {
		const fixtureRoot = mkdtempSync(join(tmpdir(), "pi-cloudflare-gateway-generation-"));
		temporaryRoots.push(fixtureRoot);
		const preloadPath = join(fixtureRoot, "mock-catalog.mjs");
		const outputPath = join(fixtureRoot, "catalog");
		const model = (id: string, name: string, toolCall: boolean): ModelsDevV2Model => ({
			id,
			type: "chat",
			name,
			modalities: { input: ["text"], output: ["text"] },
			capabilities: { tools: { supported: toolCall }, reasoning: { supported: false } },
			api: {},
		});
		writeUpstreamMock(preloadPath, {
			"cloudflare-workers-ai": {
				models: {
					omitted: model("omitted", "Workers omitted", true),
					explicit: model("explicit", "Workers explicit", true),
					blocked: model("blocked", "Workers blocked", true),
				},
			},
			"cloudflare-ai-gateway": {
				models: {
					"workers-ai/explicit": model("workers-ai/explicit", "Gateway explicit", true),
					"workers-ai/blocked": model("workers-ai/blocked", "Gateway blocked", false),
				},
			},
		});

		const result = spawnSync(
			process.execPath,
			[
				"--import",
				pathToFileURL(preloadPath).href,
				"catalog/generate.ts",
				"--json-only",
				"--json-output",
				outputPath,
			],
			{ cwd: packageRoot, encoding: "utf8", timeout: 10_000 },
		);

		expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
		const generated = JSON.parse(
			readFileSync(join(outputPath, "providers/cloudflare-ai-gateway.json"), "utf8"),
		) as Record<string, Model<Api>>;
		expect(Object.keys(generated).sort()).toEqual(["workers-ai/explicit", "workers-ai/omitted"]);
		expect(generated["workers-ai/explicit"].name).toBe("Gateway explicit");
		expect(generated["workers-ai/omitted"].name).toBe("Workers omitted");
	});
});
