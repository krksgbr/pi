import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { BashJobRow } from "../src/core/tools/bash-jobs.ts";
import { BashJobsView } from "../src/modes/interactive/components/bash-jobs.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => initTheme(undefined, false));
afterEach(() => vi.useRealTimers());

function setup(initial: BashJobRow[], keybindings = new KeybindingsManager()) {
	let rows = initial;
	let changed: (() => void) | undefined;
	const stopped: string[] = [];
	const repaint = vi.fn();
	const close = vi.fn();
	const view = new BashJobsView(
		{
			rows: () => rows,
			subscribe(listener) {
				changed = listener;
				return () => {
					changed = undefined;
				};
			},
			requestStop(id) {
				if (rows.some((row) => row.id === id && row.status.kind === "running")) stopped.push(id);
			},
		},
		keybindings,
		repaint,
		() => 24,
		close,
	);
	return {
		view,
		repaint,
		close,
		stopped,
		replace(next: BashJobRow[]) {
			rows = next;
			changed?.();
		},
	};
}

const running = (id: string, command: string): BashJobRow => ({
	id,
	command,
	status: { kind: "running" },
	startedAt: 0,
});

it("prints display-safe single-line commands, in columns even with wide characters", () => {
	const { view } = setup([
		{
			id: "j",
			command: "echo \x1b[31mred\x1b[0m\n\u202ewide 界界界界",
			startedAt: 0,
			endedAt: 4000,
			status: { kind: "exited", code: 7 },
		},
	]);
	try {
		const wide = view.render(48).map(stripAnsi);
		expect(wide[0]).toMatch(/COMMAND\s+STATUS\s+ELAPSED/);
		expect(wide[1]).toMatch(/^> echo red wide [界.]+\s+Failed \(7\)\s+4s$/);
		expect(wide[1]).not.toContain("\u202e");
		for (const width of [1, 21, 48])
			expect(view.render(width).every((line) => visibleWidth(line) <= width)).toBe(true);
	} finally {
		view.dispose();
	}
});

it("only stops the selection's rendered ID, and Enter never chooses a row", () => {
	const alpha = running("alpha", "echo alpha");
	const beta = running("beta", "echo beta");
	const { view, replace, close, stopped } = setup([alpha, beta], new KeybindingsManager({ "app.jobs.stop": "z" }));
	try {
		view.render(48);
		view.handleInput("\x1b[B");
		expect(view.render(48).map(stripAnsi)[2]).toMatch(/^> echo beta/);
		view.handleInput("\r");
		view.handleInput("x");
		expect(stopped).toEqual([]);
		expect(close).not.toHaveBeenCalled();
		view.handleInput("z");
		expect(stopped).toEqual(["beta"]);
		// The last rendered beta row has just disappeared. Its index now belongs to alpha.
		replace([running("new", "echo new"), alpha]);
		view.handleInput("z");
		expect(stopped).toEqual(["beta"]);
		view.handleInput("\x1b");
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		view.dispose();
	}
});

it("updates elapsed only while a running row is shown and releases its timer on close", () => {
	vi.useFakeTimers();
	const active = running("j", "echo progress");
	const { view, replace, repaint } = setup([active]);
	try {
		vi.advanceTimersByTime(1000);
		expect(repaint).toHaveBeenCalledTimes(1);
		replace([{ ...active, endedAt: 4000, status: { kind: "cancelled" } }]);
		const settled = view.render(48);
		vi.advanceTimersByTime(5000);
		expect(view.render(48)).toEqual(settled);
		expect(repaint).toHaveBeenCalledTimes(2);
		replace([active]);
		view.dispose();
		vi.advanceTimersByTime(5000);
		expect(repaint).toHaveBeenCalledTimes(3);
	} finally {
		view.dispose();
	}
});
