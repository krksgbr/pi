import type { ClassifierFunction, ClassifierOptions } from "../types.ts";
import { isOpenRouterModel } from "../utils/openrouter-cost.ts";
import { isRecord } from "./classifier-shared.ts";
import { classifySystemOne, type SystemOneTransport } from "./system-one-shared.ts";

/**
 * TypeSafe's native System One protocol, also served by OpenRouter and Nace.AI.
 *
 * TypeSafe takes images as `assets`. They are experimental and need the
 * `TypeSafe-Danger-Zone-Images` opt-in header; without it the API answers 400.
 * OpenRouter drops `assets` silently and takes images as `image_url` parts in the state instead.
 * Nace's Drex Max models take a top-level `images` array of data URLs and don't need an opt-in header.
 * A proxy that hides the upstream provider or host can use `compat` to select the wire format.
 */
const transport: SystemOneTransport = {
	api: "typesafe-system-one",
	label: "System One API",
	detectCompat: (model) => {
		if (model.provider === "nace") {
			return { imageInput: "images", sendImageOptInHeader: false, maxDataUrlImages: 8 };
		}
		return isOpenRouterModel(model)
			? { imageInput: "state-image-urls", sendImageOptInHeader: false }
			: { imageInput: "assets", sendImageOptInHeader: true };
	},
	url: (model) => new URL("systemone", `${model.baseUrl.replace(/\/+$/u, "")}/`),
	payload: (model, request) => ({ model: model.id, ...request }),
	output: (body) => {
		if (!isRecord(body)) throw new Error("System One API returned an unexpected response");
		return body;
	},
};

/** TypeSafe System One classification with public `bool` values mapped to wire-level `noul`. */
export const classify: ClassifierFunction<ClassifierOptions> = (model, context, options) =>
	classifySystemOne(transport, model, context, options);
