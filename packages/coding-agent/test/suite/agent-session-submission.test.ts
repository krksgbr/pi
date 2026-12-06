import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/index.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

interface Deferred {
	promise: Promise<void>;
	resolve: () => void;
}

function createDeferred(): Deferred {
	let resolve: () => void = () => {};
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

interface GatedHarness {
	harness: Harness;
	releaseToolExecution: () => void;
	waitForToolStart: Promise<void>;
}

/** Harness with a `wait` tool that blocks until the caller releases it. */
async function createGatedHarness(
	options: Pick<HarnessOptions, "settings" | "extensionFactories"> = {},
): Promise<GatedHarness> {
	const release = createDeferred();
	const waitTool: AgentTool = {
		name: "wait",
		label: "Wait",
		description: "Block until released",
		parameters: Type.Object({}),
		execute: async () => {
			await release.promise;
			return {
				content: [{ type: "text", text: "released" }],
				details: {},
			};
		},
	};
	const harness = await createHarness({
		tools: [waitTool],
		settings: options.settings,
		extensionFactories: options.extensionFactories,
	});
	const waitForToolStart = new Promise<void>((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start" && event.toolName === "wait") {
				unsubscribe();
				resolve();
			}
		});
	});
	return { harness, releaseToolExecution: release.resolve, waitForToolStart };
}

