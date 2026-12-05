import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BashToolInput, createJobCapableBashToolDefinition } from "../src/core/tools/bash.ts";
import { BashJobs } from "../src/core/tools/bash-jobs.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";

function authorize(
	jobs: BashJobs,
	args: BashToolInput,
	guard: Parameters<BashJobs["authorize"]>[1]["guard"] = async (result) => result,
) {
	jobs.authorize(args, { callId: "call", runSignal: new AbortController().signal, mayStart: () => true, guard });
}

function receiptId(receipt: { structuredContent?: unknown }): string {
	return (receipt.structuredContent as { job_id: string }).job_id;
}

const input = () => ({ command: "identical", background: true });

// The runtime suite proves native admission. These tests inject only the shell backend and clock
// so they can decide the exact order of an exit, cancellation, and result guard.
describe("Bash job ownership", () => {
	afterEach(() => vi.useRealTimers());

	it("enforces both limits before spawning, and never evicts an accepted outcome", async () => {
		const jobs = new BashJobs(() => {});
		const gate = Promise.withResolvers<{ exitCode: number }>();
		let runs = 0;
		const tool = wrapToolDefinition(
			createJobCapableBashToolDefinition(
				tmpdir(),
				{
					operations: {
						async exec() {
							runs++;
							return gate.promise;
						},
					},
				},
				jobs,
			),
		);
		const start = async () => {
			const args = input();
			authorize(jobs, args);
			return receiptId(await tool.execute("call", args));
		};
		try {
			const first = await Promise.all(Array.from({ length: 8 }, start));
			expect(new Set(first).size).toBe(8);
			expect(jobs.runningCount).toBe(8);
			await expect(start()).rejects.toThrow("Bash job limit reached");
			expect(runs).toBe(8);
			gate.resolve({ exitCode: 0 });
			const collect = (id: string) => jobs.collect({ action: "wait", job_id: id }, undefined);
			await Promise.all(first.map(collect));
			for (let remaining = 56; remaining > 0; remaining--) await collect(await start());
			await expect(start()).rejects.toThrow("64 accepted per session");
			expect(runs).toBe(64);
			expect(jobs.rows()).toHaveLength(64);
			expect((await collect(first[0])).structuredContent).toMatchObject({ exit_code: 0 });
		} finally {
			gate.resolve({ exitCode: 0 });
			await jobs.closeAndDrain();
		}
	});

	it("resolves the spawn hook once, keeps a late stop from rewriting an observed exit", async () => {
		const jobs = new BashJobs(() => {});
		const guarded = Promise.withResolvers<void>();
		const allowGuard = Promise.withResolvers<void>();
		const crossed: Array<{ command: string; cwd: string; env: string | undefined; timeout?: number }> = [];
		let marker = "at launch";
		const tool = wrapToolDefinition(
			createJobCapableBashToolDefinition(
				tmpdir(),
				{
					commandPrefix: "prefix",
					spawnHook: (context) => ({
						...context,
						cwd: "/custom",
						env: { ...context.env, PI_TEST_SETTING: marker },
					}),
					operations: {
						async exec(command, cwd, { onData, timeout, env }) {
							crossed.push({ command, cwd, env: env?.PI_TEST_SETTING, timeout });
							onData(Buffer.from("original output"));
							return { exitCode: 7 };
						},
					},
				},
				jobs,
			),
		);
		const args = { ...input(), timeout: 25 };
		authorize(jobs, args, async (result) => {
			guarded.resolve();
			await allowGuard.promise;
			return result;
		});
		const launching = tool.execute("call", args);
		marker = "after launch";
		const id = receiptId(await launching);
		await guarded.promise;
		const stop = jobs.collect({ action: "stop", job_id: id }, undefined);
		allowGuard.resolve();
		const result = await stop;
		expect(crossed).toEqual([{ command: "prefix\nidentical", cwd: "/custom", env: "at launch", timeout: 25 }]);
		expect(result.structuredContent).toMatchObject({ output: "original output", exit_code: 7 });
		expect(jobs.rows()).toMatchObject([{ status: { kind: "exited", code: 7 } }]);
	});

	it("does not wait indefinitely for an uncooperative backend or expose its late result after reload", async () => {
		vi.useFakeTimers();
		const jobs = new BashJobs(() => {
			throw new Error("Cleanup must not wake the model");
		});
		const entered = Promise.withResolvers<void>();
		const done = Promise.withResolvers<{ exitCode: number }>();
		let liveSignal: AbortSignal | undefined;
		const tool = wrapToolDefinition(
			createJobCapableBashToolDefinition(
				tmpdir(),
				{
					operations: {
						async exec(_command, _cwd, { signal }) {
							liveSignal = signal;
							entered.resolve();
							return done.promise;
						},
					},
				},
				jobs,
			),
		);
		const args = input();
		const guard = vi.fn(async (result) => result);
		authorize(jobs, args, guard);
		const id = receiptId(await tool.execute("call", args));
		await entered.promise;
		const draining = jobs.pauseAndDrain();
		expect(liveSignal?.aborted).toBe(true);
		await vi.runAllTimersAsync();
		await draining;
		jobs.resume();
		const outcome = await jobs.collect({ action: "wait", job_id: id }, undefined);
		expect(outcome.content).toEqual([{ type: "text", text: expect.stringContaining("result was withheld") }]);
		expect(outcome.structuredContent).toBeUndefined();
		done.resolve({ exitCode: 0 });
		await vi.runAllTimersAsync();
		expect(guard).not.toHaveBeenCalled();
		await expect(jobs.collect({ action: "wait", job_id: id }, undefined)).resolves.toEqual(outcome);
	});

	it("rejects an invalid timeout and an already aborted launch without reaching the backend", async () => {
		const jobs = new BashJobs(() => {});
		const backend = vi.fn(async () => ({ exitCode: 0 }));
		const tool = wrapToolDefinition(
			createJobCapableBashToolDefinition(tmpdir(), { operations: { exec: backend } }, jobs),
		);
		const invalid = { ...input(), timeout: -1 };
		authorize(jobs, invalid);
		await expect(tool.execute("call", invalid)).rejects.toThrow("Invalid timeout");
		const aborted = input();
		authorize(jobs, aborted);
		await expect(tool.execute("call", aborted, AbortSignal.abort())).rejects.toThrow("Operation aborted");
		expect(backend).not.toHaveBeenCalled();
		expect(jobs.rows()).toEqual([]);
	});
});
