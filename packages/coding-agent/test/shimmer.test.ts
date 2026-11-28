import { stripVTControlCharacters } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { shimmerText } from "../src/modes/interactive/components/shimmer.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

describe("shimmerText", () => {
	beforeAll(() => initTheme("dark"));

	it("paints every frame of a sweep, including the window's peak, without changing the text", () => {
		// Each length changes the sweep's span, so together they land cells on rounding-prone positions.
		for (const text of ["Codemode", "$ jj st …", "tilth_search renderShell", "x".repeat(60)]) {
			for (let timeMs = 0; timeMs < 2500; timeMs++) {
				expect(stripVTControlCharacters(shimmerText(text, theme, timeMs))).toBe(text);
			}
		}
	});
});
