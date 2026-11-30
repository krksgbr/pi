import { fauxAssistantMessage, type Usage } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./suite/harness.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

describe("Branch summary extensions", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("seeds a new root with caller-supplied context without invoking the summarizer", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const { session, sessionManager: manager } = harness;
		manager.appendMessage(userMsg("old prompt"));
		const oldLeaf = manager.appendMessage(assistantMsg("old reply"));
		const rootSummary = "\nExact handoff text.\n";

		const result = await session.navigateTree({ rootSummary });

		expect(result).toMatchObject({
			cancelled: false,
			summaryEntry: { type: "branch_summary", parentId: null, fromId: oldLeaf, summary: rootSummary },
		});
		expect(result.editorText).toBeUndefined();
		expect(session.messages).toEqual([expect.objectContaining({ role: "branchSummary", summary: rootSummary })]);
		await session.navigateTree(oldLeaf);
		expect(session.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
	});

	it("does not write a root branch when abort signals a pending tree hook", async () => {
		const entered = Promise.withResolvers<AbortSignal>();
		const resume = Promise.withResolvers<void>();
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_before_tree", async ({ signal }) => {
						entered.resolve(signal);
						await resume.promise;
					});
				},
			],
		});
		harnesses.push(harness);
		const { session, sessionManager: manager } = harness;
		manager.appendMessage(userMsg("old prompt"));
		const oldLeaf = manager.appendMessage(assistantMsg("old reply"));

		const pending = session.navigateTree({ rootSummary: "Must not persist" });
		const signal = await entered.promise;
		session.abortBranchSummary();
		resume.resolve();

		await expect(pending).resolves.toMatchObject({ cancelled: true, aborted: true });
		expect(signal.aborted).toBe(true);
		expect(manager.getLeafId()).toBe(oldLeaf);
		expect(manager.getTree()).toHaveLength(1);
	});

	it("persists extension-provided summary usage in session totals", async () => {
		const usage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
		};
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_before_tree", () => ({
						summary: {
							summary: "Summary provided by extension",
							usage,
						},
					}));
				},
			],
		});
		harnesses.push(harness);

		const targetId = harness.sessionManager.appendMessage(userMsg("first branch"));
		harness.sessionManager.appendMessage(assistantMsg("first reply"));
		harness.sessionManager.appendMessage(userMsg("abandoned branch work"));
		const sourceId = harness.sessionManager.appendMessage(assistantMsg("abandoned reply"));

		const result = await harness.session.navigateTree(targetId, { summarize: true });
		const summaryEntry = result.summaryEntry;

		expect(summaryEntry?.type).toBe("branch_summary");
		// The target is the root entry, so the summary attaches to the root's parent.
		expect(summaryEntry?.parentId).toBeNull();
		expect(summaryEntry?.fromId).toBe(sourceId);
		expect(summaryEntry?.fromHook).toBe(true);
		expect(summaryEntry?.summary).toBe("Summary provided by extension");
		expect(summaryEntry?.usage).toEqual(usage);

		const stats = harness.session.getSessionStats();
		expect(stats.tokens).toEqual({ input: 12, output: 22, cacheRead: 30, cacheWrite: 40, total: 104 });
		expect(stats.cost).toBe(1);
	});

	it("uses the configured summarization model and thinking level", async () => {
		let requestModelId: string | undefined;
		let requestThinkingLevel: string | undefined;
		const harness = await createHarness({
			models: [{ id: "active" }, { id: "summary", reasoning: true }],
			settings: {
				summarization: {
					model: "faux/summary",
					thinkingLevel: "high",
				},
			},
		});
		harnesses.push(harness);
		harness.faux.setResponses([
			(_context, options, _state, model) => {
				requestModelId = model.id;
				requestThinkingLevel = options?.reasoning;
				return fauxAssistantMessage("Configured branch summary");
			},
		]);

		const targetId = harness.sessionManager.appendMessage(userMsg("first branch"));
		harness.sessionManager.appendMessage(assistantMsg("first reply"));
		harness.sessionManager.appendMessage(userMsg("abandoned branch work"));
		harness.sessionManager.appendMessage(assistantMsg("abandoned reply"));

		const result = await harness.session.navigateTree(targetId, { summarize: true });

		expect(result.summaryEntry?.summary).toContain("Configured branch summary");
		expect(requestModelId).toBe("summary");
		expect(requestThinkingLevel).toBe("high");
	});

	it("uses the configured summarization model and thinking level for compaction", async () => {
		let requestModelId: string | undefined;
		let requestThinkingLevel: string | undefined;
		const harness = await createHarness({
			models: [{ id: "active" }, { id: "summary", reasoning: true }],
			settings: {
				compaction: { keepRecentTokens: 1 },
				summarization: {
					model: "faux/summary",
					thinkingLevel: "high",
				},
			},
		});
		harnesses.push(harness);
		harness.faux.setResponses([
			(_context, options, _state, model) => {
				requestModelId = model.id;
				requestThinkingLevel = options?.reasoning;
				return fauxAssistantMessage("Configured compaction summary");
			},
			(_context, options, _state, model) => {
				requestModelId = model.id;
				requestThinkingLevel = options?.reasoning;
				return fauxAssistantMessage("Configured compaction turn summary");
			},
		]);

		harness.sessionManager.appendMessage(userMsg("first message"));
		harness.sessionManager.appendMessage(assistantMsg("first reply"));
		harness.sessionManager.appendMessage(userMsg("second message"));
		harness.sessionManager.appendMessage(assistantMsg("second reply"));

		const result = await harness.session.compact();

		expect(result.summary).toContain("Configured compaction summary");
		expect(requestModelId).toBe("summary");
		expect(requestThinkingLevel).toBe("high");
	});
});
