import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import type * as Bash from "../../src/core/tools/bash.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createHarness, getMessageText, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

// Keep the stock tool pipeline and replace only its shell backend. Each test decides when the command exits.
const { commands } = vi.hoisted(() => ({
	commands: new Map<string, PromiseWithResolvers<{ output: string; exitCode: number }>>(),
}));
vi.mock("../../src/core/tools/bash.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof Bash>();
	const exec: Bash.BashOperations["exec"] = async (command, _cwd, { onData }) => {
		const gate = commands.get(command);
		if (!gate) throw new Error(`Unexpected test command: ${command}`);
		const { output, exitCode } = await gate.promise;
		onData(Buffer.from(output));
		return { exitCode };
	};
	return {
		...actual,
		createJobCapableBashToolDefinition: (
			...[cwd, options, jobs]: Parameters<typeof actual.createJobCapableBashToolDefinition>
		) => actual.createJobCapableBashToolDefinition(cwd, { ...options, operations: { exec } }, jobs),
	};
});

const launch = (command: string) => fauxToolCall("bash", { command, background: true });
const toolTurn = (...calls: ReturnType<typeof fauxToolCall>[]) =>
	fauxAssistantMessage(calls, { stopReason: "toolUse" });
const notices = (messages: readonly unknown[]) =>
	messages.map(getMessageText).filter((text) => /^Bash job .+:/.test(text));

function jobId(harness: Harness, command: string): string {
	const row = harness.session.bashJobs.rows().find((row) => row.command === command);
	if (!row) throw new Error(`No live job for command: ${command}`);
	return row.id;
}

async function finish(harness: Harness, command: string, output: string, exitCode = 0): Promise<void> {
	const jobs = harness.session.bashJobs;
	const id = jobId(harness, command);
	const gate = commands.get(command);
	if (!gate) throw new Error(`No test gate for command: ${command}`);
	const settled = Promise.withResolvers<void>();
	const unsubscribe = jobs.subscribe(() => {
		if (jobs.rows().some((row) => row.id === id && row.status.kind !== "running")) settled.resolve();
	});
	try {
		gate.resolve({ output, exitCode });
		await settled.promise;
	} finally {
		unsubscribe();
	}
}

async function reloadWithFauxTransport(harness: Harness): Promise<void> {
	// Reload clears the compatibility registry; retain the harness's existing scripted response stream.
	const transport = getApiProvider(harness.faux.api)?.streamSimple;
	if (!transport) throw new Error("Missing faux transport");
	await harness.session.reload();
	harness.session.agent.streamFunction = transport;
}

function holdNextAuth(harness: Harness) {
	const runtime = harness.session.modelRuntime;
	const started = Promise.withResolvers<AbortSignal | undefined>();
	const finished = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const checkAuth = runtime.checkAuth.bind(runtime);
	const configured = vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValueOnce(false);
	const pendingAuth = vi.spyOn(runtime, "checkAuth").mockImplementationOnce(async (...args) => {
		started.resolve(args[1]?.signal);
		// Simulate a backend that does not return promptly when its signal is aborted.
		await release.promise;
		try {
			return await checkAuth(...args);
		} finally {
			finished.resolve();
		}
	});
	return {
		started: started.promise,
		release: () => {
			release.resolve();
			configured.mockRestore();
			pendingAuth.mockRestore();
			return finished.promise;
		},
	};
}

