import { type Component, Container } from "@earendil-works/pi-tui";
import { ToolExecutionComponent } from "./tool-execution.ts";

/**
 * The conversation transcript. Consecutive one-line self-framed tool rows stack like a list, without the blank line
 * each such row otherwise opens with. A taller tool row, such as a script with nested calls or a message sent to a
 * subagent, is a block: it keeps the blank line above it, and the next tool row keeps its own instead of stacking
 * against it. Other components bring their own spacing. Any other visible block between two rows keeps the gap; blocks
 * that draw nothing, such as an assistant message holding only tool calls, do not separate rows.
 *
 * This is decided while drawing because what separates two rows, and how tall a row is, can change after they are
 * added: a hidden thinking block that starts showing, or a running call whose live output appears and folds away.
 */
export class ChatLog extends Container {
	override render(width: number): readonly string[] {
		let afterToolLine = false;
		return this.renderChildren(width, (child: Component) => {
			const toolRow = child instanceof ToolExecutionComponent && child.isSelfFramed() ? child : undefined;
			toolRow?.setStacked(afterToolLine);
			const lines = child.render(width);
			if (lines.length > 0) afterToolLine = toolRow?.isLine() ?? false;
			return lines;
		});
	}
}
