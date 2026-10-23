import type { EditorComponent } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { type Component, Container, type Focusable, type TUI } from "../../tui/src/tui.ts";
import { TuiMainScreen } from "../../tui/src/tui-main-screen.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { EditorFactory } from "../src/core/extensions/types.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

class TestFocusableComponent implements Component, Focusable {
	focused = false;
	private readonly label: string;
	private text = "";

	constructor(label: string) {
		this.label = label;
	}

	handleInput(_data: string): void {}

	getText(): string {
		return this.text;
	}

	setText(text: string): void {
		this.text = text;
	}

	render(): string[] {
		return [this.label];
	}

	invalidate(): void {}
}

async function flushTui(tui: TUI, terminal: VirtualTerminal): Promise<void> {
	tui.requestRender(true);
	await Promise.resolve();
	await terminal.waitForRender();
}

function createFixture() {
	const terminal = new VirtualTerminal(80, 24);
	const ui = new TuiMainScreen(terminal);
	const editorContainer = new Container();
	const editor = new TestFocusableComponent("EDITOR");
	const fakeThis: any = {
		editor: editor as TestFocusableComponent & EditorComponent,
		editorContainer,
		editorComponentFactory: undefined as EditorFactory | undefined,
		defaultEditor: editor as TestFocusableComponent & EditorComponent,
		keybindings: {},
		ui,
		activeStatusIndicator: undefined,
		extensionDialogs: [] as unknown[],
		programStatus: { setBlocked: vi.fn() },
		disposeActiveSelector: vi.fn(),
		extensionDialogs: [] as unknown[],
		programStatus: { setBlocked: vi.fn() },
	};
	// Extension-dialog helpers live on the prototype; bind them to this partial instance.
	for (const method of [
		"pushExtensionDialog",
		"removeExtensionDialog",
		"showTopExtensionDialog",
		"showExtensionSelector",
	] as const) {
		fakeThis[method] = (InteractiveMode as any).prototype[method];
	}
	editorContainer.addChild(editor);
	ui.addChild(editorContainer);
	ui.setFocus(editor);
	ui.start();

	return { terminal, ui, editorContainer, editor, fakeThis };
}

function replaceEditor(fakeThis: ReturnType<typeof createFixture>["fakeThis"], editor: TestFocusableComponent): void {
	const setCustomEditorComponent = (InteractiveMode as any).prototype.setCustomEditorComponent;
	setCustomEditorComponent.call(fakeThis, () => editor as unknown as EditorComponent);
}

describe("InteractiveMode.setCustomEditorComponent", () => {
	beforeAll(() => initTheme("dark"));

	test("keeps an extension confirmation mounted and pending through editor replacement and restoration", async () => {
		const { terminal, ui, editorContainer, editor, fakeThis } = createFixture();
		editor.setText("draft before confirmation");
		const confirm = (InteractiveMode as any).prototype.showExtensionConfirm.call(
			fakeThis,
			"Allow project MCP server pencil?",
			"",
		) as Promise<boolean>;
		let result: boolean | undefined;
		void confirm.then((value) => {
			result = value;
		});
		await flushTui(ui, terminal);

		const selector = editorContainer.children[0];
		expect(selector).toBeDefined();
		expect(ui.getFocusedComponent()).toBe(selector);
		expect(result).toBeUndefined();
		fakeThis.disposeActiveSelector.mockClear();

		const customEditor = new TestFocusableComponent("CUSTOM EDITOR");
		replaceEditor(fakeThis, customEditor);
		expect(fakeThis.editor).toBe(customEditor);
		expect(fakeThis.editorComponentFactory).toBeDefined();
		expect(fakeThis.disposeActiveSelector).not.toHaveBeenCalled();
		expect(editorContainer.children).toEqual([selector]);
		expect(ui.getFocusedComponent()).toBe(selector);
		expect(result).toBeUndefined();

		const setCustomEditorComponent = (InteractiveMode as any).prototype.setCustomEditorComponent;
		setCustomEditorComponent.call(fakeThis, undefined);
		expect(editorContainer.children).toEqual([selector]);
		expect(ui.getFocusedComponent()).toBe(selector);
		expect(fakeThis.editorComponentFactory).toBeUndefined();
		expect(fakeThis.disposeActiveSelector).not.toHaveBeenCalled();
		expect(result).toBeUndefined();

		terminal.sendInput("\n");
		await flushTui(ui, terminal);
		await expect(confirm).resolves.toBe(true);
		expect(editorContainer.children).toEqual([editor]);
		expect(ui.getFocusedComponent()).toBe(editor);
		expect(editor.getText()).toBe("draft before confirmation");
		ui.stop();
	});

	test("preserves non-overlay custom UI and restores the latest editor after it closes", async () => {
		const { terminal, ui, editorContainer, editor, fakeThis } = createFixture();
		editor.setText("custom UI draft");
		let closeCustomUI: (result: string) => void = () => {
			throw new Error("custom UI close callback was not initialized");
		};
		const customUI = new TestFocusableComponent("CUSTOM UI");
		const showExtensionCustom = (InteractiveMode as any).prototype.showExtensionCustom;
		const customUIPromise = showExtensionCustom.call(
			fakeThis,
			(_tui: TUI, _theme: unknown, _keybindings: unknown, done: (result: string) => void) => {
				closeCustomUI = done;
				return customUI;
			},
		) as Promise<string>;
		await Promise.resolve();
		await flushTui(ui, terminal);
		expect(editorContainer.children).toEqual([customUI]);
		expect(ui.getFocusedComponent()).toBe(customUI);

		const replacement = new TestFocusableComponent("REPLACEMENT EDITOR");
		replaceEditor(fakeThis, replacement);
		expect(editorContainer.children).toEqual([customUI]);
		expect(ui.getFocusedComponent()).toBe(customUI);

		closeCustomUI("closed");
		await expect(customUIPromise).resolves.toBe("closed");
		expect(editorContainer.children).toEqual([replacement]);
		expect(ui.getFocusedComponent()).toBe(replacement);
		expect(replacement.getText()).toBe("custom UI draft");
		ui.stop();
	});

	test("replaces a mounted editor normally and transfers its draft", () => {
		const { ui, editorContainer, editor, fakeThis } = createFixture();
		editor.setText("ordinary draft");
		const replacement = new TestFocusableComponent("REPLACEMENT EDITOR");

		replaceEditor(fakeThis, replacement);

		expect(editorContainer.children).toEqual([replacement]);
		expect(ui.getFocusedComponent()).toBe(replacement);
		expect(replacement.getText()).toBe("ordinary draft");
		expect(fakeThis.disposeActiveSelector).toHaveBeenCalledTimes(1);
		ui.stop();
	});
});
