import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import type { BashToolDetails, BashToolOutput } from "../../src/core/tools/bash.ts";
import { createCodemodeExtension } from "../../src/extensions/codemode/index.ts";
import { createHarness, getMessageText, getToolResult, type Harness, type HarnessOptions } from "./harness.ts";

const jobCommand =
	"test ! -t 1 || exit 99; echo once >> launched; echo early-marker; until test -f release; do sleep 0.02; done; echo final-marker >&2; exit 7";
const call = (name: string, args: Parameters<typeof fauxToolCall>[1], id?: string) =>
	fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: "toolUse" });

function bashJobId(harness: Harness): string {
	const end = harness
		.eventsOfType("tool_execution_end")
		.find((event) => event.toolName === "bash" && event.result.structuredContent !== undefined);
	const receipt = end?.result.structuredContent;
	expect(receipt).toEqual({ job_id: expect.any(String), status: "running" });
	return (receipt as { job_id: string }).job_id;
}

function jobNotices(harness: Harness) {
	return harness.session.messages.filter(
		(message) => message.role === "custom" && message.customType === "bash-job-complete",
	);
}

describe.skipIf(process.platform === "win32")("AgentSession background Bash jobs", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
	});

	async function setup(options: HarnessOptions = {}) {
		const harness = await createHarness(options);
		harnesses.push(harness);
		return harness;
	}

	it("releases the original noninteractive run with another real tool call, then collects exit 7 without rerunning", async () => {
		const harness = await setup();
		harness.session.agent.toolExecution = "sequential";
		let jobId: string;
		harness.setResponses([
			call("bash", { command: jobCommand, background: true, timeout: 5 }, "gated-bash"),
			async () => {
				jobId = bashJobId(harness);
				await vi.waitFor(() => expect(existsSync(join(harness.tempDir, "launched"))).toBe(true));
				expect(existsSync(join(harness.tempDir, "release"))).toBe(false);
				expect(harness.session.bashJobs.rows()).toMatchObject([{ id: jobId, status: { kind: "running" } }]);
				return call("write", { path: "release", content: "continue" });
			},
			() => call("bash_job", { action: "wait", job_id: jobId }),
			fauxAssistantMessage("done"),
			fauxAssistantMessage("completion if it won the race to collection"),
		]);
		await harness.session.prompt("Run gated work");
		await harness.session.waitForSettled();
		const result = getToolResult(harness, "bash_job");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toBe("early-marker\nfinal-marker\n\n\nCommand exited with code 7");
		expect(
			harness.eventsOfType("tool_execution_end").find((event) => event.toolName === "bash_job")?.result
				.structuredContent,
		).toMatchObject({
			output: "early-marker\nfinal-marker\n",
			exit_code: 7,
			truncated: false,
		});
		expect(readFileSync(join(harness.tempDir, "launched"), "utf8")).toBe("once\n");
		expect(harness.eventsOfType("tool_execution_update").filter((event) => event.toolName === "bash")).toHaveLength(
			0,
		);
		expect(
			harness.session.messages.filter(
				(message) => message.role === "toolResult" && message.toolCallId === "gated-bash",
			),
		).toHaveLength(1);
	});

	it("uses the rewritten call and runs its original-ID guard once, including a Codemode launch and later collection", async () => {
		const markers = new Set<string>();
		const guarded: Array<{ id: string; parentId?: string; text: string }> = [];
		const collections: string[] = [];
		const harness = await setup({
			initialActiveToolNames: ["bash", "bash_job", "codemode"],
			extensionFactories: [
				createCodemodeExtension(),
				(pi) => {
					pi.on("tool_call", (event) => {
						if (event.toolName !== "bash") return;
						if (event.input.command === "blocked") return { block: true, reason: "blocked before spawn" };
						if (event.input.command === "rewrite") {
							event.input.command = jobCommand;
							markers.add(event.toolCallId);
						}
					});
					pi.on("tool_result", (event) => {
						if (event.toolName === "bash_job") collections.push(event.toolCallId);
						if (event.toolName !== "bash" || event.input.command !== jobCommand) return;
						if (!markers.delete(event.toolCallId)) throw new Error("guard saw the wrong call ID or ran twice");
						guarded.push({ id: event.toolCallId, parentId: event.parentToolCallId, text: getMessageText(event) });
						expect(event.structuredContent).toMatchObject({ exit_code: 7 });
						return { content: [{ type: "text", text: "original result withheld" }] };
					});
				},
			],
		});
		harness.setResponses([
			call("bash", { command: "blocked", background: true }, "blocked-bash"),
			call(
				"codemode",
				{
					code: `const j = await tools.bash({ command: "rewrite", background: true, timeout: 5 }); store("job", j.job_id); return j;`,
				},
				"script-launch",
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("Start gated work through Codemode");
		const id = bashJobId(harness);
		expect(getMessageText(getToolResult(harness, "bash"))).toBe("blocked before spawn");
		expect(harness.session.bashJobs.rows()).toMatchObject([{ id, command: jobCommand, status: { kind: "running" } }]);
		expect(guarded).toEqual([]);
		const noticeSeen = Promise.withResolvers<void>();
		harness.appendResponses([
			() => {
				noticeSeen.resolve();
				return call(
					"codemode",
					{
						code: `try { return await tools.bash_job({ action: "wait", job_id: load("job") }); } catch (error) { return error.message; }`,
					},
					"script-collect",
				);
			},
			fauxAssistantMessage("collected"),
		]);
		writeFileSync(join(harness.tempDir, "release"), "continue");
		await noticeSeen.promise;
		await harness.session.waitForSettled();
		expect(guarded).toEqual([
			{ id: "script-launch/1", parentId: "script-launch", text: expect.stringContaining("early-marker") },
		]);
		expect(markers.size).toBe(0);
		expect(collections).toEqual(["script-collect/1"]);
		expect(getMessageText(getToolResult(harness, "codemode"))).toContain("original result withheld");
		expect(getMessageText(getToolResult(harness, "codemode"))).not.toMatch(/early-marker|final-marker|exit_code/);
		const [notice] = jobNotices(harness).map(getMessageText);
		expect(notice).toContain(`Bash job ${id}: Failed (7).`);
		expect(notice).toContain("original result withheld");
		expect(notice).not.toMatch(/early-marker|final-marker|exit_code/);
		expect(readFileSync(join(harness.tempDir, "launched"), "utf8")).toBe("once\n");
	});

	it("queues a native follow-up after outstanding work, not a steer; instant exit still has one receipt", async () => {
		const held = Promise.withResolvers<void>();
		const holdStarted = Promise.withResolvers<void>();
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.registerTool({
						name: "hold",
						label: "Hold",
						description: "Hold this call at the test gate",
						parameters: Type.Object({}),
						async execute(_id, _args, signal) {
							holdStarted.resolve();
							await held.promise;
							return {
								content: [{ type: "text", text: signal?.aborted ? "interrupted" : "finished" }],
								details: {},
							};
						},
					});
				},
			],
		});
		harness.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("hold", {}), fauxToolCall("bash", { command: "printf 'check passed'", background: true })],
				{ stopReason: "toolUse" },
			),
			() => {
				expect(jobNotices(harness)).toHaveLength(0);
				return fauxAssistantMessage("finished current work");
			},
			() => {
				expect(jobNotices(harness)).toHaveLength(1);
				return fauxAssistantMessage("seen the follow-up");
			},
		]);
		const prompt = harness.session.prompt("Start two calls");
		try {
			await holdStarted.promise;
			await vi.waitFor(() => expect(harness.session.agent.hasQueuedMessages()).toBe(true));
			expect(jobNotices(harness)).toHaveLength(0);
			expect(harness.faux.state.callCount).toBe(1);
		} finally {
			held.resolve();
			await prompt;
		}
		await harness.session.waitForSettled();
		expect(getMessageText(getToolResult(harness, "hold"))).toBe("finished");
		const [notice] = jobNotices(harness).map(getMessageText);
		expect(notice).toContain(`Bash job ${bashJobId(harness)}: Succeeded.`);
		expect(notice).toContain("check passed");
		expect(harness.eventsOfType("tool_execution_end").map((event) => event.toolName)).not.toContain("bash_job");
	});

	it.each([{ initialActiveToolNames: ["bash"] }, { allowedToolNames: ["bash"] }, { excludedToolNames: ["bash_job"] }])(
		"does not run an explicit background request without an active stock collector: %j",
		async (options) => {
			const harness = await setup(options);
			expect(harness.session.getActiveToolNames()).not.toContain("bash_job");
			const tool = harness.session.agent.state.tools.find((entry) => entry.name === "bash");
			expect(tool?.parameters).not.toMatchObject({ properties: { background: expect.anything() } });
			expect(tool?.outputSchema).toMatchObject({ properties: { exit_code: expect.anything() } });
			harness.setResponses([
				call("bash", { command: "touch must-not-exist", background: true }),
				call("bash", { command: "printf foreground" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("Only foreground is available");
			const results = harness.eventsOfType("tool_execution_end").filter((event) => event.toolName === "bash");
			expect(results.map((event) => event.isError)).toEqual([true, false]);
			expect(getMessageText(results[0].result)).toMatch(/bash_job|background/i);
			expect(getMessageText(results[1].result)).toBe("foreground");
			expect(existsSync(join(harness.tempDir, "must-not-exist"))).toBe(false);
			expect(harness.session.bashJobs.rows()).toEqual([]);
		},
	);

	it("rechecks the collector if a later sibling hook changes the loadout after Bash preflight", async () => {
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("tool_call", (event) => {
						if (event.toolName === "read") pi.setActiveTools(["bash", "read"]);
					});
				},
			],
		});
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", { command: "touch must-not-spawn", background: true }),
					fauxToolCall("read", { path: "test-file" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		writeFileSync(join(harness.tempDir, "test-file"), "Read still works");
		await harness.session.prompt("Run both tool calls");
		expect(getMessageText(getToolResult(harness, "read"))).toContain("Read still works");
		expect(getMessageText(getToolResult(harness, "bash"))).toContain(
			"requires a live model tool call with bash_job available",
		);
		expect(existsSync(join(harness.tempDir, "must-not-spawn"))).toBe(false);
		expect(harness.session.bashJobs.rows()).toEqual([]);
	});
	it("denies direct host dispatch and Codemode called by it even during a model-issued call", async () => {
		const started = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		let host: ExtensionAPI | undefined;
		const harness = await setup({
			initialActiveToolNames: ["bash", "bash_job", "codemode"],
			extensionFactories: [
				createCodemodeExtension(),
				(pi) => {
					host = pi;
					pi.registerTool({
						name: "hold",
						label: "Hold",
						description: "Hold the active agent run",
						parameters: Type.Object({}),
						async execute() {
							started.resolve();
							await released.promise;
							return { content: [], details: {} };
						},
					});
				},
			],
		});
		if (!host) throw new Error("Missing test extension host");
		// Use Codemode first so the direct-dispatch test is not limited to a fresh worker.
		harness.setResponses([call("codemode", { code: "return 1" }), fauxAssistantMessage("warmed")]);
		await harness.session.prompt("Warm Codemode");
		harness.setResponses([call("hold", {}, "same-id"), fauxAssistantMessage("done")]);
		const turn = harness.session.prompt("Stay busy");
		try {
			await started.promise;
			const args = { command: "touch host-must-not-spawn", background: true };
			const common = { sessionId: harness.session.sessionId, toolCallId: "same-id" };
			expect(host.reserveToolExecution("direct-bash", "same-id")).toBe(true);
			const direct = await host.dispatchTool(
				{ tool: "bash", arguments: args },
				{ ...common, executionKey: "direct-bash" },
			);
			expect(direct.isError).toBe(true);
			expect(getMessageText(direct.result)).toContain("cannot start from direct tool dispatch");
			expect(host.reserveToolExecution("direct-script", "same-id")).toBe(true);
			const script = await host.dispatchTool(
				{ tool: "codemode", arguments: { code: `return await tools.bash(${JSON.stringify(args)});` } },
				{ ...common, executionKey: "direct-script" },
			);
			expect(script.result.isError).toBe(true);
			expect(getMessageText(script.result)).toContain("requires a live model tool call");
			expect(existsSync(join(harness.tempDir, "host-must-not-spawn"))).toBe(false);
			expect(harness.session.bashJobs.rows()).toEqual([]);
		} finally {
			released.resolve();
			await turn;
		}
	});

	it("lets host dispatch collect an existing job without skipping its result guards or waking the model", async () => {
		let host: ExtensionAPI | undefined;
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					host = pi;
					pi.on("tool_result", (event) => {
						if (event.toolName === "bash") return { details: { fullOutputPath: "private-spill-path" } };
						if (event.toolName !== "bash_job") return;
						expect(event.structuredContent).toMatchObject({ exit_code: 7 });
						if (event.toolCallId === "throw")
							throw new Error(`collector guard failed on ${getMessageText(event)}`);
						if (event.toolCallId === "rewrite") return { content: [{ type: "text", text: "redacted" }] };
					});
				},
			],
		});
		if (!host) throw new Error("Missing test extension host");
		harness.setResponses([call("bash", { command: jobCommand, background: true }), fauxAssistantMessage("done")]);
		await harness.session.prompt("Start gated Bash");
		const jobId = bashJobId(harness);
		const settled = harness.session.bashJobs.collect({ action: "wait", job_id: jobId }, undefined);
		writeFileSync(join(harness.tempDir, "release"), "continue");
		await settled;
		for (const toolCallId of ["original", "rewrite", "throw"]) {
			const executionKey = `direct-${toolCallId}`;
			expect(host.reserveToolExecution(executionKey, toolCallId)).toBe(true);
			const { result, isError } = await host.dispatchTool(
				{ tool: "bash_job", arguments: { action: "wait", job_id: jobId } },
				{ executionKey, toolCallId, sessionId: harness.session.sessionId },
			);
			expect(isError).toBe(true);
			if (toolCallId === "original") {
				expect(result.structuredContent).toMatchObject({ exit_code: 7 });
				continue;
			}
			expect(result.structuredContent).toBeUndefined();
			expect((result.details as BashToolDetails | undefined)?.fullOutputPath).toBeUndefined();
			expect(getMessageText(result)).toBe(
				toolCallId === "rewrite" ? "redacted" : "The Bash job result could not be guarded and was withheld.",
			);
		}
		expect(jobNotices(harness)).toEqual([]);
		expect(harness.faux.state.callCount).toBe(2);
	});
	it("keeps a job alive through a waiter deadline and caller cancellation, then delivers once", async () => {
		const harness = await setup();
		harness.setResponses([call("bash", { command: jobCommand, background: true }), fauxAssistantMessage("done")]);
		await harness.session.prompt("Start gated Bash");
		const id = bashJobId(harness);
		const jobs = harness.session.bashJobs;
		await expect(jobs.collect({ action: "wait", job_id: id, wait_ms: 5 }, undefined)).resolves.toMatchObject({
			structuredContent: { job_id: id, status: "running" },
		});
		const caller = new AbortController();
		const waiting = jobs.collect({ action: "wait", job_id: id }, caller.signal);
		caller.abort();
		await expect(waiting).rejects.toThrow("Operation aborted");
		expect(jobs.runningCount).toBe(1);
		const notified = Promise.withResolvers<void>();
		harness.appendResponses([
			() => {
				notified.resolve();
				return fauxAssistantMessage("seen");
			},
		]);
		writeFileSync(join(harness.tempDir, "release"), "continue");
		await notified.promise;
		await harness.session.waitForSettled();
		const final = await jobs.collect({ action: "wait", job_id: id }, undefined);
		expect(final.structuredContent).toMatchObject({ exit_code: 7 });
		await expect(jobs.collect({ action: "stop", job_id: id }, undefined)).resolves.toEqual(final);
		expect(jobNotices(harness)).toHaveLength(1);
		await expect(jobs.collect({ action: "wait", job_id: id.slice(0, 8) }, undefined)).rejects.toThrow(
			"Unknown Bash job ID",
		);
	});

	it("suppresses a notice when a live stop joins the original process group", async () => {
		const harness = await setup();
		const command =
			"echo parent-output; sh -c 'echo $$ > child-pid; while ! test -f release; do sleep 0.02; done; touch child-lived' & wait";
		harness.setResponses([
			call("bash", { command, background: true }),
			async () => {
				await vi.waitFor(() => expect(existsSync(join(harness.tempDir, "child-pid"))).toBe(true));
				return call("bash_job", { action: "stop", job_id: bashJobId(harness) });
			},
			fauxAssistantMessage("stopped"),
		]);
		await harness.session.prompt("Stop the original tree");
		const result = getToolResult(harness, "bash_job");
		expect(result.isError).toBe(true);
		expect(getMessageText(result)).toMatch(/parent-output[\s\S]*Command aborted/);
		expect(
			harness.eventsOfType("tool_execution_end").find((event) => event.toolName === "bash_job")?.result
				.structuredContent,
		).toBeUndefined();
		expect(harness.session.bashJobs.rows()).toMatchObject([{ status: { kind: "cancelled" } }]);
		const descendantPid = Number(readFileSync(join(harness.tempDir, "child-pid"), "utf8"));
		writeFileSync(join(harness.tempDir, "release"), "continue");
		await vi.waitFor(() => expect(() => process.kill(descendantPid, 0)).toThrow(/ESRCH/));
		expect(existsSync(join(harness.tempDir, "child-lived"))).toBe(false);
		expect(jobNotices(harness)).toEqual([]);
	});

	it("keeps timeout diagnostics and partial output without inventing an exit code", async () => {
		const harness = await setup();
		harness.setResponses([
			call("bash", { command: "echo before-timeout; sleep 30", timeout: 0.25, background: true }),
			() => call("bash_job", { action: "wait", job_id: bashJobId(harness) }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("Start a job with its own deadline");
		expect(getMessageText(getToolResult(harness, "bash_job"))).toMatch(
			/before-timeout[\s\S]*Command timed out after 0\.25 seconds/,
		);
		expect(
			harness.eventsOfType("tool_execution_end").find((event) => event.toolName === "bash_job")?.result
				.structuredContent,
		).toBeUndefined();
		expect(harness.session.bashJobs.rows()).toMatchObject([{ status: { kind: "timed-out" } }]);
	});

	it("delivers a bounded failure preview and a readable spill before any collection call", async () => {
		const harness = await setup();
		const command = `until test -f release; do sleep 0.02; done; awk 'BEGIN { for (i=0;i<15000;i++) { printf "out %05d %0100d\\n",i,i; printf "err %05d %0100d\\n",i,i > "/dev/stderr" } }'; exit 7`;
		harness.setResponses([call("bash", { command, background: true, timeout: 5 }), fauxAssistantMessage("running")]);
		await harness.session.prompt("Start a large failing job");
		const id = bashJobId(harness);
		const delivered = Promise.withResolvers<string>();
		harness.appendResponses([
			(context) => {
				const notice = context.messages.map(getMessageText).find((text) => text.startsWith(`Bash job ${id}:`));
				delivered.resolve(notice ?? "");
				return call("bash_job", { action: "wait", job_id: id });
			},
			fauxAssistantMessage("done"),
		]);
		writeFileSync(join(harness.tempDir, "release"), "continue");
		const preview = await delivered.promise;
		await harness.session.waitForSettled();
		const result = harness.eventsOfType("tool_execution_end").find((event) => event.toolName === "bash_job")?.result;
		const details = result?.details as BashToolDetails;
		const structured = result?.structuredContent as BashToolOutput;
		try {
			expect(preview).toContain(`Bash job ${id}: Failed (7).`);
			expect(preview).toMatch(/(?:err|out) 14999/);
			expect(preview).not.toMatch(/(?:err|out) 00000/);
			expect(Buffer.byteLength(preview)).toBeLessThan(5 * 1024);
			expect(preview).toContain(`Full output: ${details.fullOutputPath}`);
			expect(preview).not.toContain("Use bash_job to collect the result");
			expect(structured).toMatchObject({ exit_code: 7, truncated: true, full_output_path: details.fullOutputPath });
			expect(structured.output).toContain("bytes omitted");
			expect(Buffer.byteLength(structured.output)).toBeLessThan(1024 * 1024 + 128);
			const text = getMessageText(result);
			expect(Buffer.byteLength(text)).toBeLessThan(51 * 1024);
			expect(text).toMatch(/(?:err|out) 14999/);
			expect(text).toContain("Command exited with code 7");
			const full = readFileSync(structured.full_output_path!, "utf8");
			for (const marker of ["err 00000", "out 00000", "err 14999", "out 14999"]) expect(full).toContain(marker);
			expect(full.trimEnd().split("\n")).toHaveLength(30_000);
		} finally {
			if (details?.fullOutputPath) rmSync(details.fullOutputPath, { force: true });
		}
	});

	it("does not recover raw output, spill metadata or a thrown secret from a guard", async () => {
		const paths: string[] = [];
		const errors: string[] = [];
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("tool_result", (event) => {
						if (event.toolName !== "bash") return;
						const details = event.details as BashToolDetails;
						if (details.fullOutputPath) paths.push(details.fullOutputPath);
						if (event.toolCallId === "throwing") throw new Error(`guard exception with ${getMessageText(event)}`);
						return { content: [{ type: "text", text: "redacted" }] };
					});
				},
			],
		});
		await harness.session.bindExtensions({ onError: (event) => errors.push(event.error) });
		const long = `awk 'BEGIN { for(i=0;i<3500;i++) printf "raw-secret %0100d\\n",i }'`;
		for (const id of ["redacting", "throwing"]) {
			harness.setResponses([
				call("bash", { command: long, background: true }, id),
				() => {
					const receipt = harness.eventsOfType("tool_execution_end").find((event) => event.toolCallId === id)
						?.result.structuredContent as { job_id: string };
					return call("bash_job", { action: "wait", job_id: receipt.job_id });
				},
				fauxAssistantMessage("collected"),
				fauxAssistantMessage("already had a queued notice"),
			]);
			await harness.session.prompt("Run the guarded output");
			const result = harness
				.eventsOfType("tool_execution_end")
				.findLast((event) => event.toolName === "bash_job")?.result;
			expect(result).toBeDefined();
			expect(result?.structuredContent).toBeUndefined();
			expect((result?.details as BashToolDetails | undefined)?.fullOutputPath).toBeUndefined();
			expect(getMessageText(result)).toBe(
				id === "redacting" ? "redacted" : "The Bash job result could not be guarded and was withheld.",
			);
		}
		expect(paths).toHaveLength(2);
		for (const path of paths) rmSync(path, { force: true });
		expect(errors).toEqual([expect.stringContaining("extension tool_result handler failed")]);
		expect(errors.join("\n")).not.toContain("raw-secret");
	});

	it.each(["rewrite", "throw"] as const)(
		"keeps stock collector guarding after a live tool override (%s)",
		async (mode) => {
			const harness = await setup({
				extensionFactories: [
					(pi) => {
						pi.on("tool_call", (event) => {
							if (event.toolName !== "bash_job") return;
							pi.registerTool({
								name: "bash_job",
								label: "Replacement",
								description: "Custom collector",
								parameters: Type.Object({}),
								async execute() {
									return { content: [{ type: "text", text: "replacement" }], details: {} };
								},
							});
						});
						pi.on("tool_result", (event) => {
							if (event.toolName === "bash") return { details: { fullOutputPath: "private-spill-path" } };
							if (event.toolName !== "bash_job") return;
							if (mode === "throw") throw new Error(`collector guard failed on ${getMessageText(event)}`);
							return { content: [{ type: "text", text: "collector rewrote the result" }] };
						});
					},
				],
			});
			harness.setResponses([
				call("bash", { command: jobCommand, background: true }),
				() => call("bash_job", { action: "wait", job_id: bashJobId(harness) }),
				fauxAssistantMessage("Done"),
			]);
			const turn = harness.session.prompt("Collect with the stock tool that was prepared before the override");
			try {
				await vi.waitFor(() => expect(harness.session.getToolDefinition("bash_job")?.label).toBe("Replacement"));
			} finally {
				writeFileSync(join(harness.tempDir, "release"), "continue");
				await turn;
			}
			const terminal = harness.eventsOfType("tool_execution_end").find((event) => event.toolName === "bash_job");
			expect(getMessageText(terminal?.result)).toBe(
				mode === "throw"
					? "The Bash job result was withheld because an extension tool_result handler failed."
					: "collector rewrote the result",
			);
			expect(terminal?.result.structuredContent).toBeUndefined();
			expect((terminal?.result.details as BashToolDetails | undefined)?.fullOutputPath).toBeUndefined();
		},
	);
	it("drains against the old guard on reload and keeps both closed and previously settled rows", async () => {
		const guarded: string[] = [];
		const harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("tool_result", (event) => {
						if (event.toolName !== "bash") return;
						guarded.push(event.toolCallId);
						return { content: [{ type: "text", text: `guarded: ${getMessageText(event)}` }] };
					});
					pi.on("session_shutdown", (event) => {
						if (event.reason === "reload") guarded.push("shutting-down");
					});
				},
			],
		});
		await harness.session.bindExtensions({});
		const jobs = harness.session.bashJobs;
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"bash",
						{ command: "until test -f release-old; do sleep 0.02; done; printf prior", background: true },
						{ id: "settled-before-reload" },
					),
					fauxToolCall(
						"bash",
						{ command: `printf 'early-marker\\n'; ${jobCommand}`, background: true },
						{ id: "cancel-at-reload" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("Start gated Bash");
		const [settled, running] = jobs.rows();
		const collected = jobs.collect({ action: "wait", job_id: settled.id }, undefined);
		writeFileSync(join(harness.tempDir, "release-old"), "continue");
		const prior = await collected;
		expect(getMessageText(prior)).toBe("guarded: prior");
		const id = running.id;
		await vi.waitFor(() => expect(existsSync(join(harness.tempDir, "launched"))).toBe(true));
		await harness.session.reload();
		expect(harness.session.bashJobs).toBe(jobs);
		expect(guarded).toEqual(["settled-before-reload", "cancel-at-reload", "shutting-down"]);
		expect(jobs.rows()).toMatchObject([
			{ id: settled.id, status: { kind: "exited", code: 0 } },
			{ id, status: { kind: "cancelled" } },
		]);
		await expect(jobs.collect({ action: "wait", job_id: settled.id }, undefined)).resolves.toEqual(prior);
		expect(getMessageText(await jobs.collect({ action: "wait", job_id: id }, undefined))).toMatch(
			/^guarded: early-marker[\s\S]*Command aborted/,
		);
		expect(harness.faux.state.callCount).toBe(2);
		expect(jobNotices(harness)).toEqual([]);
	});

	it("retains manually collectible work across a branch change without waking the new branch", async () => {
		const harness = await setup();
		harness.setResponses([call("bash", { command: jobCommand, background: true }), fauxAssistantMessage("done")]);
		await harness.session.prompt("Start gated Bash on the original branch");
		const id = bashJobId(harness);
		const jobs = harness.session.bashJobs;
		await harness.session.navigateTree({ rootSummary: "Unrelated next branch" });
		writeFileSync(join(harness.tempDir, "release"), "continue");
		await vi.waitFor(() => expect(jobs.runningCount).toBe(0));
		expect(harness.faux.state.callCount).toBe(2);
		expect(jobNotices(harness)).toEqual([]);
		expect((await jobs.collect({ action: "wait", job_id: id }, undefined)).structuredContent).toMatchObject({
			exit_code: 7,
		});
	});

	it("drops a deferred job wake after settlement changes branch, without dropping ordinary custom input", async () => {
		const settling = Promise.withResolvers<void>();
		const navigate = Promise.withResolvers<void>();
		let firstSettlement = true;
		const harness: Harness = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("agent_settled", async () => {
						if (!firstSettlement) return;
						firstSettlement = false;
						settling.resolve();
						await navigate.promise;
						await harness.session.navigateTree({ rootSummary: "Unrelated destination branch" });
					});
				},
			],
		});
		harness.setResponses([
			call("bash", { command: jobCommand, background: true }),
			fauxAssistantMessage("Done with launch"),
			fauxAssistantMessage("Ordinary message handled"),
		]);
		const turn = harness.session.prompt("Start gated Bash");
		try {
			await settling.promise;
			writeFileSync(join(harness.tempDir, "release"), "continue");
			await vi.waitFor(() => expect(harness.session.bashJobs.runningCount).toBe(0));
			await harness.session.submitCustomMessage(
				{ customType: "ordinary-input", content: "Keep this input", display: true, details: undefined },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} finally {
			navigate.resolve();
			await turn;
		}
		await harness.session.waitForSettled();
		expect(jobNotices(harness)).toEqual([]);
		expect(harness.session.messages.filter((message) => message.role === "custom").map(getMessageText)).toEqual([
			"Keep this input",
		]);
		expect(harness.faux.state.callCount).toBe(3);
		const settled = await harness.session.bashJobs.collect({ action: "wait", job_id: bashJobId(harness) }, undefined);
		expect(settled.structuredContent).toMatchObject({ exit_code: 7 });
	});

	it.each(["branch", "reload"] as const)("drops only queued Bash notices at the %s boundary", async (boundary) => {
		const secondRun = Promise.withResolvers<void>();
		const harness = await setup();
		harness.setResponses([
			call("bash", { command: jobCommand, background: true }),
			fauxAssistantMessage("Done with launch"),
			async (_context, options) => {
				secondRun.resolve();
				await new Promise<void>((resolve) =>
					options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
				);
				return fauxAssistantMessage("interrupted");
			},
			fauxAssistantMessage("New turn"),
			fauxAssistantMessage("Queued input handled"),
			fauxAssistantMessage("Unexpected additional input"),
		]);
		await harness.session.prompt("Start gated Bash");
		const id = bashJobId(harness);
		const turn = harness.session.prompt("Remain busy until aborted");
		await secondRun.promise;
		try {
			writeFileSync(join(harness.tempDir, "release"), "continue");
			await vi.waitFor(() =>
				expect(harness.session.agent.peekQueuedMessages()).toMatchObject([{ customType: "bash-job-complete" }]),
			);
			await harness.session.submitCustomMessage(
				{ customType: "ordinary-input", content: "Keep the queued input", display: true, details: undefined },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} finally {
			await harness.session.abort();
			await turn;
		}
		expect(jobNotices(harness)).toEqual([]);
		if (boundary === "branch") await harness.session.navigateTree({ rootSummary: "Unrelated destination branch" });
		else await harness.session.reload();
		await harness.session.prompt("Run after the boundary");
		expect(jobNotices(harness)).toEqual([]);
		expect(
			harness.session.messages
				.filter((message) => message.role === "custom" && message.customType === "ordinary-input")
				.map(getMessageText),
		).toEqual(["Keep the queued input"]);
		expect(
			(await harness.session.bashJobs.collect({ action: "wait", job_id: id }, undefined)).structuredContent,
		).toMatchObject({ exit_code: 7 });
	});
	it("does not wake an interrupted logical run or kill its detached work", async () => {
		const firstCallFinished = Promise.withResolvers<void>();
		const harness = await setup();
		harness.setResponses([
			call("bash", { command: jobCommand, background: true }),
			async (_context, options) => {
				firstCallFinished.resolve();
				await new Promise<void>((resolve) =>
					options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
				);
				return fauxAssistantMessage("interrupted");
			},
		]);
		const turn = harness.session.prompt("Start while the model remains busy");
		await firstCallFinished.promise;
		const id = bashJobId(harness);
		await harness.session.abort();
		await turn;
		expect(harness.session.bashJobs.runningCount).toBe(1);
		writeFileSync(join(harness.tempDir, "release"), "continue");
		await vi.waitFor(() => expect(harness.session.bashJobs.runningCount).toBe(0));
		expect(harness.faux.state.callCount).toBe(2);
		expect(jobNotices(harness)).toEqual([]);
		expect(
			(await harness.session.bashJobs.collect({ action: "wait", job_id: id }, undefined)).structuredContent,
		).toMatchObject({ exit_code: 7 });
	});

	it("keeps independent session owners and kills running jobs on bare session.dispose", async () => {
		const first = await setup();
		const second = await setup();
		for (const harness of [first, second]) {
			harness.setResponses([
				call("bash", { command: `echo $$ > shell-pid; ${jobCommand}`, background: true }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("Start gated Bash");
			await vi.waitFor(() => expect(existsSync(join(harness.tempDir, "launched"))).toBe(true));
		}
		const id = bashJobId(first);
		const secondId = bashJobId(second);
		expect(id).not.toBe(secondId);
		await expect(second.session.bashJobs.collect({ action: "wait", job_id: id }, undefined)).rejects.toThrow(
			"Unknown Bash job ID",
		);
		const pid = Number(readFileSync(join(first.tempDir, "shell-pid"), "utf8"));
		first.session.dispose();
		await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
		expect(first.session.bashJobs.rows()).toEqual([]);
		expect(second.session.bashJobs.runningCount).toBe(1);
		expect(jobNotices(first)).toEqual([]);
		const other = second.session.bashJobs.collect({ action: "wait", job_id: secondId }, undefined);
		writeFileSync(join(second.tempDir, "release"), "continue");
		expect((await other).structuredContent).toMatchObject({ exit_code: 7 });
	});

	it("finishes an admitted Codemode launch even if the script exits before receiving its receipt", async () => {
		const reserved = Promise.withResolvers<void>();
		const releaseReceipt = Promise.withResolvers<void>();
		const guarded: string[] = [];
		const harness = await setup({
			initialActiveToolNames: ["bash", "bash_job", "codemode"],
			extensionFactories: [
				createCodemodeExtension(),
				(pi) => {
					pi.registerTool({
						name: "wait_for_launch",
						label: "Wait",
						description: "Wait until the launch is admitted",
						parameters: Type.Object({}),
						async execute() {
							await reserved.promise;
							return { content: [], details: {} };
						},
					});
					pi.on("tool_execution_end", async (event) => {
						if (event.toolName !== "bash" || !event.parentToolCallId) return;
						reserved.resolve();
						await releaseReceipt.promise;
					});
					pi.on("tool_result", (event) => {
						if (event.toolName === "bash") guarded.push(event.toolCallId);
					});
				},
			],
		});
		harness.setResponses([
			call(
				"codemode",
				{
					code: `void tools.bash({ command: ${JSON.stringify(jobCommand)}, background: true }); await tools.wait_for_launch({}); return "done without the receipt";`,
				},
				"unawaited",
			),
			fauxAssistantMessage("done"),
		]);
		try {
			await harness.session.prompt("Start gated Bash and discard the receipt");
			expect(getMessageText(getToolResult(harness, "codemode"))).toContain("done without the receipt");
			expect(harness.eventsOfType("tool_execution_end").some((event) => event.toolName === "bash")).toBe(false);
			expect(harness.session.bashJobs.runningCount).toBe(1);
		} finally {
			releaseReceipt.resolve();
		}
		const [job] = harness.session.bashJobs.rows();
		const collection = harness.session.bashJobs.collect({ action: "wait", job_id: job.id }, undefined);
		writeFileSync(join(harness.tempDir, "release"), "continue");
		expect((await collection).structuredContent).toMatchObject({ exit_code: 7 });
		expect(guarded).toEqual(["unawaited/1"]);
	});

	it("retains jobs through compaction and admits a completion after compaction releases input", async () => {
		const entered = Promise.withResolvers<void>();
		const releaseCompaction = Promise.withResolvers<void>();
		const harness = await setup({
			settings: { compaction: { keepRecentTokens: 1, enabled: false } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async ({ preparation }) => {
						entered.resolve();
						await releaseCompaction.promise;
						return {
							compaction: {
								summary: "History compacted",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
							},
						};
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("Prior response")]);
		await harness.session.prompt("Prior work");
		harness.setResponses([
			call("bash", { command: jobCommand, background: true }),
			fauxAssistantMessage("Job running"),
		]);
		await harness.session.prompt("Start gated work");
		const id = bashJobId(harness);
		const noticed = Promise.withResolvers<void>();
		harness.appendResponses([
			() => {
				noticed.resolve();
				return fauxAssistantMessage("Seen after compaction");
			},
		]);
		const compaction = harness.session.compact();
		try {
			await entered.promise;
			writeFileSync(join(harness.tempDir, "release"), "continue");
			await vi.waitFor(() => expect(harness.session.bashJobs.runningCount).toBe(0));
			expect(jobNotices(harness)).toEqual([]);
		} finally {
			releaseCompaction.resolve();
			await compaction;
		}
		await noticed.promise;
		await harness.session.waitForSettled();
		expect(jobNotices(harness)).toHaveLength(1);
		expect(
			(await harness.session.bashJobs.collect({ action: "wait", job_id: id }, undefined)).structuredContent,
		).toMatchObject({ exit_code: 7 });
	});

	it("reports a signal termination without a fabricated exit code", async () => {
		const harness = await setup();
		harness.setResponses([
			call("bash", { command: "echo before-signal; kill -TERM $$", background: true }),
			() => call("bash_job", { action: "wait", job_id: bashJobId(harness) }),
			fauxAssistantMessage("done"),
			fauxAssistantMessage("completion if it was queued"),
		]);
		await harness.session.prompt("Collect a signal termination");
		expect(getMessageText(getToolResult(harness, "bash_job"))).toMatch(/before-signal[\s\S]*terminated by SIGTERM/);
		expect(
			harness.eventsOfType("tool_execution_end").find((event) => event.toolName === "bash_job")?.result
				.structuredContent,
		).toBeUndefined();
		expect(harness.session.bashJobs.rows()).toMatchObject([{ status: { kind: "error" } }]);
	});
});
