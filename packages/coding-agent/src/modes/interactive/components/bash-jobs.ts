/** Shows session-owned Bash jobs without ever fetching their output. */
import { type Component, type KeybindingsManager, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { type BashJobRow, type BashJobs, bashJobStatus } from "../../../core/tools/bash-jobs.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { theme } from "../theme/theme.ts";
import { rawKeyHint } from "./keybinding-hints.ts";

export const BASH_JOBS_WIDGET = "builtin:bash-jobs";

export function createBashJobsWidget(jobs: BashJobs, requestRender: () => void): Component & { dispose(): void } {
	return {
		render(width) {
			const count = jobs.runningCount;
			if (count === 0) return [];
			const text = `${count} shell ${count === 1 ? "job" : "jobs"} running · /jobs`;
			return [theme.fg("muted", truncateToWidth(text, width))];
		},
		invalidate() {},
		dispose: jobs.subscribe(requestRender),
	};
}

const MAX_VISIBLE_JOBS = 10;

type JobsViewSource = Pick<BashJobs, "rows" | "subscribe" | "requestStop">;

export class BashJobsView implements Component {
	private readonly jobs: JobsViewSource;
	private readonly keybindings: KeybindingsManager;
	private readonly requestRender: () => void;
	private readonly done: () => void;
	private readonly unsubscribe: () => void;
	private readonly terminalRows: () => number;
	private rows: BashJobRow[] = [];
	private selectedId: string | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;

	constructor(
		jobs: JobsViewSource,
		keybindings: KeybindingsManager,
		requestRender: () => void,
		terminalRows: () => number,
		done: () => void,
	) {
		this.jobs = jobs;
		this.keybindings = keybindings;
		this.requestRender = requestRender;
		this.terminalRows = terminalRows;
		this.done = done;
		this.unsubscribe = jobs.subscribe(() => {
			this.refreshTimer();
			this.requestRender();
		});
		this.refreshTimer();
	}

	private refreshTimer(): void {
		if (this.jobs.rows().some((row) => row.status.kind === "running")) {
			this.timer ??= setInterval(this.requestRender, 1000);
		} else {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	render(width: number): string[] {
		this.rows = this.jobs.rows();
		const selected = Math.max(
			0,
			this.rows.findIndex((row) => row.id === this.selectedId),
		);
		this.selectedId = this.rows[selected]?.id;
		const hint = (stop: boolean) => {
			const close = rawKeyHint(this.keybindings.getKeys("tui.select.cancel").join("/"), "close");
			const stopKeys = this.keybindings.getKeys("app.jobs.stop");
			return stop && stopKeys.length > 0 ? `${rawKeyHint(stopKeys.join("/"), "stop selected")} · ${close}` : close;
		};
		if (this.rows.length === 0) {
			return [theme.fg("muted", "No background shell jobs in this session."), hint(false)].map((line) =>
				truncateToWidth(line, width),
			);
		}
		const now = performance.now();
		const visible = Math.max(1, Math.min(MAX_VISIBLE_JOBS, this.terminalRows() - 7));
		const first = Math.max(0, Math.min(selected - Math.floor(visible / 2), this.rows.length - visible));
		const statusWidth = Math.min(13, Math.max(6, width - 20));
		const commandWidth = Math.max(1, width - statusWidth - 13);
		const rowText = (marker: string, command: string, status: string, elapsed: string) =>
			truncateToWidth(
				`${marker}${column(command, commandWidth)}  ${column(status, statusWidth)}  ${elapsed}`,
				width,
			);
		const lines = [theme.fg("dim", rowText("  ", "COMMAND", "STATUS", "ELAPSED"))];
		for (const row of this.rows.slice(first, first + visible)) {
			const isSelected = row.id === this.selectedId;
			const command = stripAnsi(row.command)
				.replace(/\s+/gu, " ")
				.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "");
			const line = rowText(
				isSelected ? "> " : "  ",
				command,
				bashJobStatus(row.status),
				formatElapsed((row.endedAt ?? now) - row.startedAt),
			);
			lines.push(isSelected ? theme.fg("accent", line) : line);
		}
		const position = this.rows.length > visible ? ` · ${selected + 1}/${this.rows.length}` : "";
		lines.push(truncateToWidth(`${hint(this.rows.some((row) => row.status.kind === "running"))}${position}`, width));
		return lines;
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.done();
			this.requestRender();
			return;
		}
		const selected = this.rows.findIndex((row) => row.id === this.selectedId);
		if (selected === -1) return;
		if (this.keybindings.matches(data, "app.jobs.stop")) {
			const row = this.rows[selected];
			if (row.status.kind === "running") this.jobs.requestStop(row.id);
			return;
		}
		const up = this.keybindings.matches(data, "tui.select.up");
		if (!up && !this.keybindings.matches(data, "tui.select.down")) return;
		const next = Math.max(0, Math.min(this.rows.length - 1, selected + (up ? -1 : 1)));
		this.selectedId = this.rows[next]?.id;
		this.requestRender();
	}

	invalidate(): void {}

	dispose(): void {
		this.unsubscribe();
		clearInterval(this.timer);
		this.timer = undefined;
	}
}

function column(text: string, width: number): string {
	const clipped = truncateToWidth(text, width);
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}
