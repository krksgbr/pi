import {
	Box,
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	MouseRegion,
	Spacer,
	Text,
	TruncatedText,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import type { CompactionSummaryMessage } from "../../../core/messages.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { keyText } from "./keybinding-hints.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

/** A compact transcript notice that expands into the full Markdown compaction summary. */
export class CompactionSummaryMessageComponent extends Box {
	private expanded = false;
	private message: CompactionSummaryMessage;
	private markdownTheme: MarkdownTheme;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;

	constructor(
		message: CompactionSummaryMessage,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super(outputPad, 0);
		this.message = message;
		this.markdownTheme = markdownTheme;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;
		this.updateDisplay();
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.updateDisplay();
	}

	setOutputPad(outputPad: number): void {
		this.setPaddingX(outputPad);
	}

	override invalidate(): void {
		super.invalidate();
		this.updateDisplay();
	}

	private updateDisplay(): void {
		this.clear();
		const tokenStr = this.message.tokensBefore.toLocaleString();
		let content: Component;

		if (this.expanded) {
			const summary = new Container();
			const label = theme.fg("customMessageLabel", theme.bold("[compaction]"));
			summary.addChild(new Text(label, 0, 0));
			summary.addChild(new Spacer(1));
			const header = `**Compacted from ${tokenStr} tokens**\n\n`;
			const transform = createMarkdownTransform(
				"summary",
				() => false,
				this.markdownTransformers,
				this.messageId,
				this.timestamp,
			);
			summary.addChild(
				new Markdown(
					this.message.summary,
					0,
					0,
					this.markdownTheme,
					{ color: (text: string) => theme.fg("customMessageText", text) },
					// Transformers see only the summary content, not Pi's header.
					{ transform: (markdown, width) => header + transform(markdown, width) },
				),
			);
			content = summary;
		} else {
			const expandKey = keyText("app.tools.expand");
			const hint = expandKey ? ` (${expandKey} to expand)` : "";
			content = new TruncatedText(theme.fg("muted", `Compacted from ${tokenStr} tokens${hint}`));
		}

		const region = new MouseRegion(content, (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			this.setExpanded(!this.expanded);
			return { handled: true };
		});
		this.setBgFn(this.expanded ? (text) => theme.bg("customMessageBg", text) : undefined);
		if (this.expanded) {
			const paddedSummary = new Box(0, 1);
			paddedSummary.addChild(region);
			this.addChild(paddedSummary);
		} else {
			this.addChild(region);
		}
	}
}
