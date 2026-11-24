import { describe, expect, it, vi } from "vitest";
import { getEnvApiKey } from "../src/env-api-keys.ts";
import { builtinModels, getBuiltinClassifierModel } from "../src/providers/all.ts";
import type { ClassifierContext, ImageContent } from "../src/types.ts";

const apiKey = "test-nace-key";
const drex = getBuiltinClassifierModel("nace", "drex-latest");
const drex2 = getBuiltinClassifierModel("nace", "drex-v2.0");
const models = builtinModels({
	authContext: {
		env: async (name) => (name === "NACE_API_KEY" ? apiKey : undefined),
		fileExists: async () => false,
	},
});

const context: ClassifierContext = {
	state: { ticket: "I was charged twice. Please refund the extra charge." },
	questions: {
		refund: {
			type: "bool",
			instructions: "Is the customer asking for a refund?",
			criteria: { true: "Refund requested", false: "No refund requested" },
		},
		category: {
			type: "choice",
			instructions: "Which team handles this?",
			criteria: { billing: "Charges", other: "Other" },
		},
		urgency: { type: "score", instructions: "How urgent is this?", criteria: ["low", "high"] },
	},
};

function response() {
	return Response.json({
		model: "drex-max-v1.1",
		answers: {
			refund: { type: "noul", noul: 0.99, confidence: 0.99 },
			category: {
				type: "choice",
				choice: "billing",
				probabilities: { billing: 0.98, other: 0.02 },
				confidence: 0.9,
			},
			urgency: {
				type: "score",
				score: 0.7,
				confidence: 0.8,
				legend: ["low", "high"],
				probabilities: { 0: 0.3, 1: 0.7 },
			},
		},
		usage: { input_tokens: 100, output_tokens: 25 },
		evaluation_time_ms: 42,
		request_id: "req_example",
	});
}

const image: ImageContent = { type: "image", mimeType: "image/webp", data: "aW1hZ2U=" };

describe("Nace.AI classifiers", () => {
	it("lists the direct models as classifiers and resolves NACE_API_KEY", async () => {
		const ids = ["drex-latest", "drex-max-finance", "drex-max-v1.1", "drex-v2.0"];
		expect(models.getModelsOfType("classifier", "nace").map((model) => model.id)).toEqual(ids);
		expect(models.getModels("nace")).toEqual([]);
		expect(await models.getAuth("nace")).toMatchObject({ auth: { apiKey }, source: "NACE_API_KEY" });
		expect((await models.getAvailableOfType("classifier", "nace")).map((model) => model.id)).toEqual(ids);
		expect(getEnvApiKey("nace", { NACE_API_KEY: apiKey })).toBe(apiKey);
	});

	it("posts directly to Nace and decodes bool, choice, score, and usage", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
		const result = await models.classify(drex, context, { fetch });

		expect(fetch).toHaveBeenCalledOnce();
		const [url, request] = fetch.mock.calls[0]!;
		expect(String(url)).toBe("https://console.nace.ai/v1/systemone");
		expect(request?.method).toBe("POST");
		expect(new Headers(request?.headers).get("authorization")).toBe(`Bearer ${apiKey}`);
		expect(JSON.parse(String(request?.body))).toEqual({
			model: "drex-latest",
			state: context.state,
			questions: { ...context.questions, refund: { ...context.questions.refund, type: "noul" } },
		});
		expect(result).toMatchObject({
			provider: "nace",
			stopReason: "stop",
			answers: {
				refund: { type: "bool", probability: 0.99 },
				category: {
					type: "choice",
					choice: "billing",
					probabilities: { billing: 0.98, other: 0.02 },
					confidence: 0.9,
				},
				urgency: { type: "score", score: 0.7, confidence: 0.8 },
			},
			usage: { input: 100, output: 25, totalTokens: 125 },
		});
		expect(result.usage?.cost.total).toBeCloseTo(0.000003, 12);
	});

	it("sends up to eight top-level image data URLs for Drex Max and rejects images on Drex 2.0", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
		const images = Array.from({ length: 8 }, () => image);
		const result = await models.classify(drex, { ...context, images }, { fetch });

		expect(result.stopReason).toBe("stop");
		const request = fetch.mock.calls[0]?.[1];
		expect(new Headers(request?.headers).has("TypeSafe-Danger-Zone-Images")).toBe(false);
		const body = JSON.parse(String(request?.body));
		expect(body.state).toEqual(context.state);
		expect(body.images).toEqual(images.map(() => "data:image/webp;base64,aW1hZ2U="));
		expect(body).not.toHaveProperty("assets");

		const tooMany = await models.classify(drex, { ...context, images: [...images, image] }, { fetch });
		expect(tooMany).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("at most 8 images") });
		const unsupported = await models.classify(drex2, { ...context, images: [image] }, { fetch });
		expect(unsupported).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("image") });
		expect(fetch).toHaveBeenCalledOnce();
	});

	it("reports an exhausted Nace balance without retrying or switching providers", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () =>
			Response.json(
				{
					error: {
						type: "insufficient_credit",
						message: "This account has insufficient available funds. Add funds to keep going.",
					},
					request_id: "req_0123456789abcdef0123456789abcdef",
				},
				{ status: 402 },
			),
		);
		const result = await models.classify(drex, context, { fetch });

		expect(fetch).toHaveBeenCalledOnce();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("402");
		expect(result.errorMessage).toContain("Add funds to keep going");
	});
});
