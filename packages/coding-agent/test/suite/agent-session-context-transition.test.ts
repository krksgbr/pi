import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	ContextTransitionApplicationContext,
	ContextTransitionOutcome,
	ContextTransitionReservation,
	ExtensionAPI,
} from "../../src/core/extensions/types.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

type TransitionHooks = {
	readonly createReplacement?: (
		context: ContextTransitionApplicationContext,
		harness: Harness,
	) => Promise<string | undefined>;
	readonly afterReservation?: (pi: ExtensionAPI, reservation: ContextTransitionReservation) => void;
	readonly onOutcome?: (outcome: ContextTransitionOutcome) => void;
};

function transitionExtension(hooks: TransitionHooks = {}) {
	return (pi: ExtensionAPI) => {
		pi.registerTool({
			name: "replace_context",
			label: "Replace context",
			description: "Reserve a test context transition",
			parameters: Type.Object({}),
			execute: async (requestId, _params, _signal, _onUpdate, context) => {
				const reservation = pi.requestContextTransition({
					id: requestId,
					continuation: {
						customType: "test-context-transition",
						content: "continue from committed summary",
						display: false,
					},
					apply: async (application) =>
						application.commit(async () => {
							const harness = contextHarness(context.sessionManager);
							const replacement = await hooks.createReplacement?.(application, harness);
							if (typeof replacement === "string") return replacement;
							const targetId = harness.sessionManager.getBranch()[0]?.id;
							if (!targetId) throw new Error("Missing branch target");
							return harness.sessionManager.branchWithSummary(targetId, "committed handoff summary");
						}),
					onOutcome: hooks.onOutcome,
				});
				hooks.afterReservation?.(pi, reservation);
				return {
					content: [{ type: "text", text: reservation.accepted ? "reserved" : reservation.message }],
					details: reservation,
					...(reservation.accepted ? { terminate: true } : {}),
				};
			},
		});
	};
}

const harnessBySessionManager = new WeakMap<object, Harness>();
function contextHarness(sessionManager: object): Harness {
	const harness = harnessBySessionManager.get(sessionManager);
	if (!harness) throw new Error("Test harness was not registered");
	return harness;
}

function registerHarness(harness: Harness): Harness {
	harnessBySessionManager.set(harness.sessionManager, harness);
	return harness;
}

function createEchoTool(): AgentTool {
	return {
		name: "echo",
		label: "Echo",
		description: "Echo a value",
		parameters: Type.Object({ value: Type.String() }),
		execute: async (_id, params) => ({
			content: [
				{
					type: "text",
					text: typeof params === "object" && params !== null && "value" in params ? String(params.value) : "",
				},
			],
			details: {},
		}),
	};
}

function assistantFailure(message: string, setup: boolean) {
	return {
		...fauxAssistantMessage("", { stopReason: "error", errorMessage: message }),
		content: [],
		...(setup
			? {
					diagnostics: [
						{
							type: "request_setup_failure",
							timestamp: Date.now(),
							error: { message },
							details: { phase: "lazy_provider_setup", signalAborted: false },
						},
					],
				}
			: {}),
	};
}

function userTexts(harness: Harness): string[] {
	return harness.session.messages
		.filter((message) => message.role === "user")
		.map((message) => getMessageText(message));
}

