import { describe, expect, it } from "vitest";
import { OutputAccumulator } from "../src/core/tools/output-accumulator.ts";

describe("OutputAccumulator", () => {
	it("strips ANSI escapes from snapshot content", () => {
		const accumulator = new OutputAccumulator();
		accumulator.append(Buffer.from("\x1b[31mred\x1b[0m text\n"));
		accumulator.finish();

		const snapshot = accumulator.snapshot();
		expect(snapshot.content).toBe("red text\n");
	});

	it("does not charge ANSI escapes against the byte budget", () => {
		const content = `${"a".repeat(15)}\n`;
		const accumulator = new OutputAccumulator({ maxBytes: 16 });
		accumulator.append(Buffer.from(`\x1b[31m${content}\x1b[0m`));
		accumulator.finish();

		const snapshot = accumulator.snapshot();
		expect(snapshot.truncation.truncated).toBe(false);
		expect(snapshot.truncation.totalBytes).toBe(16);
		expect(snapshot.content).toBe(content);
	});

	it("strips escapes that arrive in a later chunk", () => {
		const accumulator = new OutputAccumulator();
		accumulator.append(Buffer.from("\x1b[32m"));
		accumulator.append(Buffer.from("green\n"));
		accumulator.finish();

		const snapshot = accumulator.snapshot();
		expect(snapshot.content).toBe("green\n");
		expect(snapshot.truncation.totalLines).toBe(1);
	});
});
