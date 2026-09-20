import { describe, expect, it } from "vitest";
import { lazyStream } from "../src/api/lazy.ts";
import type { Api, Model } from "../src/types.ts";

const model: Model<Api> = {
	id: "lazy-test",
	name: "Lazy test",
	api: "openai-completions",
	provider: "test-provider",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};

describe("lazy provider setup diagnostics", () => {
	it("classifies an AbortError from setup separately from request-signal cancellation", async () => {
		const signal = new AbortController().signal;
		const message = await lazyStream(
			model,
			async () => {
				throw new DOMException("This operation was aborted", "AbortError");
			},
			undefined,
			signal,
		).result();

		expect(message).toMatchObject({
			content: [],
			stopReason: "error",
			errorMessage: "This operation was aborted",
			usage: { input: 0, output: 0, totalTokens: 0 },
		});
		expect(message.diagnostics).toEqual([
			expect.objectContaining({
				type: "request_setup_failure",
				error: expect.objectContaining({ name: "AbortError", message: "This operation was aborted" }),
				details: {
					phase: "lazy_provider_setup",
					signalAborted: false,
					abortSource: "setup_operation",
					signalReason: undefined,
				},
			}),
		]);
	});

	it("records the request signal and its reason when setup observes cancellation", async () => {
		const controller = new AbortController();
		controller.abort(new Error("parent shutdown"));
		const message = await lazyStream(
			model,
			async () => {
				controller.signal.throwIfAborted();
				throw new Error("unreachable");
			},
			undefined,
			controller.signal,
		).result();

		expect(message.stopReason).toBe("aborted");
		expect(message.diagnostics?.[0]).toMatchObject({
			type: "request_setup_failure",
			details: {
				phase: "lazy_provider_setup",
				signalAborted: true,
				abortSource: "request_signal",
				signalReason: "parent shutdown",
			},
		});
	});
	it("distinguishes an absent request signal", async () => {
		const message = await lazyStream(model, async () => {
			throw new Error("setup failed");
		}).result();
		expect(message.diagnostics?.[0]).toMatchObject({
			type: "request_setup_failure",
			details: { abortSource: "unknown_signal" },
		});
		expect(message.diagnostics?.[0]?.details).not.toHaveProperty("signalAborted");
	});

	it("classifies a rejection after the inner stream yields as provider streaming", async () => {
		let yielded = false;
		const message = await lazyStream(model, async () => ({
			async *[Symbol.asyncIterator]() {
				yielded = true;
				yield {
					type: "start" as const,
					partial: {
						role: "assistant" as const,
						content: [],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "pending" as const,
						timestamp: Date.now(),
					},
				};
				throw new Error("stream failed after yield");
			},
		})).result();
		expect(yielded).toBe(true);
		expect(message).toMatchObject({ stopReason: "error", errorMessage: "stream failed after yield" });
		expect(message.diagnostics).toBeUndefined();
	});
});
