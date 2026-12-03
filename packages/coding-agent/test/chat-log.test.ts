import { type Component, Container, Text, type TUI } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it } from "vitest";
import type { ToolRenderers } from "../src/core/extensions/types.ts";
import { ChatLog } from "../src/modes/interactive/components/chat-log.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const tui = { requestRender: () => {} } as unknown as TUI;

const selfFramed: ToolRenderers = {
	renderShell: "self",
	renderCall: (args) => new Text((args as { name: string }).name, 0, 0),
	renderResult: () => new Container(),
};

const row = (name: string) => new ToolExecutionComponent("t", name, { name }, {}, selfFramed, tui, "/");

const paint = (children: readonly Component[]) => {
	const log = new ChatLog();
	for (const child of children) log.addChild(child);
	return log.render(40).map((line) => line.trim());
};

describe("ChatLog", () => {
	beforeAll(() => initTheme("dark"));

	it("stacks consecutive tool rows, even across blocks that draw nothing", () => {
		expect(paint([row("a"), new Container(), row("b"), row("c")])).toEqual(["", "a", "b", "c"]);
	});

	it("keeps the gap after any other visible block", () => {
		expect(paint([row("a"), new Text("prose", 0, 0), row("b")])).toEqual(["", "a", "prose", "", "b"]);
	});

	it("separates a multi-line tool row from the rows around it", () => {
		expect(paint([row("a"), row("block\nbody"), row("b"), row("c")])).toEqual([
			"",
			"a",
			"",
			"block",
			"body",
			"",
			"b",
			"c",
		]);
		expect(paint([row("one\nbody"), row("two\nbody")])).toEqual(["", "one", "body", "", "two", "body"]);
	});
});
