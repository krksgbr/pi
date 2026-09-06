import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { getModel } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { ExtensionAPI, ExtensionContext } from "../src/index.ts";
import { isToolCallEventType } from "../src/index.ts";

type TestSession = Awaited<ReturnType<typeof createAgentSession>>["session"];
type TestExecute = (
	id: string,
	args: { value: string },
	signal?: AbortSignal,
	onUpdate?: (value: AgentToolResult<unknown>) => void,
	ctx?: ExtensionContext,
) => Promise<AgentToolResult<unknown>>;

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("AgentSession direct tool dispatch", () => {
	let tempDir: string;
	let agentDir: string;
	const sessions: TestSession[] = [];

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-direct-tool-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		for (const session of sessions.splice(0)) session.dispose();
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
	});

	async function createFixture(options?: { configure?: (pi: ExtensionAPI) => void; execute?: TestExecute }) {
		let pi!: ExtensionAPI;
		const execute = vi.fn<TestExecute>(
			options?.execute ??
				(async (_id, args, signal, onUpdate, ctx) => {
					onUpdate?.({ content: [{ type: "text", text: "partial" }], details: undefined });
					return {
						content: [{ type: "text", text: `${args.value}:${signal?.aborted ?? false}:${ctx?.cwd}` }],
						details: { value: args.value },
					};
				}),
		);
		const settingsManager = SettingsManager.create(tempDir, agentDir);
		const resourceLoader = new DefaultResourceLoader({
			cwd: tempDir,
			agentDir,
			settingsManager,
			extensionFactories: [
				(api) => {
					pi = api;
					api.registerTool({
						name: "direct_test",
						label: "Direct test",
						description: "Direct dispatch test",
						parameters: Type.Object({ value: Type.String() }),
						prepareArguments: (args) => ({
							...(args as { value: string }),
							value: (args as { value: string }).value.trim(),
						}),
						execute,
					});
					api.registerTool({
						name: "strict_test",
						label: "Strict test",
						description: "Schema validation test without argument preparation",
						parameters: Type.Object({ count: Type.Number() }),
						execute: async () => ({ content: [{ type: "text", text: "unexpected" }], details: undefined }),
					});
					options?.configure?.(api);
				},
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-sonnet-4-5")!,
			settingsManager,
			sessionManager: SessionManager.inMemory(),
			resourceLoader,
		});
		sessions.push(session);
		await session.bindExtensions({});
		return { pi, execute, session };
	}

	it("runs preparation, validation, context, hooks, and execution events without messages", async () => {
		const events: string[] = [];
		const { pi, execute, session } = await createFixture({
			configure: (api) => {
				api.on("tool_call", (event) => {
					if (isToolCallEventType<"direct_test", { value: string }>("direct_test", event)) {
						events.push(`call:${event.input.value}`);
					}
				});
				api.on("tool_execution_start", () => {
					events.push("start");
				});
				api.on("tool_execution_update", () => {
					events.push("update");
				});
				api.on("tool_result", (event) => {
					events.push("result");
					return { content: [...event.content, { type: "text", text: "hooked" }] };
				});
				api.on("tool_execution_end", () => {
					events.push("end");
				});
			},
		});
		const beforeMessages = session.messages.slice();
		expect(pi.reserveToolExecution("resource", "call-1")).toBe(true);
		const result = await pi.dispatchTool(
			{ tool: "direct_test", arguments: { value: " ok " } },
			{ toolCallId: "call-1", sessionId: session.sessionId, executionKey: "resource" },
		);

		expect(result).toMatchObject({ isError: false, result: { details: { value: "ok" } } });
		expect(result.result.content.at(-1)).toEqual({ type: "text", text: "hooked" });
		expect(execute).toHaveBeenCalledOnce();
		expect(events).toEqual(["call:ok", "start", "update", "result", "end"]);
		expect(session.messages).toEqual(beforeMessages);
	});

	it("returns errors for missing, strict-schema-invalid, and vetoed calls and cleans reservations", async () => {
		const { pi, execute, session } = await createFixture({
			configure: (api) => api.on("tool_call", () => ({ block: true, reason: "denied", terminate: true })),
		});
		for (const [token, tool, args, message] of [
			["missing", "missing", {}, "not found"],
			["invalid", "strict_test", { count: "wrong" }, "number"],
			["veto", "direct_test", { value: "ok" }, "denied"],
		] as const) {
			expect(pi.reserveToolExecution("same", token)).toBe(true);
			const outcome = await pi.dispatchTool(
				{ tool, arguments: args },
				{ toolCallId: token, sessionId: session.sessionId, executionKey: "same" },
			);
			expect(outcome.isError).toBe(true);
			expect(outcome.result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(message) });
		}
		expect(execute).not.toHaveBeenCalled();
	});

	it("rejects mismatched sessions and cleans the reservation", async () => {
		const { pi, execute } = await createFixture();
		expect(pi.reserveToolExecution("mismatch", "call-1")).toBe(true);
		await expect(
			pi.dispatchTool(
				{ tool: "direct_test", arguments: { value: "ok" } },
				{ toolCallId: "call-1", sessionId: "different-session", executionKey: "mismatch" },
			),
		).rejects.toThrow("stale session");
		expect(pi.reserveToolExecution("mismatch", "call-2")).toBe(true);
		pi.releaseToolExecution("mismatch", "call-2");
		expect(execute).not.toHaveBeenCalled();
	});

	it("does not execute when the signal is already aborted", async () => {
		const { pi, execute, session } = await createFixture();
		expect(pi.reserveToolExecution("aborted", "call-1")).toBe(true);
		const outcome = await pi.dispatchTool(
			{ tool: "direct_test", arguments: { value: "ok" } },
			{
				toolCallId: "call-1",
				sessionId: session.sessionId,
				executionKey: "aborted",
				signal: AbortSignal.abort(),
			},
		);
		expect(outcome).toMatchObject({ isError: true, result: { content: [{ text: "Operation aborted" }] } });
		expect(execute).not.toHaveBeenCalled();
	});

	it("prevents invocation when the runtime becomes stale while a pre-hook awaits", async () => {
		const hookStarted = deferred();
		const releaseHook = deferred();
		const { pi, execute, session } = await createFixture({
			configure: (api) =>
				api.on("tool_call", async () => {
					hookStarted.resolve();
					await releaseHook.promise;
				}),
		});
		expect(pi.reserveToolExecution("pre-hook", "call-1")).toBe(true);
		const dispatch = pi.dispatchTool(
			{ tool: "direct_test", arguments: { value: "ok" } },
			{ toolCallId: "call-1", sessionId: session.sessionId, executionKey: "pre-hook" },
		);
		await hookStarted.promise;
		session.extensionRunner.invalidate("stale pre-hook runtime");
		releaseHook.resolve();
		await expect(dispatch).rejects.toThrow("stale pre-hook runtime");
		expect(execute).not.toHaveBeenCalled();
	});

	it("holds the physical reservation through stale replacement until the handler actually settles", async () => {
		const handlerStarted = deferred();
		const settleHandler = deferred();
		const lateUpdate = deferred();
		let sendLateUpdate: (() => void) | undefined;
		const old = await createFixture({
			execute: async (_id, _args, _signal, onUpdate) => {
				handlerStarted.resolve();
				sendLateUpdate = () => onUpdate?.({ content: [{ type: "text", text: "late" }], details: undefined });
				await settleHandler.promise;
				lateUpdate.resolve();
				return { content: [{ type: "text", text: "done" }], details: undefined };
			},
		});
		expect(old.pi.reserveToolExecution("physical", "call-1")).toBe(true);
		const dispatch = old.pi.dispatchTool(
			{ tool: "direct_test", arguments: { value: "ok" } },
			{ toolCallId: "call-1", sessionId: old.session.sessionId, executionKey: "physical" },
		);
		await handlerStarted.promise;
		await expect(
			old.pi.dispatchTool(
				{ tool: "direct_test", arguments: { value: "duplicate" } },
				{ toolCallId: "call-1", sessionId: old.session.sessionId, executionKey: "physical" },
			),
		).rejects.toThrow("already dispatched");
		old.session.extensionRunner.invalidate("stale replaced runtime");
		old.pi.releaseToolExecution("physical", "call-1");

		const replacement = await createFixture();
		expect(replacement.pi.reserveToolExecution("physical", "call-2")).toBe(false);
		await expect(
			replacement.pi.dispatchTool(
				{ tool: "direct_test", arguments: { value: "replacement" } },
				{ toolCallId: "call-2", sessionId: replacement.session.sessionId, executionKey: "physical" },
			),
		).rejects.toThrow("No matching tool execution reservation");

		sendLateUpdate?.();
		settleHandler.resolve();
		await lateUpdate.promise;
		await expect(dispatch).rejects.toThrow("stale replaced runtime");
		expect(replacement.pi.reserveToolExecution("physical", "call-2")).toBe(true);
		replacement.pi.releaseToolExecution("physical", "call-2");
	});
});
