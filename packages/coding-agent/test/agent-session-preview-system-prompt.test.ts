import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";

import { createHarness } from "./suite/harness.ts";

describe("AgentSession.previewSystemPrompt", () => {
	test("resolves the before_agent_start chain without applying it", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (event) => ({
						systemPrompt: `${event.systemPrompt}\n\npreview-only`,
						message: { customType: "preview-note", content: "note", display: true },
					}));
				},
			],
		});
		try {
			const appliedBefore = harness.session.systemPrompt;
			const preview = await harness.session.previewSystemPrompt();

			expect(preview).toBe(`${appliedBefore}\n\npreview-only`);
			expect(harness.session.systemPrompt).toBe(appliedBefore);
			expect(harness.session.messages).toHaveLength(0);
		} finally {
			harness.cleanup();
		}
	});

	test("returns the base prompt when no handler modifies it", async () => {
		const harness = await createHarness();
		try {
			expect(await harness.session.previewSystemPrompt()).toBe(harness.session.systemPrompt);
		} finally {
			harness.cleanup();
		}
	});
	test("uses option edits for preview without applying returned messages or options", async () => {
		let invocations = 0;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (event) => {
						invocations++;
						event.systemPromptOptions.appendSystemPrompt = "option-only addition";
						return { message: { customType: "start-note", content: "only on real turn", display: false } };
					});
				},
			],
		});
		try {
			const before = harness.session.systemPrompt;
			const preview = await harness.session.previewSystemPrompt();
			expect(preview).toContain("option-only addition");
			expect(harness.session.systemPrompt).toBe(before);
			expect(harness.session.messages).toHaveLength(0);
			expect(harness.sessionManager.getBranch()).toHaveLength(0);
			let duringTurn: string | undefined;
			harness.setResponses([
				() => {
					duringTurn = harness.session.systemPrompt;
					return fauxAssistantMessage("done");
				},
			]);
			await harness.session.prompt("start");
			expect(invocations).toBe(2);
			expect(duringTurn).toContain("option-only addition");
			expect(harness.session.messages).toEqual(
				expect.arrayContaining([expect.objectContaining({ role: "custom", customType: "start-note" })]),
			);
		} finally {
			harness.cleanup();
		}
	});

	test("does not undo explicit live mutations performed by preview handlers", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => {
						pi.setActiveTools([]);
					});
				},
			],
		});
		try {
			expect(harness.session.getActiveToolNames().length).toBeGreaterThan(0);
			const preview = await harness.session.previewSystemPrompt();
			expect(harness.session.getActiveToolNames()).toEqual([]);
			expect(preview).toBe(harness.session.systemPrompt);
			expect(harness.session.messages).toHaveLength(0);
		} finally {
			harness.cleanup();
		}
	});
	test("exposes preview through the command context without a model turn", async () => {
		let commandPreview: string | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\ncommand preview` }));
					pi.registerCommand("inspect-prompt", {
						description: "Preview the next system prompt",
						handler: async (_args, ctx) => {
							commandPreview = await ctx.previewSystemPrompt();
						},
					});
				},
			],
		});
		try {
			const before = harness.session.systemPrompt;
			await harness.session.prompt("/inspect-prompt");
			expect(commandPreview).toBe(`${before}\n\ncommand preview`);
			expect(harness.session.messages).toHaveLength(0);
			expect(harness.session.systemPrompt).toBe(before);
		} finally {
			harness.cleanup();
		}
	});
});