describe("AgentSession submission acceptance", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("accepts an idle triggering submission before the blocked tool execution completes", async () => {
		const { harness, releaseToolExecution, waitForToolStart } = await createGatedHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("after release"),
		]);

		const content = [{ type: "text" as const, text: "submitted payload" }];
		const details = { origin: "submission-test", level: 3 };
		let accepted = false;
		const receipt = harness.session
			.submitCustomMessage({ customType: "idle-trigger", content, display: true, details }, { triggerTurn: true })
			.then(() => {
				accepted = true;
			});

		await waitForToolStart;
		try {
			expect(accepted).toBe(true);
			expect(harness.session.isStreaming).toBe(true);

			const submitted = harness.session.messages.find(
				(message) => message.role === "custom" && message.customType === "idle-trigger",
			);
			expect(submitted).toMatchObject({ content, display: true, details });

			const entries = harness.sessionManager.getEntries().filter((entry) => entry.type === "custom_message");
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({ customType: "idle-trigger", content, display: true, details });
		} finally {
			releaseToolExecution();
			await receipt;
			await harness.session.waitForIdle();
		}

		expect(getAssistantTexts(harness)).toContain("after release");
	});

	it.each(["steer", "followUp"] as const)(
		"accepts a %s submission while a tool execution is blocked and delivers it exactly once",
		async (deliverAs) => {
			const { harness, releaseToolExecution, waitForToolStart } = await createGatedHarness();
			harnesses.push(harness);
			let sawQueuedPayload = false;
			const seesQueuedPayload = (messages: readonly unknown[]): boolean =>
				messages.some((message) => getMessageText(message) === "queued payload");
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
				(context) => {
					sawQueuedPayload ||= seesQueuedPayload(context.messages);
					return fauxAssistantMessage("original turn complete");
				},
				(context) => {
					sawQueuedPayload ||= seesQueuedPayload(context.messages);
					return fauxAssistantMessage("handled queued message");
				},
			]);

			const promptPromise = harness.session.prompt("start");
			await waitForToolStart;

			let accepted = false;
			const receipt = harness.session
				.submitCustomMessage(
					{ customType: `queued-${deliverAs}`, content: "queued payload", display: true, details: { deliverAs } },
					{ deliverAs },
				)
				.then(() => {
					accepted = true;
				});

			try {
				await receipt;
				expect(accepted).toBe(true);
				expect(harness.session.isStreaming).toBe(true);
			} finally {
				releaseToolExecution();
				await promptPromise;
				await harness.session.waitForIdle();
			}

			const delivered = harness.session.messages.filter(
				(message) => message.role === "custom" && message.customType === `queued-${deliverAs}`,
			);
			expect(delivered).toHaveLength(1);
			expect(sawQueuedPayload).toBe(true);
			expect(getAssistantTexts(harness)).toContain("original turn complete");
		},
	);

	it("stores a nextTurn submission without a provider call and surfaces it on the next prompt", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		let sawCustomMessage = false;
		harness.setResponses([
			(context) => {
				sawCustomMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "carry this"),
				);
				return fauxAssistantMessage("prompt response");
			},
		]);

		await harness.session.submitCustomMessage(
			{ customType: "next-turn", content: "carry this", display: true, details: {} },
			{ deliverAs: "nextTurn" },
		);

		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.session.messages).toHaveLength(0);

		await harness.session.prompt("normal prompt");

		expect(sawCustomMessage).toBe(true);
		expect(harness.session.messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"custom",
			"assistant",
		]);
	});

	it("appends an idle non-triggering submission without consuming a provider response", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("unused")]);

		await harness.session.submitCustomMessage({
			customType: "idle-append",
			content: "appended payload",
			display: false,
			details: { note: "nontriggering" },
		});

		expect(harness.session.messages.map((message) => message.role)).toEqual(["custom"]);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(getAssistantTexts(harness)).toEqual([]);
	});

	it("accepts two concurrent idle triggering submissions and delivers each exactly once", async () => {
		const { harness, releaseToolExecution, waitForToolStart } = await createGatedHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("combined response"),
		]);

		const errors: string[] = [];
		harness.session.extensionRunner.onError((error) => {
			errors.push(`${error.event}:${error.error}`);
		});

		const first = harness.session.submitCustomMessage(
			{ customType: "concurrent-a", content: "first", display: true, details: {} },
			{ triggerTurn: true },
		);
		const second = harness.session.submitCustomMessage(
			{ customType: "concurrent-b", content: "second", display: true, details: {} },
			{ triggerTurn: true },
		);

		await Promise.all([first, second]);
		await waitForToolStart;

		try {
			expect(harness.session.isStreaming).toBe(true);
		} finally {
			releaseToolExecution();
			await harness.session.waitForIdle();
		}

		const customTypes = harness.session.messages
			.filter((message) => message.role === "custom")
			.map((message) => message.customType);
		expect(customTypes).toEqual(["concurrent-a", "concurrent-b"]);
		expect(errors).toEqual([]);
		expect(getAssistantTexts(harness)).toContain("combined response");
	});

	it("rejects an idle triggering submission before admission when auth or model is missing", async () => {
		const noAuth = await createHarness({ withConfiguredAuth: false });
		harnesses.push(noAuth);
		const entriesBefore = noAuth.sessionManager.getEntries().length;
		await expect(
			noAuth.session.submitCustomMessage(
				{ customType: "no-auth", content: "payload", display: true, details: {} },
				{ triggerTurn: true },
			),
		).rejects.toThrow(`No API key found for ${noAuth.getModel().provider}.`);
		expect(noAuth.session.messages).toHaveLength(0);
		expect(noAuth.sessionManager.getEntries()).toHaveLength(entriesBefore);

		const noModel = await createHarness();
		harnesses.push(noModel);
		const modelSpy = vi.spyOn(noModel.session, "model", "get").mockReturnValue(undefined);
		try {
			await expect(
				noModel.session.submitCustomMessage(
					{ customType: "no-model", content: "payload", display: true, details: {} },
					{ triggerTurn: true },
				),
			).rejects.toThrow("No model selected.");
		} finally {
			modelSpy.mockRestore();
		}
		expect(noModel.session.messages).toHaveLength(0);
	});

	it("rejects submissions after session disposal for the session method and the captured extension API", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);

		harness.session.dispose();

		await expect(
			harness.session.submitCustomMessage(
				{ customType: "after-dispose", content: "payload", display: true, details: {} },
				{ triggerTurn: true },
			),
		).rejects.toThrow();

		if (!extensionApi) {
			throw new Error("extension factory did not expose an ExtensionAPI");
		}
		let outcome: "resolved" | "rejected" = "resolved";
		try {
			await extensionApi.submitMessage(
				{ customType: "after-dispose-api", content: "payload", display: true, details: {} },
				{ triggerTurn: true },
			);
		} catch (error) {
			expect(error).toBeInstanceOf(Error);
			outcome = "rejected";
		}
		expect(outcome).toBe("rejected");
	});

	it.each([false, true])(
		"admits during manual compaction (input-owned: %s) and delivers after it",
		async (inputOwned) => {
			const compactionStarted = createDeferred();
			const compactionRelease = createDeferred();
			const harness = await createHarness({
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						if (inputOwned) pi.on("input", () => ({ action: "compact" }));
						pi.on("session_before_compact", async (event) => {
							compactionStarted.resolve();
							await compactionRelease.promise;
							return {
								compaction: {
									summary: "manual compacted",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
									details: {},
								},
							};
						});
					},
				],
			});
			harnesses.push(harness);
			harness.sessionManager.appendMessage({ role: "user", content: "first", timestamp: 1 });
			harness.sessionManager.appendMessage(fauxAssistantMessage("one", { timestamp: 2 }));
			harness.sessionManager.appendMessage({ role: "user", content: "second", timestamp: 3 });
			harness.sessionManager.appendMessage(fauxAssistantMessage("two", { timestamp: 4 }));
			harness.session.refreshContext();

			const payload = "queued during compaction";
			const replyToSubmission: FauxResponseFactory = (context) => {
				expect(context.messages.map(getMessageText)).toContain(payload);
				return fauxAssistantMessage("reply to submission");
			};
			const replyToUser: FauxResponseFactory = (context) => {
				expect(context.messages.map(getMessageText)).not.toContain(payload);
				return fauxAssistantMessage("reply to user");
			};
			harness.setResponses(inputOwned ? [replyToUser, replyToSubmission] : [replyToSubmission]);

			const execution = inputOwned ? harness.session.prompt("compact before sending") : harness.session.compact();
			await compactionStarted.promise;

			try {
				await harness.session.submitCustomMessage(
					{ customType: "queued-compaction", content: payload, display: true },
					{ triggerTurn: true, deliverAs: "followUp" },
				);
				expect(harness.session.isStreaming).toBe(false);
				expect(harness.session.messages.some((message) => getMessageText(message) === payload)).toBe(false);
				expect(harness.getPendingResponseCount()).toBe(inputOwned ? 2 : 1);
			} finally {
				compactionRelease.resolve();
				await execution;
				await harness.session.waitForIdle();
			}
			const entries = harness.sessionManager.getBranch();
			const compactionIndex = entries.findIndex((entry) => entry.type === "compaction");
			const submissions = entries.filter(
				(entry) => entry.type === "custom_message" && entry.customType === "queued-compaction",
			);
			expect(compactionIndex).toBeGreaterThan(-1);
			expect(submissions).toHaveLength(1);
			expect(entries.indexOf(submissions[0]!)).toBeGreaterThan(compactionIndex);
			expect(getAssistantTexts(harness).slice(inputOwned ? -2 : -1)).toEqual(
				inputOwned ? ["reply to user", "reply to submission"] : ["reply to submission"],
			);
		},
	);

	it("keeps an accepted receipt resolved when the triggered turn ends in a provider error", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } } });
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" })]);

		let accepted = false;
		const receipt = harness.session
			.submitCustomMessage(
				{ customType: "terminal-error", content: "payload", display: true, details: {} },
				{ triggerTurn: true },
			)
			.then(() => {
				accepted = true;
			});

		await receipt;
		await harness.session.waitForIdle();

		const last = harness.session.messages[harness.session.messages.length - 1];
		expect(last?.role).toBe("assistant");
		if (last?.role === "assistant") {
			expect(last.stopReason).toBe("error");
			expect(last.stopReason).not.toBe("stop");
		}
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
		expect(accepted).toBe(true);
	});

	it("waits for all settlement-deferred submissions and reports their failures separately from the prompt", async () => {
		let shouldSubmit = true;
		const { harness, releaseToolExecution, waitForToolStart } = await createGatedHarness({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", async () => {
						if (!shouldSubmit) return;
						shouldSubmit = false;
						for (const content of ["first follow-up", "second follow-up"]) {
							await pi.submitMessage(
								{ customType: "settled-submission", content, display: false },
								{ triggerTurn: true },
							);
						}
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("original reply"),
			fauxAssistantMessage("first follow-up reply"),
		]);
		const secondStarted = createDeferred();
		const rejectSecond = createDeferred();
		const prompt = harness.session.agent.prompt.bind(harness.session.agent);
		vi.spyOn(harness.session.agent, "prompt")
			.mockImplementationOnce(prompt)
			.mockImplementationOnce(prompt)
			.mockImplementationOnce(async () => {
				secondStarted.resolve();
				await rejectSecond.promise;
				throw new Error("failed second follow-up");
			});
		const failures: string[] = [];
		harness.session.extensionRunner.onError((error) => failures.push(`${error.event}: ${error.error}`));

		const execution = harness.session.prompt("start");
		await waitForToolStart;
		const failuresAtIdle = harness.session.waitForIdle().then(() => [...failures]);
		try {
			releaseToolExecution();
			await Promise.race([secondStarted.promise, execution]);
		} finally {
			rejectSecond.resolve();
			await execution;
		}

		expect(await failuresAtIdle).toEqual(["submit_message_execution: failed second follow-up"]);
		expect(getAssistantTexts(harness).filter(Boolean)).toEqual(["original reply", "first follow-up reply"]);
	});

	it("rechecks an acknowledged settlement handoff after compaction started by a settlement handler", async () => {
		const entered = createDeferred();
		const release = createDeferred();
		const compactBeforeWake = vi.fn(() => false);
		let schedule = false;
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", async (_event, ctx) => {
						if (!schedule) return;
						schedule = false;
						await pi.submitMessage(
							{ customType: "handoff", content: "continue after compact", display: true },
							{ triggerTurn: true, compactBeforeWake },
						);
						ctx.compact();
						await entered.promise;
					});
					pi.on("session_before_compact", async ({ preparation }) => {
						entered.resolve();
						await release.promise;
						return {
							compaction: {
								summary: "earlier discussion",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("second reply"),
			fauxAssistantMessage("handoff reply"),
		]);
		await harness.session.prompt("first question");
		schedule = true;
		const run = harness.session.prompt("second question");
		try {
			await run;
			expect(harness.session.isCompacting).toBe(true);
			expect(compactBeforeWake).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			await run;
		}
		await harness.session.waitForSettled();
		expect(compactBeforeWake).toHaveBeenCalledTimes(1);
		const branch = harness.sessionManager.getBranch();
		const compaction = branch.findIndex((entry) => entry.type === "compaction");
		expect(compaction).toBeGreaterThan(-1);
		expect(branch.slice(compaction + 1)).toContainEqual(
			expect.objectContaining({ type: "custom_message", content: "continue after compact" }),
		);
	});

	it("waits through deferred handoff authentication after the first handoff cannot compact", async () => {
		const compacting = createDeferred();
		const refuse = createDeferred();
		const checkingAuth = createDeferred();
		const authorize = createDeferred();
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async () => {
						compacting.resolve();
						await refuse.promise;
						return { cancel: true };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("second reply"),
			fauxAssistantMessage("handoff reply"),
		]);
		await harness.session.prompt("first question");
		await harness.session.prompt("second question");
		const errors: string[] = [];
		harness.session.extensionRunner.onError(({ error }) => errors.push(error));
		await harness.session.submitCustomMessage(
			{ customType: "handoff", content: "refused", display: true },
			{ triggerTurn: true, compactBeforeWake: () => true },
		);
		await compacting.promise;
		const runtime = harness.session.modelRuntime;
		const original = runtime.checkAuth.bind(runtime);
		vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValueOnce(false);
		vi.spyOn(runtime, "checkAuth").mockImplementationOnce(async (...args) => {
			checkingAuth.resolve();
			await authorize.promise;
			return original(...args);
		});
		await harness.session.submitCustomMessage(
			{ customType: "handoff", content: "deliver", display: true },
			{ triggerTurn: true },
		);
		let settled = false;
		const done = harness.session.waitForSettled().then(() => {
			settled = true;
		});
		try {
			refuse.resolve();
			await checkingAuth.promise;
			await Promise.resolve();
			expect(settled).toBe(false);
			expect(errors).toContain("Compaction cancelled");
		} finally {
			authorize.resolve();
			await done;
		}
		const messages = harness.sessionManager
			.getBranch()
			.flatMap((entry) => (entry.type === "custom_message" ? [entry.content] : []));
		expect(messages).toEqual(["deliver"]);
	});

	it("lets an ordinary compaction failure handler await a retry", async () => {
		let attempts = 0;
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation }) => {
						if (++attempts === 1) return { cancel: true };
						return {
							compaction: {
								summary: "alternate summary",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
					pi.on(
						"session_compact_failed",
						(_event, ctx) =>
							new Promise<void>((resolve, reject) => {
								ctx.compact({ onComplete: () => resolve(), onError: reject });
							}),
					);
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
		await harness.session.prompt("first question");
		await harness.session.prompt("second question");
		await expect(harness.session.compact()).rejects.toThrow("Compaction cancelled");
		expect(attempts).toBe(2);
		expect(harness.sessionManager.getBranch()).toContainEqual(
			expect.objectContaining({ type: "compaction", summary: "alternate summary" }),
		);
	});
	it.each(["preparing", "finishing"] as const)("releases idle after a persistence failure while %s", async (phase) => {
		const entered = createDeferred();
		const release = createDeferred();
		const holdRun = async () => {
			entered.resolve();
			await release.promise;
		};
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					if (phase === "preparing") pi.on("before_agent_start", holdRun);
				},
			],
		});
		harnesses.push(harness);
		if (phase === "finishing") vi.spyOn(harness.session.agent, "prompt").mockImplementationOnce(holdRun);
		vi.spyOn(harness.sessionManager, "appendCustomMessageEntry").mockImplementationOnce(() => {
			throw new Error("failed to persist a custom message");
		});
		const failures: string[] = [];
		harness.session.extensionRunner.onError((error) => failures.push(`${error.event}: ${error.error}`));

		const receipt = harness.session.submitCustomMessage(
			{ customType: "trigger", content: "start", display: false },
			{ triggerTurn: true },
		);
		let failuresAtIdle: Promise<string[]>;
		try {
			await receipt;
			await entered.promise;
			await harness.session.sendCustomMessage(
				{ customType: "context", content: "append this", display: false },
				{ triggerTurn: false },
			);
			failuresAtIdle = harness.session.waitForIdle().then(() => [...failures]);
		} finally {
			release.resolve();
		}

		expect(await failuresAtIdle).toEqual(["submit_message_execution: failed to persist a custom message"]);
		expect(harness.session.isIdle).toBe(true);
	});

	it("exposes ExtensionAPI.submitMessage through a real extension factory and accepts before the run completes", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const { harness, releaseToolExecution, waitForToolStart } = await createGatedHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("after extension submission"),
		]);

		if (!extensionApi) {
			throw new Error("extension factory did not expose an ExtensionAPI");
		}
		let accepted = false;
		const receipt = extensionApi
			.submitMessage(
				{ customType: "extension-submission", content: "from extension", display: true, details: { via: "pi" } },
				{ triggerTurn: true },
			)
			.then(() => {
				accepted = true;
			});

		await waitForToolStart;
		try {
			expect(accepted).toBe(true);
			expect(harness.session.isStreaming).toBe(true);
		} finally {
			releaseToolExecution();
			await receipt;
			await harness.session.waitForIdle();
		}

		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "extension-submission",
			),
		).toBe(true);
	});

	it("keeps sendCustomMessage pending until the blocked execution completes", async () => {
		const { harness, releaseToolExecution, waitForToolStart } = await createGatedHarness();
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("after send"),
		]);

		let settled = false;
		const sendPromise = harness.session
			.sendCustomMessage(
				{ customType: "send-pending", content: "payload", display: true, details: {} },
				{ triggerTurn: true },
			)
			.then(() => {
				settled = true;
			});

		await waitForToolStart;
		try {
			expect(settled).toBe(false);
			expect(harness.session.isStreaming).toBe(true);
		} finally {
			releaseToolExecution();
			await sendPromise;
			await harness.session.waitForIdle();
		}

		expect(settled).toBe(true);
		expect(getAssistantTexts(harness)).toContain("after send");
	});
});

it("rejects disposal during an awaited authentication check without admitting input", async () => {
	const harness = await createHarness();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const runtime = harness.session.modelRuntime;
	const checkAuth = runtime.checkAuth.bind(runtime);
	vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(false);
	vi.spyOn(runtime, "checkAuth").mockImplementation(async (...args) => {
		entered.resolve();
		await release.promise;
		return checkAuth(...args);
	});
	const receipt = harness.session.submitCustomMessage(
		{ customType: "late-auth", content: "never admitted", display: true },
		{ triggerTurn: true },
	);
	const rejected = expect(receipt).rejects.toThrow(/stale/i);
	try {
		await entered.promise;
		harness.session.dispose();
	} finally {
		release.resolve();
		try {
			await rejected;
		} finally {
			harness.cleanup();
		}
	}
	expect(harness.eventsOfType("agent_start")).toHaveLength(0);
	expect(harness.session.messages).toHaveLength(0);
	expect(harness.sessionManager.getEntries().some((entry) => entry.type === "custom_message")).toBe(false);
});
