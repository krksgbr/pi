import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

const observed = vi.hoisted(() => ({ signal: undefined as AbortSignal | undefined }));

vi.mock("@earendil-works/pi-ai", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-ai")>();
	const { lazyStream } = await import("../../ai/src/api/lazy.ts");
	return {
		...actual,
		lazyStream: (...args: Parameters<typeof lazyStream>) => {
			observed.signal = args[3];
			return lazyStream(...args);
		},
	};
});

import { ModelRuntime } from "../src/core/model-runtime.ts";

describe("ModelRuntime lazy setup diagnostics", () => {
	it("threads the request signal through streamSimple setup failures", async () => {
		const credentials = new InMemoryCredentialStore();
		await credentials.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
		const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
		const model = runtime.getModels().find((candidate) => candidate.provider === "anthropic");
		expect(model).toBeDefined();
		if (!model) return;
		const signal = new AbortController().signal;

		const message = await runtime
			.streamSimple(
				model,
				{ messages: [] },
				{
					signal,
					transformHeaders: async () => {
						throw new DOMException("header setup aborted", "AbortError");
					},
				},
			)
			.result();

		expect(observed.signal).toBe(signal);
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain("header setup aborted");
		expect(message.diagnostics?.[0]).toMatchObject({
			type: "request_setup_failure",
			details: { signalAborted: false, abortSource: "setup_operation" },
		});
	});
});
