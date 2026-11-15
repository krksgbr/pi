import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getModel } from "@earendil-works/pi-ai/compat";
import { obj } from "@earendil-works/pi-schema";
import { describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "../../ai/src/providers/faux.ts";
import { runAgentLoop } from "../src/agent-loop.ts";

describe("malformed provider responses", () => {
	it("does not execute tool calls retained in a failed Google response", async () => {
		const execute = vi.fn(async () => ({ content: [], details: undefined }));
		const message = {
			...fauxAssistantMessage(
				{ type: "toolCall", id: "partial-call", name: "echo", arguments: {} },
				{ stopReason: "error", errorMessage: "Provider stopped with: MALFORMED_RESPONSE" },
			),
			api: "google-generative-ai",
			rawStopReason: "MALFORMED_RESPONSE",
		};
		const streamFunction = vi.fn(() => {
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "error", reason: "error", error: message });
			return stream;
		});
		await runAgentLoop(
			[{ role: "user", content: "run", timestamp: 0 }],
			{
				messages: [],
				tools: [{ name: "echo", label: "Echo", description: "Echo", parameters: obj({}), execute }],
			},
			{ model: getModel("google", "gemini-4-argon"), convertToLlm: () => [] },
			() => {},
			undefined,
			streamFunction,
		);
		expect(streamFunction).toHaveBeenCalledTimes(1);
		expect(execute).not.toHaveBeenCalled();
	});
});
