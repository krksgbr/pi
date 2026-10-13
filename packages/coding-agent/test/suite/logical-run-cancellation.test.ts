import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("logical run cancellation", () => {
	let harnesses: readonly Harness[] = [];
	afterEach(() => {
		for (const harness of harnesses) harness.cleanup();
		harnesses = [];
	});

	it.each(["user", "parent_shutdown", "dispose", "escape"] as const)(
		"observes %s cancellation while an awaited settlement handler is suspended",
		async (source) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let captured: AbortSignal | undefined;
			let settlementSignal: AbortSignal | undefined;
			let executionSignal: AbortSignal | undefined;
			let cancelled = false;
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("agent_start", (_event, ctx) => {
							captured = ctx.runSignal;
							captured?.addEventListener(
								"abort",
								() => {
									cancelled = true;
								},
								{ once: true },
							);
						});
						pi.on("agent_settled", async (_event, ctx) => {
							settlementSignal = ctx.runSignal;
							executionSignal = ctx.signal;
							entered.resolve();
							await release.promise;
						});
					},
				],
			});
			harnesses = [...harnesses, harness];
			harness.setResponses([fauxAssistantMessage("done")]);
			const prompt = harness.session.prompt("test");
			await entered.promise;
			let abort: Promise<void> | undefined;
			try {
				expect(captured).toBeDefined();
				expect(settlementSignal).toBe(captured);
				expect(executionSignal).toBeUndefined();
				expect(cancelled).toBe(false);
				if (source === "dispose") harness.session.dispose();
				else if (source === "escape") {
					const defaultEditor: { onEscape?: () => void; onAction: () => void } = { onAction: () => {} };
					const ui = {
						session: harness.session,
						defaultEditor,
						ui: {},
						restoreQueuedMessagesToEditor: () => {
							abort = harness.session.abort();
						},
					};
					const setupKeyHandlers = Reflect.get(InteractiveMode.prototype, "setupKeyHandlers") as (
						this: typeof ui,
					) => void;
					setupKeyHandlers.call(ui);
					expect(harness.session.isStreaming).toBe(false);
					defaultEditor.onEscape?.();
				} else abort = harness.session.abort(source);
				// No polling or release of the awaited handler is needed to observe abort.
				expect(cancelled).toBe(true);
				expect(captured?.aborted).toBe(true);
			} finally {
				release.resolve();
				await prompt;
				await abort;
			}
			if (source !== "dispose") {
				expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
			}
		},
	);

	it("retires a settled signal and gives the next run an independent signal", async () => {
		let signals: readonly (AbortSignal | undefined)[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_start", (_event, ctx) => {
						signals = [...signals, ctx.runSignal];
					});
				},
			],
		});
		harnesses = [...harnesses, harness];
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		await harness.session.prompt("first");
		const context = harness.session.extensionRunner.createContext();
		expect(context.runSignal).toBeUndefined();
		await harness.session.abort();
		expect(signals[0]?.aborted).toBe(false);
		await harness.session.prompt("second");
		expect(signals).toHaveLength(2);
		expect(signals[1]).toBeDefined();
		expect(signals[1]).not.toBe(signals[0]);
		expect(signals[1]?.aborted).toBe(false);
		expect(context.runSignal).toBeUndefined();
	});

	it("keeps one signal across automatic retries in the same logical run", async () => {
		let signals: readonly (AbortSignal | undefined)[] = [];
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("agent_start", (_event, ctx) => {
						signals = [...signals, ctx.runSignal];
					});
				},
			],
		});
		harnesses = [...harnesses, harness];
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("recovered"),
		]);
		await harness.session.prompt("test");
		expect(signals).toHaveLength(2);
		expect(signals[0]).toBeDefined();
		expect(signals[1]).toBe(signals[0]);
		expect(signals[1]?.aborted).toBe(false);
		expect(harness.session.extensionRunner.createContext().runSignal).toBeUndefined();
	});
});
