/**
 * A highlight that sweeps across running text, adapted from opencode's TUI shimmer.
 *
 * The text rests in a weak color while a soft window of a brighter color crosses it: a short leading
 * edge, a long trailing glow, and an eased motion that enters before the first cell and leaves past
 * the last. {@link shimmerText} paints one frame from a timestamp, so it holds no state.
 *
 * Tool renderers animate it with {@link shimmerFrame}: each draw that shows a shimmer schedules one
 * redraw of its row. A row that settles, or is no longer drawn, schedules nothing more, so the
 * animation stops by itself without a cleanup hook.
 */

import { type Color, type Component, mixColors, rgbColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "../theme/theme.ts";

/** About 20 frames a second: the window moves a cell or two per frame, which its soft edges hide. */
const FRAME_MS = 50;
const MIN_SWEEP_MS = 1200;
/** Cells per second the window crosses long text at, so wide rows do not flash past. */
const SWEEP_CELLS_PER_SECOND = 40;
const HEAD_CELLS = 4;
const TAIL_CELLS = 18;

const graphemes = new Intl.Segmenter();

const clamp = (value: number) => Math.max(0, Math.min(1, value));
/** Clamped on output too: just below 1 the polynomial rounds above 1 (e.g. 1.000000000000002), which `mixColors` rejects. */
const smootherstep = (value: number) => clamp(value * value * value * (value * (value * 6 - 15) + 10));

/** Accelerate over the first fifth, cross at constant speed, then decelerate over the last fifth. */
function coast(progress: number): number {
	const ramp = 0.2;
	if (progress < ramp) return (progress * progress) / (2 * ramp * (1 - ramp));
	if (progress > 1 - ramp) return 1 - ((1 - progress) * (1 - progress)) / (2 * ramp * (1 - ramp));
	return (progress - ramp / 2) / (1 - ramp);
}

/** Brightness of a cell relative to the window's front: a sharp rise ahead of it, a long fade behind. */
function intensityAt(cell: number, front: number): number {
	const distance = front - cell;
	return distance < 0
		? smootherstep(clamp(1 + distance / HEAD_CELLS))
		: smootherstep(clamp(1 - distance / TAIL_CELLS));
}

/** Rest at muted text; peak beyond normal text, toward the background's opposite. */
function shimmerColors(theme: Theme): { base: Color; peak: Color } {
	const { muted, text } = theme.colors;
	const extreme = theme.appearance === "dark" ? rgbColor(255, 255, 255) : rgbColor(0, 0, 0);
	return { base: muted, peak: mixColors(text, extreme, 0.45) };
}

/** Paint `text` as it looks `timeMs` into the sweep. Plain text in, styled text of the same width out. */
export function shimmerText(text: string, theme: Theme, timeMs: number): string {
	const cells = Array.from(graphemes.segment(text), ({ segment }) => segment);
	const span = cells.length + HEAD_CELLS + TAIL_CELLS;
	const sweepMs = Math.max(MIN_SWEEP_MS, (span / SWEEP_CELLS_PER_SECOND) * 1000);
	const front = -HEAD_CELLS + coast((timeMs % sweepMs) / sweepMs) * span;
	const { base, peak } = shimmerColors(theme);
	return cells
		.map((cell, index) =>
			cell.trim() ? theme.style(cell, { fg: mixColors(base, peak, intensityAt(index, front)) }) : cell,
		)
		.join("");
}

/** Renderer state that {@link shimmerFrame} keeps between draws. */
export interface ShimmerState {
	shimmerRedraw?: ReturnType<typeof setTimeout>;
}

/**
 * Call while drawing a shimmer, not while building the component: the next frame is scheduled only
 * for text that is actually on screen. Returns the timestamp to paint with.
 */
export function shimmerFrame(state: ShimmerState, redraw: () => void): number {
	if (!state.shimmerRedraw) {
		state.shimmerRedraw = setTimeout(() => {
			state.shimmerRedraw = undefined;
			redraw();
		}, FRAME_MS);
		// An abandoned row must not keep the process alive.
		state.shimmerRedraw.unref?.();
	}
	return Date.now();
}

/**
 * One line: an already styled `prefix` (indent, icon), then `text` shimmering while it is drawn.
 * The text is shortened to the width before painting, so the sweep crosses only what is visible.
 */
export function shimmerLine(
	prefix: string,
	text: string,
	theme: Theme,
	state: ShimmerState,
	redraw: () => void,
): Component {
	return {
		render(width) {
			const room = width - visibleWidth(prefix);
			if (room <= 0) return [truncateToWidth(prefix, width)];
			return [prefix + shimmerText(truncateToWidth(text, room), theme, shimmerFrame(state, redraw))];
		},
		invalidate() {},
	};
}
