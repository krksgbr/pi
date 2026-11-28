import { stripVTControlCharacters } from "node:util";
import { indexedColor, type TUI } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import {
	type CodemodeNestedCall,
	createCodemodeTool,
	createCodemodeToolDefinition,
} from "../src/extensions/codemode/tool.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";

function codemodeRow(code = "return 1;") {
	const tui = { requestRender: () => {} } as unknown as TUI;
	return new ToolExecutionComponent("codemode", "call", { code }, {}, createCodemodeToolDefinition(), tui, "/");
}

function render(row: ToolExecutionComponent, width = 120): string {
	return stripVTControlCharacters(row.render(width).join("\n"))
		.split("\n")
		.map((line) => line.trimEnd())
		.filter(Boolean)
		.join("\n");
}

/** Visible text in reading order, for assertions about content that may wrap across lines. */
function flat(row: ToolExecutionComponent, width = 120): string {
	return render(row, width)
		.split("\n")
		.map((line) => line.trim())
		.join(" ");
}

/** Lines whose text is painted cell by cell, as the running shimmer paints it. */
function shimmering(row: ToolExecutionComponent, width = 120): string[] {
	return row
		.render(width)
		.filter((line) => /(?:\x1b\[[\d;]*m[^\x1b\s]\x1b\[39m){3}/.test(line))
		.map((line) => stripVTControlCharacters(line).trim());
}

function calls(...names: string[]): CodemodeNestedCall[] {
	return names.map((name, i) => ({ id: `call/${i + 1}`, name, args: '{"name":"demo"}', status: "ok" }));
}

const completed = { type: "text", text: "Script completed\nWall time 2.7 seconds\nOutput:\n" };

describe("codemode renderer", () => {
	beforeAll(() => initTheme("dark"));

	it("lists each of 19 operations in recorded order and expands without a second listing", () => {
		const row = codemodeRow('text("from the script");');
		const recorded = Array.from(
			{ length: 19 },
			(_, index): CodemodeNestedCall => ({
				id: `call/${index}`,
				name: index === 18 ? "todo" : "terminal_wait",
				args: index === 18 ? '{"action":"update"}' : JSON.stringify({ name: `fixture-${index}` }),
				status: "ok",
			}),
		);
		row.updateResult({
			content: [completed, { type: "text", text: "Terminal output" }],
			details: { calls: recorded },
			isError: false,
		});
		const rows = [
			"   Codemode",
			...Array.from({ length: 18 }, (_, index) => `     terminal_wait fixture-${index}`),
			"     todo update",
		];
		expect(render(row).split("\n")).toEqual(rows);
		expect(render(row, 16).split("\n")).toHaveLength(20);
		row.setExpanded(true);
		expect(render(row).split("\n")).toEqual([
			...rows,
			"     Script",
			'     text("from the script");',
			"     Output",
			"     Terminal output",
		]);
		expect(render(row, 24)).toContain("fixture-17");
		row.setExpanded(false);
		expect(render(row).split("\n")).toEqual(rows);
	});

	it("reveals recorded runtime arguments directly under their operation only on expansion", () => {
		const row = codemodeRow();
		const args = `{"destination":"computed at runtime", "value":"${"x".repeat(120)}...`;
		const [plugin, read, empty] = calls("plugin_operation", "read", "other");
		row.updateResult({
			content: [completed],
			details: {
				calls: [
					{ ...plugin, args },
					{ ...read, args: '{"path":"README.md"}' },
					{ ...empty, args: "{}" },
				],
			},
			isError: false,
		});
		expect(render(row)).toBe("   Codemode\n     plugin_operation\n     read README.md\n     other");
		row.setExpanded(true);
		const lines = render(row, 48).split("\n");
		expect(lines[1]).toBe("     plugin_operation");
		const nextCall = lines.indexOf("     read README.md");
		const argumentRows = lines.slice(2, nextCall);
		expect(argumentRows.length).toBeGreaterThan(1);
		expect(argumentRows.every((line) => line.startsWith("       "))).toBe(true);
		expect(argumentRows.join("").replace(/\s/g, "")).toBe(args.replace(/\s/g, ""));
		expect(lines.slice(nextCall + 1)).toEqual(["     other", "     Script", "     return 1;"]);
	});
	it("shows only selected human-readable subjects, even from clipped argument records", () => {
		const row = codemodeRow();
		const args = [
			JSON.stringify({ command: "rg -n 'foo|bar' src | tail -6; echo secondary" }),
			'{"command":"rg -n \\"needle\\" ./src...',
			'{"command":"OPENAI_API_KEY=do-not-show ./script"}',
			'{"path":"src/main.ts","content":"not a preview...',
			'{"name":"check","text":"secret-typed-text"}',
			'{"name":"check","keys":["p","a","s","s","enter","ctrl+c"]}',
			'{"description":"Review build logs","prompt":"Long private prompt...',
			'{"prompt":{"description":"Not a top-level description"}...',
			'{"action":"update","id":"12aa0101-0122-4321-aaaa-123456789098"}',
			'{"apiKey":"do-not-show","path":"not-an-approved-tool"}',
		];
		row.updateResult({
			content: [completed],
			details: {
				calls: calls(
					"bash",
					"bash",
					"bash",
					"write",
					"terminal_type",
					"terminal_press",
					"subagent_launch",
					"subagent_launch",
					"todo",
					"other",
				).map((call, index) => ({ ...call, args: args[index] })),
			},
			isError: false,
		});
		expect(render(row).split("\n").slice(1)).toEqual([
			"     $ rg -n 'foo|bar' src …",
			'     $ rg -n "needle" ./src…',
			"     $",
			"     write src/main.ts",
			"     terminal_type check",
			"     terminal_press check enter ctrl+c",
			"     subagent_launch Review build logs",
			"     subagent_launch",
			"     todo update",
			"     other not-an-approved-tool",
		]);
		expect(render(row)).not.toContain("do-not-show");
		row.setExpanded(true);
		expect(render(row)).toContain("     $ rg -n 'foo|bar' src | tail -6; echo secondary");
	});

	it("keeps actionable parts of nested failures visible at narrow widths in both views", () => {
		const row = codemodeRow();
		const [read, wait, edit] = calls("read", "terminal_wait", "edit");
		row.updateResult({
			content: [completed, { type: "text", text: "Recovered" }],
			details: {
				calls: [
					{
						...read,
						status: "error",
						error: 'Invalid query "12-18,41-50,130-149": range end must be a positive line number',
					},
					wait,
					{ ...edit, status: "cancelled" },
				],
			},
			isError: false,
		});
		expect(render(row)).not.toContain("Recovered");
		for (const expanded of [false, true]) {
			row.setExpanded(expanded);
			expect(flat(row, 50)).toMatch(
				/read failed: .*must be a positive line number.*terminal_wait demo.*edit cancelled: Stopped before completion/,
			);
		}
	});

	it.each([
		["Error: cannot open config.toml", false],
		["Error: check runtime settings", true],
	])("includes a separate script failure only when it adds a new reason (%s)", (scriptError, separate) => {
		const row = codemodeRow();
		row.updateResult({
			content: [],
			details: {
				calls: [{ ...calls("read")[0], status: "error", error: "cannot open config.toml" }],
				scriptError,
			},
			isError: true,
		});
		const summary = flat(row);
		expect(summary).toMatch(/^Codemode failed /);
		if (separate) {
			expect(summary).toContain("read failed: cannot open config.toml");
			expect(summary).toContain(`Script failed: ${scriptError}`);
		} else {
			expect(summary).toContain("read script failed: cannot open config.toml");
			expect(summary.match(/cannot open config\.toml/g)).toHaveLength(1);
		}
	});

	it("publishes visible progress before an operation-free script settles", async () => {
		const code = "return 42;";
		const row = codemodeRow(code);
		row.markExecutionStarted();
		const pending = createCodemodeTool().execute("call", { code }, undefined, (progress) => {
			row.updateResult({ ...progress, isError: false }, true);
		});
		const running = shimmering(row);
		const result = await pending;
		row.updateResult({ ...result, isError: result.isError ?? false });
		expect(running).toEqual(["Codemode"]);
		expect(render(row)).toBe("   Codemode");
		expect(shimmering(row)).toEqual([]);
	});

	it("shows the script diagnostic rather than unrelated partial output", () => {
		const row = codemodeRow();
		row.updateResult({
			content: [
				{ type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\n" },
				{ type: "text", text: "unrelated partial output…truncated…No tool calls were made." },
			],
			details: { calls: [], scriptError: "SyntaxError: expected ')'" },
			isError: true,
		});
		expect(render(row)).toContain("Script failed: SyntaxError: expected ')'");
		expect(render(row)).not.toContain("unrelated partial output");
		row.setExpanded(true);
		expect(render(row)).toContain("unrelated partial output");
		expect(render(row)).toContain("Script failed: SyntaxError: expected ')'");
	});

	it.each([
		[
			"The @options line must be followed by JavaScript source",
			"The @options line must be followed by JavaScript source",
		],
		[
			"partial output\nScript error:\nError: invalid config\n    at <eval>\n\nNo tool calls were made.",
			"Error: invalid config",
		],
	])("finds the reason in saved failures without structured diagnostics", (text, reason) => {
		const row = codemodeRow();
		row.updateResult({
			content: text.includes("Script error:")
				? [
						{ type: "text", text: "Script failed\nWall time 0.1 seconds\nOutput:\n" },
						{ type: "text", text },
					]
				: [{ type: "text", text }],
			isError: true,
		});
		expect(render(row)).toContain(`Script failed: ${reason}`);
		expect(render(row)).not.toContain("partial output");
	});

	it("shows model-call arguments and their cost in the expanded view", () => {
		const row = codemodeRow();
		const [first, second] = calls("models.classify", "models.classify");
		row.updateResult({
			content: [completed],
			details: {
				calls: [
					{ ...first, args: "scorer/judge", durationMs: 5, cost: 0.000012936 },
					{ ...second, cost: 0.02 },
				],
			},
			isError: false,
		});
		row.setExpanded(true);
		expect(render(row)).toContain("models.classify scorer/judge  5ms · $0.000013");
		expect(render(row)).toContain("models.classify  $0.02");
	});

	it("keeps saved call source accessible when no result was recorded", () => {
		const row = codemodeRow("return 1;");
		expect(render(row)).toBe("   Codemode");
		row.setExpanded(true);
		expect(render(row)).toBe("   Codemode\n     return 1;");
		row.updateResult({ content: [completed], isError: false, durationMs: 2_700 });
		expect(render(row)).toBe("   Codemode  2.7s\n     Script\n     return 1;");
	});

	it("keeps the header while shimmering only what is still running, with no aggregate timer", () => {
		const row = codemodeRow();
		row.setArgsComplete();
		row.markExecutionStarted();
		expect(render(row)).toBe("   Codemode");
		const [read, bash] = calls("read", "bash");
		const command = { ...bash, args: '{"command":"pnpm test"}' };
		row.updateResult(
			{ content: [], details: { calls: [read, { ...command, status: "running" }] }, isError: false },
			true,
		);
		expect(render(row)).toBe("   Codemode\n     read\n     $ pnpm test");
		expect(shimmering(row)).toEqual(["$ pnpm test"]);
		// The prompt keeps its own color while the command shimmers.
		expect(row.render(120).join("\n")).toContain(theme.style("$", { fg: indexedColor(5) }));

		row.updateResult({ content: [], details: { calls: [read, command] }, isError: false }, true);
		expect(render(row)).toBe("   Codemode\n     read\n     $ pnpm test");
		expect(shimmering(row)).toEqual(["Codemode"]);
		row.updateResult({
			content: [completed],
			details: { calls: [read, command] },
			isError: false,
			durationMs: 5_100,
		});
		expect(render(row)).toBe("   Codemode\n     read\n     $ pnpm test");
		expect(shimmering(row)).toEqual([]);
	});
});
