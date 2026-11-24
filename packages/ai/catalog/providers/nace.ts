import type { ClassifierModel } from "../../src/types.ts";
import { defineProvider } from "../define.ts";

function classifier(
	id: string,
	name: string,
	input: ClassifierModel<"typesafe-system-one">["input"],
	contextWindow: number,
): ClassifierModel<"typesafe-system-one"> {
	return {
		type: "classifier",
		id,
		name,
		api: "typesafe-system-one",
		provider: "nace",
		baseUrl: "https://console.nace.ai/v1/",
		input,
		cost: { input: 0.03, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		compat: { imageInput: "images", sendImageOptInHeader: false },
	};
}

export default defineProvider({
	id: "nace",
	// /v1/models requires a key. Use the published model IDs and price for the built-in catalog.
	// https://console.nace.ai/docs/drex/reference/models
	classifiers: () => [
		classifier("drex-latest", "Drex Latest", ["text", "image"], 262144),
		classifier("drex-max-v1.1", "Drex Max v1.1", ["text", "image"], 262144),
		classifier("drex-max-finance", "Drex Max Finance", ["text", "image"], 262144),
		classifier("drex-v2.0", "Drex 2.0", ["text"], 131072),
	],
});
