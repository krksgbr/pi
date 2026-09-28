import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	ContextTransitionApplicationContext,
	ContextTransitionOutcome,
	ContextTransitionReservation,
	ExtensionAPI,
	ExtensionContext,
} from "../../src/core/extensions/types.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

type TransitionHooks = {
	readonly prepare?: (context: ContextTransitionApplicationContext, harness: Harness) => Promise<void>;
	readonly createReplacement?: (context: ContextTransitionApplicationContext, harness: Harness) => string | undefined;
	readonly afterReservation?: (pi: ExtensionAPI, reservation: ContextTransitionReservation) => void;
	readonly onOutcome?: (outcome: ContextTransitionOutcome, context: ExtensionContext) => void;
};

type AsyncReplacementIsAllowed = (() => Promise<string>) extends Parameters<
	ContextTransitionApplicationContext["commit"]
>[0]
	? true
	: false;
const asyncReplacementIsAllowed: AsyncReplacementIsAllowed = false;

function onTransitionBoundary(
	pi: ExtensionAPI,
	stage: "tool_result" | "tool_execution_end" | "message_end" | "turn_end" | "agent_end",
	handler: (context: ExtensionContext) => void,
): void {
	const callback = (_event: unknown, context: ExtensionContext) => handler(context);
	// ExtensionAPI has a distinct overload for each event name.
	switch (stage) {
		case "tool_result":
			pi.on(stage, callback);
			break;
		case "tool_execution_end":
			pi.on(stage, callback);
			break;
		case "message_end":
			pi.on(stage, callback);
			break;
		case "turn_end":
			pi.on(stage, callback);
			break;
		case "agent_end":
			pi.on(stage, callback);
			break;
	}
}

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
					apply: async (application) => {
						const harness = contextHarness(context.sessionManager);
						if (hooks.prepare) await hooks.prepare(application, harness);
						return application.commit(() => {
							const replacement = hooks.createReplacement?.(application, harness);
							if (typeof replacement === "string") return replacement;
							const targetId = harness.sessionManager.getBranch()[0]?.id;
							if (!targetId) throw new Error("Missing branch target");
							return harness.sessionManager.branchWithSummary(targetId, "committed handoff summary");
						});
					},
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

	it("requires synchronous replacement callbacks at compile time", () => {
		expect(asyncReplacementIsAllowed).toBe(false);
	});

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("passes fresh live contexts to deferred application and outcome callbacks", async () => {
		const contexts: ExtensionContext[] = [];
		const phases: string[] = [];
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					(pi) => {
						pi.registerTool({
							name: "replace_context",
							label: "Replace context",
							description: "Check callback contexts",
							parameters: Type.Object({}),
							execute: async (_id, _params, _signal, _update, original) => {
								contexts.push(original);
								phases.push("tool");
								const reservation = pi.requestContextTransition({
									id: _id,
									continuation: { customType: "test", content: "continue", display: false },
									apply: (application, current) => {
										contexts.push(current);
										phases.push("apply");
										return application.commit(() => {
											const first = current.sessionManager.getBranch()[0]?.id;
											if (!first) throw new Error("Missing branch target");
											return contextHarness(current.sessionManager).sessionManager.branchWithSummary(
												first,
												"fresh context summary",
											);
										});
									},
									onOutcome: (outcome, current) => {
										contexts.push(current);
										phases.push(outcome.status);
									},
								});
								if (!reservation.accepted) throw new Error(`Transition rejected: ${reservation.reason}`);
								return { content: [{ type: "text", text: "reserved" }], details: reservation, terminate: true };
							},
						});
					},
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("continued"),
		]);
		await harness.session.prompt("start");
		expect(phases).toEqual(["tool", "apply", "completed"]);
		expect(contexts).toHaveLength(3);
		expect(contexts[1]).not.toBe(contexts[0]);
		expect(contexts[2]).not.toBe(contexts[1]);
		expect(contexts.map((ctx) => ctx.sessionManager.getSessionId())).toEqual([
			harness.session.sessionId,
			harness.session.sessionId,
			harness.session.sessionId,
		]);
		expect(harness.sessionManager.getBranch().some((entry) => entry.type === "branch_summary")).toBe(true);
	});

	it.each(["tool_result", "tool_execution_end", "message_end", "turn_end", "agent_end"] as const)(
		"allows passive session entries at %s without invalidating the reserved conversation",
		async (stage) => {
			const outcomes: ContextTransitionOutcome[] = [];
			const passiveEntryIds: string[] = [];
			const harness = registerHarness(
				await createHarness({
					extensionFactories: [
						(pi) => {
							transitionExtension({ onOutcome: (outcome) => outcomes.push(outcome) })(pi);
							onTransitionBoundary(pi, stage, (context) => {
								const active = contextHarness(context.sessionManager);
								if (active.session.contextTransitionState.state !== "requested") return;
								const sm = active.sessionManager;
								const source = sm.getLeafId();
								if (!source) throw new Error("Missing source leaf");
								// Goal accounting is persisted at turn_end even in anchor mode. These
								// entries move the storage leaf, but add no conversation to summarize.
								passiveEntryIds.push(
									sm.appendCustomEntry("pi-autonomy-goal-state", { turnCount: 1 }),
									sm.appendLabelChange(source, "source-checkpoint"),
									sm.appendSessionInfo("renamed session"),
									sm.appendModelChange(active.getModel().provider, active.getModel().id),
									sm.appendThinkingLevelChange("off"),
								);
							});
						},
					],
				}),
			);
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("continued from summary"),
			]);

			await harness.session.prompt("start");

			expect(passiveEntryIds).toHaveLength(5);
			expect(outcomes).toEqual([{ status: "completed" }]);
			expect(harness.sessionManager.getBranch().filter((entry) => entry.type === "branch_summary")).toHaveLength(1);
			expect(passiveEntryIds.every((id) => harness.sessionManager.getEntry(id) !== undefined)).toBe(true);
			expect(harness.getPendingResponseCount()).toBe(0);
			expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
			expect(harness.session.isIdle).toBe(true);
		},
	);

	for (const stage of ["tool_result", "turn_end"] as const) {
		it.each(["message", "custom_message", "branch_summary", "compaction", "branch", "reset"] as const)(
			`rejects %s at ${stage} even when passive entries follow it`,
			async (mutation) => {
				const outcomes: ContextTransitionOutcome[] = [];
				let replacementCreated = false;
				let activeLeafBeforeApply: string | null = null;
				const harness = registerHarness(
					await createHarness({
						extensionFactories: [
							(pi) => {
								transitionExtension({
									createReplacement: () => {
										replacementCreated = true;
										return undefined;
									},
									onOutcome: (outcome) => outcomes.push(outcome),
								})(pi);
								onTransitionBoundary(pi, stage, (context) => {
									const active = contextHarness(context.sessionManager);
									const sm = active.sessionManager;
									const root = sm.getBranch()[0]?.id;
									if (!root) throw new Error("Missing root");
									switch (mutation) {
										case "message":
											sm.appendMessage({ role: "user", content: "new context", timestamp: Date.now() });
											break;
										case "custom_message":
											sm.appendCustomMessageEntry("late-context", "new hidden context", false);
											break;
										case "branch_summary":
											sm.branchWithSummary(sm.getLeafId(), "new summary");
											break;
										case "compaction":
											sm.appendCompaction("new compaction", root, 100);
											break;
										case "branch":
											sm.branch(root);
											break;
										case "reset":
											sm.resetLeaf();
											break;
									}
									// Checking only the latest entry would overlook the contextual mutation
									// or accept a passive sibling branch that cannot reach the source.
									pi.appendEntry("bookkeeping", { passive: true });
								});
							},
						],
					}),
				);
				harnesses.push(harness);
				harness.session.subscribe((event) => {
					if (event.type === "context_transition" && event.state === "applying") {
						activeLeafBeforeApply = harness.sessionManager.getLeafId();
					}
				});
				harness.setResponses([
					fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
					fauxAssistantMessage("must not run"),
				]);

				await harness.session.prompt("start");

				expect(replacementCreated).toBe(false);
				expect(outcomes).toEqual([
					{
						status: "cancelled",
						phase: "application",
						source: "stale_revision",
						reason: expect.stringContaining(stage === "tool_result" ? "before" : "after"),
					},
				]);
				expect(harness.sessionManager.getLeafId()).toBe(activeLeafBeforeApply);
				expect(harness.getPendingResponseCount()).toBe(1);
				expect(harness.session.isIdle).toBe(true);
			},
		);
	}

	it("restores the validated storage leaf including passive writes when application fails", async () => {
		const outcomes: ContextTransitionOutcome[] = [];
		let passiveLeafId: string | null = null;
		let toolResultLeafId: string | null = null;
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					(pi) => {
						transitionExtension({
							createReplacement: (application, active) => {
								toolResultLeafId = application.sourceLeafId;
								const targetId = active.sessionManager.getBranch()[0]?.id;
								if (!targetId) throw new Error("Missing target");
								active.sessionManager.branchWithSummary(targetId, "failed replacement");
								throw new Error("replacement failed after mutation");
							},
							onOutcome: (outcome) => outcomes.push(outcome),
						})(pi);
						pi.on("turn_end", (_event, context) => {
							pi.appendEntry("bookkeeping", { turnCount: 1 });
							passiveLeafId = context.sessionManager.getLeafId();
						});
					},
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" })]);

		await harness.session.prompt("start");

		expect(outcomes).toHaveLength(1);
		expect(outcomes[0]).toMatchObject({ status: "failed", phase: "application" });
		expect(passiveLeafId).not.toBeNull();
		expect(toolResultLeafId).not.toBeNull();
		expect(passiveLeafId).not.toBe(toolResultLeafId);
		expect(harness.sessionManager.getLeafId()).toBe(passiveLeafId);
		expect(harness.session.messages).toEqual(harness.sessionManager.buildSessionContext().messages);
		expect(harness.session.isIdle).toBe(true);
	});

	it("activates replacement before the callback's queued contextual write", async () => {
		let targetId: string | undefined;
		let microtaskParentId: string | null = null;
		let microtaskEntryId: string | undefined;
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					transitionExtension({
						createReplacement: (_application, active) => {
							const rootId = active.sessionManager.getBranch()[0]?.id;
							if (!rootId) throw new Error("Missing branch target");
							targetId = active.sessionManager.branchWithSummary(rootId, "committed summary");
							queueMicrotask(() => {
								microtaskParentId = active.sessionManager.getLeafId();
								microtaskEntryId = active.sessionManager.appendCustomMessageEntry(
									"queued-context",
									"after commit callback",
									false,
								);
							});
							return targetId;
						},
					}),
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("continued from summary"),
		]);

		await harness.session.prompt("start");

		expect(microtaskParentId).toBe(targetId);
		expect(microtaskEntryId).toBeDefined();
		expect(harness.sessionManager.getBranch().some((entry) => entry.id === microtaskEntryId)).toBe(true);
	});

	it("restores source and agent snapshot before a rejected replacement's queued contextual write", async () => {
		let sourceLeafId: string | null = null;
		let microtaskParentId: string | null = null;
		let microtaskEntryId: string | undefined;
		let snapshotRestored = false;
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					transitionExtension({
						createReplacement: (_application, active) => {
							sourceLeafId = active.sessionManager.getLeafId();
							const rootId = active.sessionManager.getBranch()[0]?.id;
							if (!rootId) throw new Error("Missing branch target");
							active.sessionManager.branchWithSummary(rootId, "failed summary");
							queueMicrotask(() => {
								microtaskParentId = active.sessionManager.getLeafId();
								snapshotRestored =
									JSON.stringify(active.session.messages) ===
									JSON.stringify(active.sessionManager.buildSessionContext().messages);
								microtaskEntryId = active.sessionManager.appendCustomMessageEntry(
									"queued-context",
									"after failed callback",
									false,
								);
							});
							return "missing-replacement-entry";
						},
					}),
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" })]);

		await harness.session.prompt("start");

		expect(harness.session.contextTransitionState).toMatchObject({ state: "failed", phase: "application" });
		expect(microtaskParentId).toBe(sourceLeafId);
		expect(snapshotRestored).toBe(true);
		expect(microtaskEntryId).toBeDefined();
		expect(harness.sessionManager.getBranch().some((entry) => entry.id === microtaskEntryId)).toBe(true);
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
							createReplacement: (_application, activeHarness) => {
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
						createReplacement: (application, activeHarness) => {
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
							createReplacement: () => {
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
				reason: expect.stringMatching(
					/Conversation changed after the reserving tool result: .*custom_message entry/,
				),
			},
		]);
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "late-context"),
		).toBe(true);
		expect(harness.session.messages).toEqual(harness.sessionManager.buildSessionContext().messages);
		expect(harness.sessionManager.getBranch().some((entry) => entry.type === "branch_summary")).toBe(false);
	});
	it("rejects context written during asynchronous preparation before invoking replacement", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const outcomes: ContextTransitionOutcome[] = [];
		let replacementCreated = false;
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					transitionExtension({
						prepare: async () => {
							entered.resolve();
							await release.promise;
						},
						createReplacement: () => {
							replacementCreated = true;
							return undefined;
						},
						onOutcome: (outcome) => outcomes.push(outcome),
					}),
				],
			}),
		);
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("must not run"),
		]);

		const prompting = harness.session.prompt("start");
		await entered.promise;
		harness.sessionManager.appendCustomMessageEntry("new-context", "written during preparation", false);
		release.resolve();
		await prompting;

		expect(replacementCreated).toBe(false);
		expect(outcomes).toEqual([
			{
				status: "cancelled",
				phase: "application",
				source: "stale_revision",
				reason: expect.stringContaining("custom_message entry"),
			},
		]);
		expect(harness.sessionManager.getBranch().some((entry) => entry.type === "custom_message")).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(1);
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
							prepare: async (application) => {
								signal = application.signal;
								entered.resolve();
								await release.promise;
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
						prepare: async (application) => {
							signal = application.signal;
							entered.resolve();
							await release.promise;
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

	it("clears exhausted continuation retries before the next independent prompt", async () => {
		const outcomes: ContextTransitionOutcome[] = [];
		const retryEvents: string[] = [];
		const harness = registerHarness(
			await createHarness({
				settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
				extensionFactories: [transitionExtension({ onOutcome: (outcome) => outcomes.push(outcome) })],
			}),
		);
		harnesses.push(harness);
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") retryEvents.push(`start:${event.attempt}`);
			if (event.type === "auto_retry_end") retryEvents.push(`end:${event.success}`);
		});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
			assistantFailure("overloaded_error", false),
			assistantFailure("overloaded_error", false),
			assistantFailure("overloaded_error", false),
			fauxAssistantMessage("recovered on the next prompt"),
		]);

		await harness.session.prompt("first prompt");
		expect(outcomes[0]).toMatchObject({ status: "failed", phase: "provider_stream" });
		expect(retryEvents).toEqual(["start:1", "end:false"]);
		expect(harness.session.retryAttempt).toBe(0);
		expect(harness.getPendingResponseCount()).toBe(2);

		await harness.session.prompt("second prompt");
		expect(retryEvents).toEqual(["start:1", "end:false", "start:1", "end:true"]);
		expect(harness.session.retryAttempt).toBe(0);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it.each(["application", "continuation"] as const)(
		"does not run agent_before_settle after a %s failure",
		async (phase) => {
			const outcomes: ContextTransitionOutcome[] = [];
			let beforeSettleCalls = 0;
			const harness = registerHarness(
				await createHarness({
					settings: { retry: { enabled: false } },
					extensionFactories: [
						(pi) => {
							transitionExtension({
								...(phase === "application"
									? {
											createReplacement: () => {
												throw new Error("replacement failed");
											},
										}
									: {}),
								onOutcome: (outcome) => outcomes.push(outcome),
							})(pi);
							pi.on("agent_before_settle", () => {
								if (beforeSettleCalls++ > 0) return;
								return {
									entries: [
										{
											type: "custom_message",
											customType: "unsafe-continuation",
											content: "continue",
											display: false,
										},
									],
									continue: true,
								};
							});
						},
					],
				}),
			);
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("replace_context", {}), { stopReason: "toolUse" }),
				...(phase === "continuation" ? [assistantFailure("provider failed", false)] : []),
				fauxAssistantMessage("must not run"),
			]);

			await harness.session.prompt("start");

			expect(outcomes).toHaveLength(1);
			expect(outcomes[0]).toMatchObject({
				status: "failed",
				phase: phase === "continuation" ? "provider_stream" : phase,
			});
			expect(beforeSettleCalls).toBe(0);
			expect(
				harness.sessionManager
					.getBranch()
					.some((entry) => entry.type === "custom_message" && entry.customType === "unsafe-continuation"),
			).toBe(false);
			expect(harness.getPendingResponseCount()).toBe(1);
			expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		},
	);

	it("preserves queued input when an application fails", async () => {
		const outcomes: ContextTransitionOutcome[] = [];
		let queued = false;
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					(pi) => {
						transitionExtension({
							createReplacement: () => {
								throw new Error("replacement failed");
							},
							onOutcome: (outcome) => outcomes.push(outcome),
						})(pi);
						pi.on("agent_end", () => {
							if (queued) return;
							queued = true;
							pi.sendUserMessage("queued after failure", { deliverAs: "steer" });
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

		expect(outcomes[0]).toMatchObject({ status: "failed", phase: "application" });
		expect(harness.session.agent.hasQueuedMessages()).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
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
	it("routes extension-context abort through transition cancellation at agent_end", async () => {
		const outcomes: ContextTransitionOutcome[] = [];
		let replacementCreated = false;
		let aborted = false;
		const harness = registerHarness(
			await createHarness({
				extensionFactories: [
					(pi) => {
						transitionExtension({
							createReplacement: () => {
								replacementCreated = true;
								return undefined;
							},
							onOutcome: (outcome) => outcomes.push(outcome),
						})(pi);
						pi.on("agent_end", (_event, context) => {
							if (aborted) return;
							aborted = true;
							pi.sendUserMessage("keep queued", { deliverAs: "steer" });
							context.abort();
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

		expect(aborted).toBe(true);
		expect(replacementCreated).toBe(false);
		expect(outcomes).toEqual([
			{ status: "cancelled", phase: "quiescing", source: "user", reason: "Context transition cancelled by user" },
		]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(harness.session.isIdle).toBe(true);
	});
});
