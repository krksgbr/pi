import { fauxAssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import type { EditorComponent, TUI } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import type { AgentSessionServices } from "../src/core/agent-session-services.ts";
import type { InputEventResult } from "../src/core/extensions/types.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { createHarness, getUserTexts, type Harness } from "./suite/harness.ts";

type ModeInternals = {
	isInitialized: boolean;
	editor: EditorComponent;
	defaultEditor: EditorComponent & { onEscape?: () => void };
	ui: TUI;
	editorImages: ImageContent[];
	unrestoredInputDrafts: Array<{ text: string; images?: ImageContent[] }>;
	compactionQueuedMessages: Array<{ text: string }>;
	setupKeyHandlers(): void;
	setupEditorSubmitHandler(): void;
	subscribeToAgent(): void;
	promptFromEditor(text: string, options?: { images?: ImageContent[] }): Promise<void>;
	flushCompactionQueue(): Promise<void>;
	queueCompactionMessage(text: string, mode: "steer" | "followUp"): void;
	getUserInput(): Promise<string>;
	renderCurrentSessionState(): void;
	createExtensionUIContext(): { setEditorText(text: string): void };
};

function gate<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function attachMode(harness: Harness) {
	initTheme("dark");
	const runtime = new AgentSessionRuntime(
		harness.session,
		{
			cwd: harness.tempDir,
			agentDir: harness.tempDir,
		} as AgentSessionServices,
		async () => {
			throw new Error("No replacement runtime in this fixture");
		},
	);
	const terminal = new VirtualTerminal(100, 30);
	const mode = new InteractiveMode(runtime, { terminal });
	const native = mode as unknown as ModeInternals;
	native.isInitialized = true;
	native.setupKeyHandlers();
	native.setupEditorSubmitHandler();
	native.subscribeToAgent();
	native.ui.addChild(native.editor);
	native.ui.setFocus(native.editor);
	native.ui.start();
	return { mode, native, terminal };
}

function seedHistory(harness: Harness) {
	harness.sessionManager.appendMessage({ role: "user", content: "old question", timestamp: Date.now() - 2000 });
	harness.sessionManager.appendMessage(fauxAssistantMessage("old answer", { timestamp: Date.now() - 1000 }));
	harness.session.refreshContext();
}

const images: ImageContent[] = [{ type: "image", data: "original-initial-image", mimeType: "image/png" }];

describe("native TUI input admission", () => {
	const cleanup: Array<() => void> = [];
	afterEach(() => {
		vi.restoreAllMocks();
		for (const close of cleanup.splice(0)) close();
	});

	it("queues B/C during A's compaction and delivers A/B/C once, without touching newly typed D", async () => {
		const started = gate<void>();
		const release = gate<void>();
		const harness = await createHarness({
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => (event.text === "A" ? { action: "compact" } : { action: "continue" }));
				},
			],
		});
		const { mode, native, terminal } = attachMode(harness);
		cleanup.push(() => {
			mode.stop();
			harness.cleanup();
		});
		seedHistory(harness);
		harness.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("summary");
			},
			fauxAssistantMessage("reply A"),
			fauxAssistantMessage("reply queued"),
			fauxAssistantMessage("reply C"),
		]);
		const execution = native.promptFromEditor("A");
		await started.promise;
		terminal.sendInput("B");
		terminal.sendInput("\r");
		terminal.sendInput("C");
		terminal.sendInput("\r");
		terminal.sendInput("D");
		expect(native.compactionQueuedMessages.map((message) => message.text)).toEqual(["B", "C"]);
		expect(getUserTexts(harness)).toEqual(["old question"]);
		release.resolve();
		await execution;
		await vi.waitFor(() =>
			expect(getUserTexts(harness).filter((text) => ["A", "B", "C"].includes(text))).toEqual(["A", "B", "C"]),
		);
		await harness.session.waitForIdle();
		expect(native.compactionQueuedMessages).toEqual([]);
		expect(native.editor.getText()).toBe("D");
	});

	it.each(["cancel", "defect", "abort", "shutdown", "compaction-failure", "compaction-abort"] as const)(
		"%s sends nothing and restores A/B/C/D plus raw initial images",
		async (failure) => {
			const entered = gate<void>();
			const release = gate<void>();
			let action: InputEventResult = { action: "continue" };
			const capturedImages: Array<ImageContent[] | undefined> = [];
			const compacting = failure.startsWith("compaction");
			const harness = await createHarness({
				settings: { compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } },
				extensionFactories: [
					(pi) => {
						pi.on("input", async (event, ctx) => {
							capturedImages.push(event.images);
							if (event.text !== "A") return { action: "handled" };
							if (compacting) return { action: "compact" };
							entered.resolve();
							await release.promise;
							if (failure === "defect") throw new Error("input defect");
							if (failure === "shutdown") ctx.shutdown();
							return action;
						});
					},
				],
			});
			const { mode, native, terminal } = attachMode(harness);
			cleanup.push(() => {
				mode.stop();
				harness.cleanup();
			});
			if (compacting) seedHistory(harness);
			harness.setResponses([
				async () => {
					entered.resolve();
					await release.promise;
					throw new Error("summary provider failure");
				},
				fauxAssistantMessage("must not send A"),
			]);
			const execution = native.promptFromEditor("A", { images }).catch((error: unknown) => error);
			await entered.promise;
			terminal.sendInput("B");
			terminal.sendInput("\r");
			terminal.sendInput("C");
			terminal.sendInput("\r");
			terminal.sendInput("D");
			if (failure === "cancel") action = { action: "cancel" };
			if (failure === "abort" || failure === "compaction-abort") native.defaultEditor.onEscape?.();
			release.resolve();
			expect(await execution).toBeInstanceOf(Error);
			expect(native.editor.getText()).toBe("A\n\nB\n\nC\n\nD");
			expect(native.editorImages).toEqual(images);
			expect(native.unrestoredInputDrafts).toEqual([]);
			expect(native.compactionQueuedMessages).toEqual([]);
			expect(harness.eventsOfType("agent_start")).toHaveLength(0);
			expect(harness.eventsOfType("message_start").filter((event) => event.message.role === "user")).toHaveLength(0);
			if (failure !== "shutdown") {
				const restoredText = native.editor.getText();
				native.editor.setText("");
				await native.promptFromEditor(restoredText);
				expect(capturedImages.at(-1)).toEqual(images);
			}
		},
	);

	it("retains a failed restoration and never sends it automatically", async () => {
		const entered = gate<void>();
		const release = gate<void>();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async () => {
						entered.resolve();
						await release.promise;
						return { action: "cancel" };
					});
				},
			],
		});
		const { mode, native, terminal } = attachMode(harness);
		cleanup.push(() => {
			mode.stop();
			harness.cleanup();
		});
		const execution = native.promptFromEditor("A", { images }).catch((error: unknown) => error);
		await entered.promise;
		terminal.sendInput("B");
		terminal.sendInput("\r");
		terminal.sendInput("C");
		terminal.sendInput("\r");
		terminal.sendInput("D");
		const failRestore = () => {
			throw new Error("editor unavailable");
		};
		const setText = vi
			.spyOn(native.editor, "setText")
			.mockImplementationOnce(failRestore)
			.mockImplementationOnce(failRestore);
		release.resolve();
		await execution;
		expect(native.unrestoredInputDrafts.map((draft) => draft.text)).toEqual(["A", "B", "C"]);
		await native.flushCompactionQueue();
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
		terminal.sendInput("\r");
		expect(native.editor.getText()).toBe("");
		expect(native.unrestoredInputDrafts.map((draft) => draft.text)).toEqual(["A", "B", "C", "D"]);
		expect(setText).toHaveBeenCalledTimes(2);
		terminal.sendInput("\r");
		expect(native.unrestoredInputDrafts).toEqual([]);
		expect(native.editor.getText()).toBe("A\n\nB\n\nC\n\nD");
		expect(native.editorImages).toEqual(images);
		expect(harness.eventsOfType("agent_start")).toHaveLength(0);
	});
	it.each(["manual compaction", "handled input"] as const)(
		"forwards C after B's admission, before B settles after %s",
		async (entry) => {
			const ownerStarted = gate<void>();
			const releaseOwner = gate<void>();
			const bStarted = gate<void>();
			const releaseB = gate<void>();
			const harness = await createHarness({
				settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("input", async (event) => {
							if (event.text !== "A") return { action: "continue" };
							ownerStarted.resolve();
							await releaseOwner.promise;
							return { action: "handled" };
						});
					},
				],
			});
			const { mode, native, terminal } = attachMode(harness);
			cleanup.push(() => {
				mode.stop();
				harness.cleanup();
			});
			seedHistory(harness);
			const responses = [
				async () => {
					bStarted.resolve();
					await releaseB.promise;
					return fauxAssistantMessage("reply B");
				},
				fauxAssistantMessage("reply C"),
			];
			harness.setResponses(
				entry === "manual compaction"
					? [
							async () => {
								ownerStarted.resolve();
								await releaseOwner.promise;
								return fauxAssistantMessage("summary");
							},
							...responses,
						]
					: responses,
			);
			const owner = entry === "manual compaction" ? harness.session.compact() : native.promptFromEditor("A");
			await ownerStarted.promise;
			terminal.sendInput("B");
			terminal.sendInput("\r");
			terminal.sendInput("C");
			terminal.sendInput("\r");
			releaseOwner.resolve();
			await bStarted.promise;
			try {
				await vi.waitFor(() =>
					expect(harness.eventsOfType("queue_update").some((event) => event.steering.includes("C"))).toBe(true),
				);
				expect(native.compactionQueuedMessages).toEqual([]);
				expect(getUserTexts(harness)).toContain("B");
			} finally {
				releaseB.resolve();
				await owner;
				await harness.session.waitForIdle();
			}
			expect(getUserTexts(harness).filter((text) => ["A", "B", "C"].includes(text))).toEqual(["B", "C"]);
		},
	);

	it("reports a queued execution rejection after native admission without restoring admitted input", async () => {
		const rejection = gate<void>();
		const harness = await createHarness();
		const { mode, native } = attachMode(harness);
		cleanup.push(() => {
			mode.stop();
			harness.cleanup();
		});
		const showError = vi.spyOn(mode, "showError");
		vi.spyOn(harness.session, "prompt").mockImplementationOnce(async (_text, options) => {
			options?.preflightResult?.("started");
			await rejection.promise;
			throw new Error("late execution rejection");
		});
		native.queueCompactionMessage("B", "steer");
		await native.flushCompactionQueue();
		expect(native.compactionQueuedMessages).toEqual([]);
		expect(showError).not.toHaveBeenCalled();
		rejection.resolve();
		await vi.waitFor(() =>
			expect(showError).toHaveBeenCalledWith("Queued input execution failed: late execution rejection"),
		);
		expect(native.editor.getText()).toBe("");
	});
	it.each(["Ctrl+C", "session reset", "extension clear"] as const)(
		"drops restored attachments on %s before an unrelated submission",
		async (discard) => {
			const captured: Array<{ text: string; images?: ImageContent[] }> = [];
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("input", (event) => {
							captured.push({ text: event.text, images: event.images });
							return { action: event.text === "A" ? "cancel" : "handled" };
						});
					},
				],
			});
			const { mode, native, terminal } = attachMode(harness);
			cleanup.push(() => {
				mode.stop();
				harness.cleanup();
			});
			await expect(native.promptFromEditor("A", { images })).rejects.toThrow("Input cancelled");
			expect(native.editor.getText()).toBe("A");
			expect(native.editorImages).toEqual(images);
			if (discard === "Ctrl+C") terminal.sendInput("\x03");
			else if (discard === "extension clear") native.createExtensionUIContext().setEditorText("");
			else {
				native.renderCurrentSessionState();
				native.editor.setText("");
			}
			expect(native.editorImages).toEqual([]);
			expect(native.unrestoredInputDrafts).toEqual([]);
			terminal.sendInput("B");
			terminal.sendInput("\r");
			await native.promptFromEditor(await native.getUserInput());
			expect(captured).toEqual([
				{ text: "A", images },
				{ text: "B", images: undefined },
			]);
		},
	);
});