describe("AgentSession context transitions", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("commits context before delivering each queued message and settles once after continuation", async () => {
		const outcomes: ContextTransitionOutcome[] = [];
		const providerBranchesContainSummary: boolean[] = [];
		const providerInputs: string[][] = [];
		const lifecycle: string[] = [];
		let originalAgentEnd = true;
		let summaryId: string | undefined;
		let api: ExtensionAPI | undefined;
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					(pi) => {
						api = pi;
						transitionExtension({
							createReplacement: async (_application, activeHarness) => {
								expect(activeHarness.session.isIdle).toBe(false);
								const targetId = activeHarness.sessionManager.getBranch()[0]?.id;
								if (!targetId) throw new Error("Missing branch target");
								summaryId = activeHarness.sessionManager.branchWithSummary(
									targetId,
									"committed handoff summary",
								);
								pi.sendUserMessage("during application", { deliverAs: "steer" });
								return summaryId;
							},
							onOutcome: (outcome) => outcomes.push(outcome),
						})(pi);
						pi.on("tool_execution_end", (event) => {
							if (event.toolName === "replace_context") {
								pi.sendUserMessage("at tool completion", { deliverAs: "steer" });
							}
						});
						pi.on("turn_end", (event) => {
							if (event.toolResults.some((result) => result.toolName === "replace_context")) {
								pi.sendUserMessage("at turn end", { deliverAs: "steer" });
							}
						});
						pi.on("agent_end", () => {
							if (!originalAgentEnd) return;
							originalAgentEnd = false;
							pi.sendUserMessage("at agent end", { deliverAs: "followUp" });
						});
					},
				],
			}),
		);
		harnesses.push(harness);
		harness.session.subscribe((event) => {
			if (event.type === "context_transition") lifecycle.push(event.state);
		});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
			...Array.from({ length: 4 }, (_, index) => () => {
				expect(harness.session.isIdle).toBe(false);
				providerBranchesContainSummary.push(
					summaryId !== undefined && harness.sessionManager.getBranch().some((entry) => entry.id === summaryId),
				);
				providerInputs.push(userTexts(harness));
				return fauxAssistantMessage(`continuation ${index + 1}`);
			}),
		]);

		await harness.session.prompt("original prompt");

		expect(api).toBeDefined();
		expect(outcomes).toEqual([{ status: "completed" }]);
		expect(lifecycle).toEqual(["requested", "quiescing", "applying", "continuing", "completed"]);
		expect(providerBranchesContainSummary).toEqual([true, true, true, true]);
		expect(summaryId && harness.sessionManager.getEntry(summaryId)?.type).toBe("branch_summary");
		expect(providerInputs.map((messages) => messages.at(-1))).toEqual([
			"at tool completion",
			"at turn end",
			"during application",
			"at agent end",
		]);
		// The canonical projected branch replaces the original prompt with the summary.
		expect(userTexts(harness)).toEqual(["at tool completion", "at turn end", "during application", "at agent end"]);
		expect(
			harness.session.messages.filter(
				(message) => message.role === "custom" && message.customType === "test-context-transition",
			),
		).toHaveLength(1);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(harness.session.isIdle).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("rejects a transition in a mixed tool batch without terminating sibling work", async () => {
		let reservation: ContextTransitionReservation | undefined;
		const outcomes: ContextTransitionOutcome[] = [];
		const harness = registerHarness(
			await createHarness({
				tools: [createEchoTool()],
				extensionFactories: [
					transitionExtension({
						afterReservation: (_pi, result) => {
							reservation = result;
						},
						onOutcome: (outcome) => outcomes.push(outcome),
					}),
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("replace_context", {}), fauxToolCall("echo", { value: "sibling completed" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("ordinary continuation"),
		]);

		await harness.session.prompt("mixed batch");

		expect(reservation).toMatchObject({ accepted: false, reason: "mixed_tool_batch" });
		expect(outcomes).toEqual([]);
		expect(harness.session.messages).toEqual(
			expect.arrayContaining([expect.objectContaining({ role: "toolResult", toolName: "echo", isError: false })]),
		);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("rolls back both persisted and in-memory context when application fails after restoring the leaf", async () => {
		const outcomes: ContextTransitionOutcome[] = [];
		let originalLeafId: string | null = null;
		const harness = registerHarness(
			await createHarness({
				settings: { retry: { enabled: false } },
				extensionFactories: [
					transitionExtension({
						createReplacement: async (application, activeHarness) => {
							originalLeafId = application.sourceLeafId;
							const targetId = activeHarness.sessionManager.getBranch()[0]?.id;
							if (!targetId) throw new Error("Missing branch target");
							activeHarness.sessionManager.branchWithSummary(targetId, "do not retain");
							if (!originalLeafId) throw new Error("Missing original leaf");
							activeHarness.sessionManager.branch(originalLeafId);
							throw new Error("application exploded");
						},
						onOutcome: (outcome) => outcomes.push(outcome),
					}),
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" })]);

		await harness.session.prompt("start");

		expect(outcomes).toHaveLength(1);
		expect(outcomes[0]).toMatchObject({ status: "failed", phase: "application" });
		expect(harness.sessionManager.getLeafId()).toBe(originalLeafId);
		expect(harness.session.messages).toEqual(harness.sessionManager.buildSessionContext().messages);
		expect(
			harness.session.messages.some(
				(message) => message.role === "custom" && message.customType === "test-context-transition",
			),
		).toBe(false);
		expect(harness.session.isIdle).toBe(true);
	});

	it("reports a stale application as cancellation without starting a continuation", async () => {
		const outcomes: ContextTransitionOutcome[] = [];
		let reservation: ContextTransitionReservation | undefined;
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					(pi) => {
						pi.registerTool({
							name: "stale_transition",
							label: "Stale transition",
							description: "Cancel as stale",
							parameters: Type.Object({}),
							execute: async (requestId) => {
								reservation = pi.requestContextTransition({
									id: requestId,
									continuation: { customType: "never", content: "never", display: false },
									apply: async () => ({
										status: "cancelled",
										source: "stale_revision",
										reason: "revision moved",
									}),
									onOutcome: (outcome) => {
										outcomes.push(outcome);
									},
								});
								return {
									content: [{ type: "text", text: "reserved" }],
									details: {},
									terminate: true,
								};
							},
						});
					},
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("stale_transition", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("must not run"),
		]);

		await harness.session.prompt("start");

		expect(reservation).toEqual({ accepted: true });
		expect(outcomes).toEqual([
			{
				status: "cancelled",
				phase: "application",
				source: "stale_revision",
				reason: "revision moved",
			},
		]);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.session.contextTransitionState).toMatchObject({
			state: "cancelled",
			source: "stale_revision",
		});
	});

	it("rejects a late contextual turn-end append without changing the active branch", async () => {
		const outcomes: ContextTransitionOutcome[] = [];
		let replacementCreated = false;
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					(pi) => {
						transitionExtension({
							createReplacement: async () => {
								replacementCreated = true;
								return undefined;
							},
							onOutcome: (outcome) => outcomes.push(outcome),
						})(pi);
						pi.on("turn_end", (event) => {
							if (event.toolResults.some((result) => result.toolName === "replace_context")) {
								pi.sendMessage(
									{ customType: "late-context", content: "preserve this late context", display: false },
									{ triggerTurn: false },
								);
							}
						});
					},
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" })]);

		await harness.session.prompt("start");

		expect(replacementCreated).toBe(false);
		expect(outcomes).toEqual([
			{
				status: "cancelled",
				phase: "application",
				source: "stale_revision",
				reason: "Conversation advanced after the reserving tool result",
			},
		]);
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "late-context"),
		).toBe(true);
		expect(harness.session.messages).toEqual(harness.sessionManager.buildSessionContext().messages);
		expect(harness.sessionManager.getBranch().some((entry) => entry.type === "branch_summary")).toBe(false);
	});
	it("keeps the logical run non-idle before the committed continuation starts", async () => {
		const continuationPreflight = Promise.withResolvers<void>();
		const releaseContinuation = Promise.withResolvers<void>();
		const harness = registerHarness(await createHarness({ extensionFactories: [transitionExtension()] }));
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("continued without an idle gap"),
		]);
		// Host transitions never leave the original _runAgentPrompt lifetime.
		// Hold the exact pre-continue boundary to prove settlement and idle cannot
		// become observable before the continuation enters the agent.
		const nativeContinue = harness.session.agent.continue.bind(harness.session.agent);
		vi.spyOn(harness.session.agent, "continue").mockImplementation(async () => {
			continuationPreflight.resolve();
			await releaseContinuation.promise;
			return nativeContinue();
		});

		const prompting = harness.session.prompt("start");
		await continuationPreflight.promise;
		let observedIdle = false;
		const idle = harness.session.waitForIdle().then(() => {
			observedIdle = true;
		});
		await Promise.resolve();

		expect(harness.session.contextTransitionState.state).toBe("continuing");
		expect(harness.session.isIdle).toBe(false);
		expect(observedIdle).toBe(false);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(0);

		releaseContinuation.resolve();
		await Promise.all([prompting, idle]);
		expect(harness.session.isIdle).toBe(true);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(harness.session.messages).toEqual(
			expect.arrayContaining([expect.objectContaining({ role: "assistant", stopReason: "stop" })]),
		);
	});

	it("terminates cancellation without auto-executing preserved queued input", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const outcomes: ContextTransitionOutcome[] = [];
		let signal: AbortSignal | undefined;
		let api: ExtensionAPI | undefined;
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					(pi) => {
						api = pi;
						transitionExtension({
							createReplacement: async (application) => {
								signal = application.signal;
								entered.resolve();
								await release.promise;
								return undefined;
							},
							onOutcome: (outcome) => outcomes.push(outcome),
						})(pi);
					},
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("must remain queued"),
		]);

		const prompting = harness.session.prompt("start");
		await entered.promise;
		api?.sendUserMessage("queued after cancellation", { deliverAs: "steer" });
		const aborting = harness.session.abort();
		expect(signal?.aborted).toBe(true);
		release.resolve();
		await Promise.all([prompting, aborting]);

		expect(outcomes).toEqual([
			{
				status: "cancelled",
				phase: "application",
				source: "user",
				reason: "Context transition cancelled by user",
			},
		]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.session.isIdle).toBe(true);
	});

	it("preserves parent-shutdown provenance when disposal interrupts application", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const outcomes: ContextTransitionOutcome[] = [];
		let signal: AbortSignal | undefined;
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					transitionExtension({
						createReplacement: async (application) => {
							signal = application.signal;
							entered.resolve();
							await release.promise;
							return undefined;
						},
						onOutcome: (outcome) => outcomes.push(outcome),
					}),
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" })]);

		const prompting = harness.session.prompt("start");
		await entered.promise;
		const aborting = harness.session.abort();
		harness.session.dispose();
		expect(signal?.aborted).toBe(true);
		release.resolve();
		await Promise.all([prompting, aborting]);

		expect(outcomes).toEqual([
			{
				status: "cancelled",
				phase: "application",
				source: "parent_shutdown",
				reason: "Context transition cancelled by parent shutdown",
			},
		]);
	});

	it.each([
		["request setup", true, "request_setup"],
		["provider stream", false, "provider_stream"],
	] as const)("keeps %s continuation failures distinct", async (_label, setup, expectedPhase) => {
		const outcomes: ContextTransitionOutcome[] = [];
		const harness = registerHarness(
			await createHarness({
				settings: { retry: { enabled: false } },
				extensionFactories: [transitionExtension({ onOutcome: (outcome) => outcomes.push(outcome) })],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
			assistantFailure(`${expectedPhase} exploded`, setup),
		]);

		await harness.session.prompt("start");

		expect(outcomes).toHaveLength(1);
		const outcome = outcomes[0];
		expect(outcome).toMatchObject({
			status: "failed",
			phase: expectedPhase,
			signalAborted: false,
		});
		if (outcome?.status === "failed") {
			expect(outcome.diagnostics?.[0]?.type).toBe(setup ? "request_setup_failure" : undefined);
		}
		expect(harness.session.contextTransitionState).toMatchObject({
			state: "failed",
			phase: expectedPhase,
		});
	});

	it("supports two branch-replacing transitions in one logical execution", async () => {
		const outcomes: ContextTransitionOutcome[] = [];
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [transitionExtension({ onOutcome: (outcome) => outcomes.push(outcome) })],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("final continuation"),
		]);

		await harness.session.prompt("one execution");

		expect(outcomes).toEqual([{ status: "completed" }, { status: "completed" }]);
		expect(
			harness.session.messages.filter(
				(message) => message.role === "custom" && message.customType === "test-context-transition",
			),
		).toHaveLength(1);
		expect(harness.sessionManager.getBranch().filter((entry) => entry.type === "branch_summary")).toHaveLength(1);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(harness.session.isIdle).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(0);
	});
	it("finalizes a reserved transition before settlement when a turn hook throws", async () => {
		const outcomes: ContextTransitionOutcome[] = [];
		const observed: string[] = [];
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					transitionExtension({
						onOutcome: (outcome) => {
							outcomes.push(outcome);
							observed.push("outcome");
						},
					}),
				],
			}),
		);
		harnesses.push(harness);
		harness.session.subscribe((event) => {
			if (event.type === "agent_settled") observed.push("settled");
		});
		const finishTurn = harness.session.agent.finishTurn;
		harness.session.agent.finishTurn = async (turn, signal) => {
			await finishTurn?.(turn, signal);
			if (harness.session.contextTransitionState.state === "requested") throw new Error("turn hook exploded");
			return undefined;
		};
		harness.setResponses([fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" })]);

		await harness.session.prompt("start");
		expect(outcomes).toHaveLength(1);
		expect(outcomes[0]).toMatchObject({ status: "cancelled", phase: "application", source: "stale_revision" });
		expect(observed).toEqual(["outcome", "settled"]);
		expect(harness.session.isIdle).toBe(true);
	});

	it("does not restart queued input after aborting a reserved transition at agent_end", async () => {
		const outcomes: ContextTransitionOutcome[] = [];
		let aborting: Promise<void> | undefined;
		let harness: Harness;
		harness = registerHarness(
			await createHarness({
				extensionFactories: [
					(pi) => {
						transitionExtension({ onOutcome: (outcome) => outcomes.push(outcome) })(pi);
						pi.on("agent_end", () => {
							pi.sendUserMessage("keep queued", { deliverAs: "steer" });
							aborting = harness.session.abort();
						});
					},
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("must not run"),
		]);

		await harness.session.prompt("start");
		await aborting;
		expect(outcomes).toEqual([
			{ status: "cancelled", phase: "quiescing", source: "user", reason: "Context transition cancelled by user" },
		]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(harness.session.isIdle).toBe(true);
	});
});
