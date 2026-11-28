import { type Component, Container } from "@earendil-works/pi-tui";
import { ToolExecutionComponent } from "./tool-execution.ts";

/**
 * The conversation transcript. A run of consecutive self-framed tool rows stacks like a list, without the blank line
 * each such row otherwise opens with; any other visible block between two rows keeps the gap. Blocks that draw
 * nothing, such as an assistant message holding only tool calls, do not separate rows.
 *
 * This is decided while drawing because what separates two rows can change after they are added, e.g. a hidden
 * thinking block that starts showing.
 */
export class ChatLog extends Container {
	override render(width: number): readonly string[] {
		let afterToolRow = false;
		return this.renderChildren(width, (child: Component) => {
			const toolRow = child instanceof ToolExecutionComponent && child.isSelfFramed() ? child : undefined;
			toolRow?.setStacked(afterToolRow);
			const lines = child.render(width);
			if (lines.length > 0) afterToolRow = toolRow !== undefined;
			return lines;
		});
	}
}