describe("AgentSession background result delivery", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		vi.useRealTimers();
		for (const harness of harnesses.splice(0)) harness.cleanup();
		for (const gate of commands.values()) gate.resolve({ output: "", exitCode: 0 });
		commands.clear();
	});

	async function setup(commandNames: string[], options?: HarnessOptions) {
		for (const command of commandNames) commands.set(command, Promise.withResolvers());
		const harness = await createHarness(options);
		harnesses.push(harness);
		return harness;
	}

	it("does not wake again after the model collects a failed install and a successful retry", async () => {
		const harness = await setup(["install", "retry"]);
		const checked: unknown[] = [];
		harness.setResponses([
			toolTurn(launch("install")),
			async () => {
				// The model was already asked what to do next; exit arrives while it decides to wait.
				await finish(harness, "install", "missing dependency", 7);
				return toolTurn(fauxToolCall("bash_job", { action: "wait", job_id: jobId(harness, "install") }));
			},
			(context) => {
				checked.push(context.messages.at(-1));
				return toolTurn(launch("retry"));
			},
			async () => {
				await finish(harness, "retry", "install succeeded");
				return toolTurn(fauxToolCall("bash_job", { action: "wait", job_id: jobId(harness, "retry") }));
			},
			(context) => {
				checked.push(context.messages.at(-1));
				return fauxAssistantMessage("Installation complete");
			},
			fauxAssistantMessage("Unexpected wake after final answer"),
		]);
		await harness.session.prompt("Install the package and retry if needed");
		await harness.session.waitForSettled();
		expect(checked).toMatchObject([
			{ role: "toolResult", toolName: "bash_job", isError: true },
			{ role: "toolResult", toolName: "bash_job", isError: false },
		]);
		expect(checked.map(getMessageText)).toEqual([expect.stringContaining("missing dependency"), "install succeeded"]);
		expect(harness.faux.state.callCount).toBe(5);
		expect(notices(harness.session.messages)).toEqual([]);
	});

	it("attaches all unread outcomes after tool results and steering, without draining user follow-ups early", async () => {
		const harness: Harness = await setup(["collected", "first", "second"], {
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "finish_jobs",
						label: "Finish jobs",
						description: "Release the shell backend gates",
						parameters: Type.Object({}),
						async execute() {
							await Promise.all([
								finish(harness, "collected", "explicitly collected"),
								finish(harness, "first", "first output"),
								finish(harness, "second", "second output", 2),
							]);
							return { content: [{ type: "text", text: "sibling done" }], details: undefined };
						},
					});
				},
			],
		});
		let decision: readonly unknown[] = [];
		let followUpDecision: readonly unknown[] = [];
		harness.setResponses([
			toolTurn(launch("collected"), launch("first"), launch("second")),
			async () => {
				await harness.session.steer("Steering input");
				await harness.session.followUp("Follow-up input");
				return toolTurn(
					fauxToolCall("bash_job", { action: "wait", job_id: jobId(harness, "collected") }),
					fauxToolCall("finish_jobs", {}),
				);
			},
			(context) => {
				decision = context.messages;
				return fauxAssistantMessage("Done with tools");
			},
			(context) => {
				followUpDecision = context.messages;
				return fauxAssistantMessage("Done with follow-up");
			},
		]);

		await harness.session.prompt("Start jobs and collect only one explicitly");
		await harness.session.waitForSettled();
		const decisionTexts = decision.map(getMessageText);
		expect(decisionTexts).toEqual(expect.arrayContaining(["explicitly collected", "sibling done", "Steering input"]));
		expect(decisionTexts).not.toContain("Follow-up input");
		expect(notices(decision)).toEqual([
			expect.stringContaining(`Bash job ${jobId(harness, "first")}: Succeeded.`),
			expect.stringContaining(`Bash job ${jobId(harness, "second")}: Failed (2).`),
		]);
		expect(decisionTexts.indexOf("sibling done")).toBeLessThan(decisionTexts.indexOf(notices(decision)[0]));
		expect(getMessageText(followUpDecision.at(-1))).toBe("Follow-up input");
		expect(notices(harness.session.messages)).toHaveLength(2);
		expect(harness.faux.state.callCount).toBe(4);
	});

	it("wakes once when idle, batching results that settle in wake preparation even after a running receipt", async () => {
		const wakeStarted = Promise.withResolvers<void>();
		const releaseWake = Promise.withResolvers<void>();
		const harness = await setup(["polled", "other"], {
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async (event) => {
						if (event.messageType !== "custom" || event.message.customType !== "bash-job-complete") return;
						wakeStarted.resolve();
						await releaseWake.promise;
					});
				},
			],
		});
		let wakeNotices: string[] = [];
		harness.setResponses([
			toolTurn(launch("polled"), launch("other")),
			() => toolTurn(fauxToolCall("bash_job", { action: "wait", job_id: jobId(harness, "polled"), wait_ms: 0 })),
			fauxAssistantMessage("Still running"),
			(context) => {
				wakeNotices = notices(context.messages);
				return fauxAssistantMessage("Both results handled");
			},
		]);

		await harness.session.prompt("Start two jobs and poll the first without waiting");
		expect(getMessageText(getToolResult(harness, "bash_job"))).toBe(
			`Bash job ${jobId(harness, "polled")} is running.`,
		);
		try {
			await finish(harness, "polled", "output from polled job");
			await wakeStarted.promise;
			await finish(harness, "other", "output from other job");
		} finally {
			releaseWake.resolve();
		}
		await harness.session.waitForSettled();
		expect(wakeNotices).toEqual([
			expect.stringContaining("output from polled job"),
			expect.stringContaining("output from other job"),
		]);
		expect(harness.faux.state.callCount).toBe(4);
		expect(notices(harness.session.messages)).toEqual(wakeNotices);
	});

	it("keeps host dispatch observational while a model-launched Codemode wait consumes its result", async () => {
		let host: ExtensionAPI | undefined;
		const harness = await setup(["observed", "collected"], {
			initialActiveToolNames: ["bash", "bash_job", "codemode"],
			extensionFactories: [
				createCodemodeExtension(),
				(pi) => {
					host = pi;
				},
			],
		});
		let hostResult: unknown;
		let modelNotices: string[] = [];
		harness.setResponses([
			toolTurn(launch("observed"), launch("collected")),
			async () => {
				await Promise.all([finish(harness, "observed", "host read"), finish(harness, "collected", "model read")]);
				if (!host) throw new Error("Missing test extension host");
				const executionKey = "observe-job";
				const toolCallId = "host-call";
				expect(host.reserveToolExecution(executionKey, toolCallId)).toBe(true);
				({ result: hostResult } = await host.dispatchTool(
					{ tool: "bash_job", arguments: { action: "wait", job_id: jobId(harness, "observed") } },
					{ executionKey, toolCallId, sessionId: harness.session.sessionId },
				));
				const code = `return await tools.bash_job({ action: "wait", job_id: ${JSON.stringify(jobId(harness, "collected"))} });`;
				return toolTurn(fauxToolCall("codemode", { code }));
			},
			(context) => {
				modelNotices = notices(context.messages);
				return fauxAssistantMessage("Results handled");
			},
		]);

		await harness.session.prompt("Read the collected job through Codemode");
		await harness.session.waitForSettled();
		expect(getMessageText(hostResult)).toBe("host read");
		expect(getMessageText(getToolResult(harness, "codemode"))).toContain("model read");
		expect(modelNotices).toEqual([expect.stringContaining("host read")]);
		expect(harness.faux.state.callCount).toBe(3);
	});

	it.each(["bash_job", "codemode"] as const)(
		"keeps the original guarded report after a %s collection guard fails",
		async (collector) => {
			const harness = await setup(["guarded"], {
				initialActiveToolNames: ["bash", "bash_job", "codemode"],
				extensionFactories: [
					createCodemodeExtension(),
					(pi) => {
						pi.on("tool_result", (event) => {
							if (event.toolName === "bash") return { content: [{ type: "text", text: "safe guarded output" }] };
							if (event.toolName === "bash_job") throw new Error("private collector diagnostic");
						});
					},
				],
			});
			let decision: readonly unknown[] = [];
			harness.setResponses([
				toolTurn(launch("guarded")),
				async () => {
					await finish(harness, "guarded", "raw secret output");
					const args = { action: "wait", job_id: jobId(harness, "guarded") };
					return toolTurn(
						collector === "bash_job"
							? fauxToolCall(collector, args)
							: fauxToolCall(collector, {
									code: `return await tools.bash_job(${JSON.stringify(args)});`,
								}),
					);
				},
				(context) => {
					decision = context.messages;
					return fauxAssistantMessage("Observed the guarded output");
				},
			]);
			await harness.session.prompt("Collect a guarded job");
			await harness.session.waitForSettled();
			const result = getToolResult(harness, collector);
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toContain(
				"The Bash job result was withheld because an extension tool_result handler failed.",
			);
			expect(notices(decision)).toEqual([expect.stringContaining("safe guarded output")]);
			expect(decision.map(getMessageText).join("\n")).not.toMatch(/raw secret output|private collector diagnostic/);
			expect(harness.faux.state.callCount).toBe(3);
		},
	);

	it("does not report a direct collection twice when a late abort still commits its tool result", async () => {
		const guarding = Promise.withResolvers<void>();
		const releaseGuard = Promise.withResolvers<void>();
		const harness = await setup(["earlier"], {
			extensionFactories: [
				(pi) => {
					pi.on("tool_result", async (event) => {
						if (event.toolName !== "bash_job") return;
						guarding.resolve();
						await releaseGuard.promise;
					});
				},
			],
		});
		harness.setResponses([toolTurn(launch("earlier")), fauxAssistantMessage("Job started")]);
		await harness.session.prompt("Launch earlier work");
		harness.setResponses([
			async () => {
				await finish(harness, "earlier", "collected despite abort");
				return toolTurn(fauxToolCall("bash_job", { action: "wait", job_id: jobId(harness, "earlier") }));
			},
			fauxAssistantMessage("Do not continue the aborted turn"),
		]);
		const collecting = harness.session.prompt("Wait for the job");
		await guarding.promise;
		const abort = harness.session.abort();
		releaseGuard.resolve();
		await Promise.all([abort, collecting]);
		expect(getMessageText(getToolResult(harness, "bash_job"))).toBe("collected despite abort");

		let decision: readonly unknown[] = [];
		harness.setResponses([
			(context) => {
				decision = context.messages;
				return fauxAssistantMessage("Continue after abort");
			},
		]);
		await harness.session.prompt("Next prompt after abort");
		await harness.session.waitForSettled();
		expect(decision.map(getMessageText)).toContain("collected despite abort");
		expect(notices(decision)).toEqual([]);
	});

	it("keeps an unread result through compaction of the same conversation", async () => {
		const compacting = Promise.withResolvers<void>();
		const releaseCompaction = Promise.withResolvers<void>();
		const harness = await setup(["compacted"], {
			settings: { compaction: { keepRecentTokens: 1, enabled: false } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation }) => {
						compacting.resolve();
						await releaseCompaction.promise;
						return {
							compaction: {
								summary: "Compacted conversation",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		let decision: readonly unknown[] = [];
		harness.setResponses([
			fauxAssistantMessage("Past turn"),
			toolTurn(launch("compacted")),
			fauxAssistantMessage("Started"),
			(context) => {
				decision = context.messages;
				return fauxAssistantMessage("Saw the result after compaction");
			},
		]);
		await harness.session.prompt("Past work");
		await harness.session.prompt("Start the job");
		const compaction = harness.session.compact();
		try {
			await compacting.promise;
			await finish(harness, "compacted", "result during compaction");
			expect(harness.faux.state.callCount).toBe(3);
		} finally {
			releaseCompaction.resolve();
			await compaction;
		}
		await harness.session.waitForSettled();
		expect(decision.map(getMessageText)).toContainEqual(expect.stringContaining("Compacted conversation"));
		expect(notices(decision)).toEqual([expect.stringContaining("result during compaction")]);
		expect(harness.faux.state.callCount).toBe(4);
	});

	it.each(["branch", "reload", "dispose", "prompt", "abort"] as const)(
		"rechecks a waiting idle wake when %s wins during authentication",
		async (winner) => {
			const harness = await setup(["finished"]);
			let decision: readonly unknown[] = [];
			harness.setResponses([
				toolTurn(launch("finished")),
				fauxAssistantMessage("Started"),
				(context) => {
					decision = context.messages;
					return fauxAssistantMessage("New user decision");
				},
			]);
			await harness.session.prompt("Start the job");
			const auth = holdNextAuth(harness);
			const id = jobId(harness, "finished");
			try {
				await finish(harness, "finished", "original result");
				const signal = await auth.started;
				if (winner === "branch") await harness.session.navigateTree({ rootSummary: "New branch" });
				if (winner === "reload") await reloadWithFauxTransport(harness);
				if (winner === "abort") await harness.session.abort();
				if (winner === "dispose") harness.session.dispose();
				if (winner === "prompt") await harness.session.prompt("User won the race");
				await harness.session.waitForSettled();
				expect(signal?.aborted).toBe(true);
			} finally {
				await auth.release();
			}
			await harness.session.waitForSettled();
			expect(harness.faux.state.callCount).toBe(winner === "prompt" ? 3 : 2);
			if (winner === "dispose") {
				expect(harness.session.bashJobs.rows()).toEqual([]);
				return;
			}
			if (winner !== "prompt") await harness.session.prompt("New user input");
			const expected = winner === "prompt" || winner === "abort" ? [expect.stringContaining("original result")] : [];
			expect(notices(decision)).toEqual(expected);
			expect(harness.faux.state.callCount).toBe(3);
			const result = await harness.session.bashJobs.collect({ action: "wait", job_id: id }, undefined);
			expect(getMessageText(result)).toBe("original result");
		},
	);

	it("delivers a new-runtime result while an outgoing wake still waits on authentication", async () => {
		const harness = await setup(["old", "new"]);
		harness.setResponses([toolTurn(launch("old")), fauxAssistantMessage("Old job started")]);
		await harness.session.prompt("Launch on old runtime");
		const auth = holdNextAuth(harness);
		let delivered: string[] = [];
		try {
			await finish(harness, "old", "outgoing result");
			const signal = await auth.started;
			await reloadWithFauxTransport(harness);
			expect(signal?.aborted).toBe(true);
			harness.appendResponses([
				toolTurn(launch("new")),
				async () => {
					await finish(harness, "new", "new runtime result");
					return fauxAssistantMessage("New turn ends");
				},
				(context) => {
					delivered = notices(context.messages);
					return fauxAssistantMessage("Handled the new result");
				},
			]);
			await harness.session.prompt("Launch after reload");
			await harness.session.waitForSettled();
			expect(harness.session.agent.state.errorMessage).toBeUndefined();
			expect(harness.session.bashJobs.rows()).toMatchObject([
				{ command: "old", status: { kind: "exited" } },
				{ command: "new", status: { kind: "exited" } },
			]);
			expect(delivered).toEqual([expect.stringContaining("new runtime result")]);
			expect(harness.faux.state.callCount).toBe(5);
		} finally {
			await auth.release();
		}
	});

	it.each(["idle wake", "scheduled recovery"] as const)(
		"delivers an earlier job that settles during a later terminal provider error through %s",
		async (path) => {
			const untilRecovery = 1000;
			if (path === "scheduled recovery") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const harness = await setup(["earlier"], {
				settings: { retry: { enabled: false } },
				extensionFactories: [
					(pi) => {
						pi.on("agent_before_settle", (event) => {
							if (event.outcome !== "error" || path !== "scheduled recovery") return;
							const failed = event.context.contextEntries.at(-1)?.sourceEntry;
							if (!failed) throw new Error("Missing failed response");
							return {
								recovery: {
									kind: "wait",
									failedEntryId: failed.id,
									resumeAt: Date.now() + untilRecovery,
									compact: false,
								},
							};
						});
					},
				],
			});
			let delivered: string[] = [];
			let sawFailedResponse = false;
			harness.setResponses([
				toolTurn(launch("earlier")),
				fauxAssistantMessage("Job started"),
				async () => {
					await finish(harness, "earlier", "earlier result");
					return fauxAssistantMessage("", { stopReason: "error", errorMessage: "Terminal provider failure" });
				},
				(context) => {
					delivered = notices(context.messages);
					sawFailedResponse = context.messages.some(
						(message) => message.role === "assistant" && message.stopReason === "error",
					);
					return fauxAssistantMessage("Saw the result after the failure");
				},
			]);
			await harness.session.prompt("Launch earlier work");
			await harness.session.prompt("Later run that fails");
			await harness.session.waitForSettled();
			if (path === "scheduled recovery") {
				expect(harness.faux.state.callCount).toBe(3);
				await vi.advanceTimersByTimeAsync(untilRecovery);
				await harness.session.waitForSettled();
				expect(sawFailedResponse).toBe(false);
			}
			expect(delivered).toEqual([expect.stringContaining("earlier result")]);
			expect(harness.faux.state.callCount).toBe(4);
		},
	);

	it("does not retry a wake whose request setup failed, and preserves the unread result", async () => {
		const harness = await setup(["waiting"], { settings: { retry: { enabled: false } } });
		let delivered: string[] = [];
		harness.setResponses([
			toolTurn(launch("waiting")),
			fauxAssistantMessage("Job started"),
			(context) => {
				delivered = notices(context.messages);
				return fauxAssistantMessage("Saw the preserved result");
			},
		]);
		await harness.session.prompt("Start a job");
		const prepareRequest = harness.session.agent.prepareRequest;
		let wakeAttempts = 0;
		harness.session.agent.prepareRequest = (...args) => {
			if (++wakeAttempts === 1) throw new Error("Wake request setup failed");
			return prepareRequest?.(...args);
		};
		await finish(harness, "waiting", "preserved after failed wake");
		await harness.session.waitForSettled();
		expect(wakeAttempts).toBe(1);
		expect(harness.faux.state.callCount).toBe(2);
		await harness.session.prompt("A natural next request");
		expect(delivered).toEqual([expect.stringContaining("preserved after failed wake")]);
		expect(harness.faux.state.callCount).toBe(3);
	});
});
