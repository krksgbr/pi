import type * as ChildProcessModule from "node:child_process";
import { ChildProcess, type spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { createLocalShellOperations } from "../src/core/tools/bash.ts";

const shell = vi.hoisted(() => ({ spawn: vi.fn<typeof spawn>() }));
vi.mock("child_process", async (original) => ({
	...(await original<typeof ChildProcessModule>()),
	spawn: shell.spawn,
}));

it("stopping an exited shell releases inherited pipes still receiving data and preserves the exit", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	const spawned = Promise.withResolvers<void>();
	const child = new ChildProcess();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	child.stdout = stdout;
	child.stderr = stderr;
	const close = () => {
		if (stdout.closed && stderr.closed) child.emit("close", 7, null);
	};
	stdout.once("close", close);
	stderr.once("close", close);
	shell.spawn.mockImplementation(() => {
		spawned.resolve();
		return child;
	});
	const controller = new AbortController();
	const operations = createLocalShellOperations("test shell", () => ({ shell: "test-shell", args: [] }));
	const onData = vi.fn<(chunk: Buffer) => void>();
	const execution = operations.exec("irrelevant", process.cwd(), {
		onData,
		signal: controller.signal,
		timeout: 0.5,
		preferObservedExit: true,
	});
	let result: Awaited<typeof execution> | undefined;
	void execution.then((completed) => {
		result = completed;
	});
	// Use a controllable pipe, not an escaped live process: bytes arriving after exit keep
	// the native reader's idle-grace timer from expiring until the owner stops reading.
	const writer = setInterval(() => stdout.write("late\n"), 10);
	try {
		await spawned.promise;
		child.emit("exit", 7, null);
		await vi.advanceTimersByTimeAsync(150);
		expect(onData).toHaveBeenCalled();
		expect(result).toBeUndefined();
		controller.abort();
		await vi.advanceTimersByTimeAsync(600);
		expect(result).toEqual({ exitCode: 7 });
		expect(stdout.destroyed && stderr.destroyed).toBe(true);
	} finally {
		clearInterval(writer);
		stdout.destroy();
		stderr.destroy();
		await execution;
		shell.spawn.mockReset();
		vi.useRealTimers();
	}
});
