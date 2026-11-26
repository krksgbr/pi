import { fauxAssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, getUserTexts, type Harness } from "./harness.ts";

function gate<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function seedHistory(harness: Harness): void {
	harness.sessionManager.appendMessage({ role: "user", content: "old question", timestamp: Date.now() - 2000 });
	harness.sessionManager.appendMessage(fauxAssistantMessage("old answer", { timestamp: Date.now() - 1000 }));
	harness.session.refreshContext();
}

const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "raw-original" }];

describe("idle input admission", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		for (const harness of harnesses) harness.cleanup();
	});

	it.each(["submit", "abort"] as const)("can %s input while extension startup is pending", async (mode) => {
		const startupEntered = gate<void>();
		const releaseStartup = gate<void>();
		let ready = false;
		let inputCalls = 0;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", async () => {
						startupEntered.resolve();
						await releaseStartup.promise;
					});
				},
				(pi) => {
					pi.on("session_start", () => {
						ready = true;
					});
					pi.on("input", () => {
						inputCalls++;
						if (!ready) throw new Error("input ran before session_start");
						return { action: "transform", text: "transformed" };
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("reply")]);
		const startup = harness.session.bindExtensions({});
		await startupEntered.promise;
		const execution = harness.session.prompt("early input").catch((error: unknown) => error);
		try {
			expect(inputCalls).toBe(0);
			expect(harness.session.isInputPending).toBe(true);
			if (mode === "abort") {
				await harness.session.abort();
				expect(await execution).toBeInstanceOf(Error);
			}
		} finally {
			releaseStartup.resolve();
			await startup;
			await execution;
		}
		expect(inputCalls).toBe(mode === "abort" ? 0 : 1);
		expect(getUserTexts(harness)).toEqual(mode === "abort" ? [] : ["transformed"]);
		expect(harness.eventsOfType("input_admission_end")).toEqual([
			expect.objectContaining({ outcome: mode === "abort" ? "cancelled" : "admitted", text: "early input" }),
		]);
	});

	it("owns A through real faux-provider compaction; B/C cannot bypass it", async () => {
		const summaryStarted = gate<void>();
		const summary = gate<void>();
		const preparedTexts: string[][] = [];
		const harness = await createHarness({
			settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => (event.text === "A" ? { action: "compact" } : { action: "continue" }));
					pi.on("session_before_compact", (event) => {
						preparedTexts.push(
							event.branchEntries.flatMap((entry) =>
								entry.type === "message" ? [getMessageText(entry.message)] : [],
							),
						);
					});
				},
			],
		});
		harnesses.push(harness);
		seedHistory(harness);
		harness.setResponses([
			async () => {
				summaryStarted.resolve();
				await summary.promise;
				return fauxAssistantMessage("history summary");
			},
			fauxAssistantMessage("reply A"),
			fauxAssistantMessage("reply B"),
			fauxAssistantMessage("reply C"),
		]);
		const execution = harness.session.prompt("A");
		await summaryStarted.promise;
		expect(harness.session.isInputPending).toBe(true);
		expect(harness.session.isCompacting).toBe(true);
		await expect(harness.session.prompt("B")).rejects.toThrow("admission is pending");
		await expect(harness.session.steer("C")).rejects.toThrow("admission is pending");
		expect(preparedTexts).toEqual([["old question", "old answer"]]);
		let pendingAtCompactionEnd = false;
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end") pendingAtCompactionEnd = harness.session.isInputPending;
		});
		summary.resolve();
		await execution;
		await harness.session.prompt("B");
		await harness.session.prompt("C");
		expect(pendingAtCompactionEnd).toBe(true);
		expect(getUserTexts(harness).filter((text) => ["A", "B", "C"].includes(text))).toEqual(["A", "B", "C"]);
		expect(harness.eventsOfType("input_admission_end").map((event) => event.outcome)).toEqual([
			"admitted",
			"admitted",
			"admitted",
		]);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it.each(["cancel", "throw", "abort", "shutdown", "invalidate", "dispose"] as const)(
		"%s while awaiting input sends nothing and returns original text/images",
		async (mode) => {
			const entered = gate<void>();
			const release = gate<void>();
			const harness = await createHarness({
				extensionFactories: [
					(pi) => {
						pi.on("input", async (_event, ctx) => {
							entered.resolve();
							await release.promise;
							if (mode === "throw") throw new Error("input defect");
							if (mode === "shutdown") ctx.shutdown();
							return { action: mode === "cancel" ? "cancel" : "continue" };
						});
					},
				],
			});
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("must not send")]);
			const execution = harness.session.prompt("A", { images }).catch((error: unknown) => error);
			await entered.promise;
			if (mode === "abort") await harness.session.abort();
			if (mode === "invalidate") harness.session.extensionRunner.invalidate();
			if (mode === "dispose") harness.session.dispose();
			release.resolve();
			expect(await execution).toBeInstanceOf(Error);
			expect(harness.eventsOfType("input_admission_end")).toEqual([
				expect.objectContaining({ outcome: "cancelled", text: "A", images }),
			]);
			expect(harness.eventsOfType("agent_start")).toHaveLength(0);
			expect(getUserTexts(harness)).toEqual([]);
			expect(harness.getPendingResponseCount()).toBe(1);
		},
	);
});
