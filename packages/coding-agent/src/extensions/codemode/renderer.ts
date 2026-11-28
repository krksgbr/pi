/**
 * Codemode's interactive transcript row: a `Codemode` header that stays for the row's lifetime, then
 * each recorded nested operation in order as the runtime reports it. The host expands the row as a
 * unit: operations gain their remaining arguments, timing, and cost, followed by the script and output.
 */

import {
	type Component,
	Container,
	indexedColor,
	Spacer,
	Text,
	TruncatedText,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import { formatToolDuration, getTextOutput, replaceTabs, shortenPath, str } from "../../core/tools/render-utils.ts";
import { type ShimmerState, shimmerLine } from "../../modes/interactive/components/shimmer.ts";
import { CodeHighlighter, type Theme } from "../../modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import { sanitizeBinaryOutput } from "../../utils/shell.ts";
import type { CodemodeNestedCall, CodemodeToolDetails, codemodeSchema } from "./tool.ts";

const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;
const UUID = /\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi;
const CREDENTIAL =
	/(?:(?:password|passwd|secret|token|api[-_ ]?key|authorization|credential)\s*[:=]|--(?:password|token|api[-_]?key|secret)\s|\bbearer\s|:\/\/[^\s/]*:[^\s/]*@|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,})/i;

/**
 * The script's state as the header shows it. `active` means a nested call is running and shimmers on
 * its own row; `running` means the script itself is computing between calls, so the header shimmers.
 */
type ScriptStatus = "active" | "running" | "completed" | "failed";

/** Set by `renderResult` and read by the header that `renderCall` returned earlier in the same update. */
type CodemodeRenderState = ShimmerState & { result?: ScriptStatus; scriptHighlighter?: CodeHighlighter };

/** The header aligns with sibling tool rows; nested operations, script, and output sit under it. */
const headerPad = (outputPad: number) => outputPad + 2;
const rowPad = (outputPad: number) => outputPad + 4;

type Args = Record<string, unknown>;

function readArgs(source: string): Args | undefined {
	try {
		const value: unknown = JSON.parse(source);
		if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Args;
	} catch {
		// Arguments are stored as a clipped JSON preview, so a later field may be incomplete.
	}
	return undefined;
}

/** The runtime clips from the right. Only the first, anchored string field is recoverable here. */
function recordedArgs(source: string): Args {
	const complete = readArgs(source);
	if (complete) return complete;
	if (!source.endsWith("...")) return {};
	const field = /^\{"([a-z_]+)":"((?:[^"\\]|\\(?:["\\/bfnrt]|u[\da-f]{4}))*)("|\\(?:u[\da-f]{0,3})?$|$)/i.exec(
		source.slice(0, -3),
	);
	return field ? (readArgs(`{"${field[1]}":"${field[2]}${field[3] === '"' ? "" : "…"}"}`) ?? {}) : {};
}

function compactLine(value: string): string {
	return sanitizeBinaryOutput(stripAnsi(value)).replace(/\s+/g, " ").trim();
}

function diagnosticText(reason: string, expanded: boolean): string {
	if (!expanded && CREDENTIAL.test(reason)) return "Diagnostic may contain credentials; expand for details";
	return reason.replace(UUID, "[id]");
}

function firstShellSegment(command: string): string {
	let quote = "";
	for (let i = 0; i < command.length; i++) {
		const char = command[i];
		if (char === "\\" && quote !== "'") {
			i++;
		} else if (quote) {
			if (quote === char) quote = "";
		} else if (char === "'" || char === '"' || char === "`") {
			quote = char;
		} else if (/[;|&\r\n]/.test(char)) {
			return command.slice(0, i);
		}
	}
	return command;
}

/** What a nested row names its operation by, and which recorded arguments that subject already shows. */
interface Subject {
	text: string;
	keys: readonly string[];
}

const NO_SUBJECT: Subject = { text: "", keys: [] };

/** Generic tools are named by the first of these string arguments, as top-level transcript rows are. */
const SUBJECT_KEYS = ["path", "file_path", "query", "pattern", "name", "scope", "url"];

const PATH_TOOLS = new Set(["read", "write", "edit", "tilth_read", "tilth_write", "tilth_edit"]);

function field(value: unknown): string {
	const text = typeof value === "string" ? compactLine(value) : "";
	return CREDENTIAL.test(text) ? "" : text.replace(UUID, "[id]");
}

function shellSubject(command: unknown, expanded: boolean): string {
	if (typeof command !== "string") return "";
	// The expanded view already reveals every recorded argument, including a full command.
	if (expanded) return compactLine(command);
	if (CREDENTIAL.test(command) || /(?:^|\s)(?:-u|--user|--header|-H)(?:[=\s]|$)/.test(command)) return "";
	const text = command.trimStart();
	const first = firstShellSegment(text);
	const shown = field(first);
	return shown && first.length < text.trimEnd().length ? `${shown} …` : shown;
}

function operationSubject(call: CodemodeNestedCall, expanded: boolean): Subject {
	if (call.name === "models.classify" || call.name === "models.generateImages") {
		return /^[\w.-]+\/[\w./:@+-]+$/.test(call.args) ? { text: field(call.args), keys: [] } : NO_SUBJECT;
	}
	const args = recordedArgs(call.args);
	if (call.name.startsWith("terminal_")) {
		// Literal keystrokes and terminal_type text can contain passwords. Keep only named gestures.
		const gestures = Array.isArray(args.keys)
			? args.keys.filter(
					(key): key is string =>
						typeof key === "string" &&
						/^(?:enter|esc|tab|backspace|delete|up|down|left|right|home|end|pageup|pagedown|space|(?:ctrl|alt|shift)\+[a-z]+)$/i.test(
							key,
						),
				)
			: [];
		return { text: [field(args.name), ...gestures.slice(0, 4)].filter(Boolean).join(" "), keys: ["name"] };
	}
	if (call.name === "bash") return { text: shellSubject(args.command, expanded), keys: ["command"] };
	if (PATH_TOOLS.has(call.name)) {
		return { text: field(shortenPath(args.path ?? args.file_path)), keys: ["path", "file_path"] };
	}
	if (call.name === "subagent_launch") return { text: field(args.description), keys: ["description"] };
	if (call.name === "todo") {
		return { text: [field(args.action), field(args.subject)].filter(Boolean).join(" "), keys: ["action", "subject"] };
	}
	for (const key of SUBJECT_KEYS) {
		const text = field(args[key]);
		if (text) return { text, keys: [key] };
	}
	return NO_SUBJECT;
}

/** Nested calls are often sub-second, where `0.2s` hides the difference between 160ms and 240ms. */
function formatCallDuration(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)}ms` : formatToolDuration(ms);
}

function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

/** The terminal palette's magenta, so the prompt follows the user's own terminal colors. */
const SHELL_PROMPT = indexedColor(5);

/** A shell command reads as a prompt line, `$ jj st`; other operations lead with their tool name. */
function isShell(call: CodemodeNestedCall): boolean {
	return call.name === "bash";
}

/** The operation's own line: its title, then its subject and, when expanded, timing and cost. */
function formatOperation(call: CodemodeNestedCall, subject: string, theme: Theme, expanded: boolean): string {
	const title = isShell(call) ? theme.style("$", { fg: SHELL_PROMPT }) : theme.fg("toolTitle", compactLine(call.name));
	const detail = subject ? ` ${theme.fg("text", subject)}` : "";
	if (!expanded || call.status !== "ok") return `${title}${detail}`;
	const facts = [
		call.durationMs !== undefined ? formatCallDuration(call.durationMs) : "",
		call.cost ? formatCost(call.cost) : "",
	].filter(Boolean);
	return `${title}${detail}${facts.length ? `  ${theme.fg("dim", facts.join(" · "))}` : ""}`;
}

/** A failed or cancelled operation explains itself on its own line, so its subject stays next to its name. */
function formatFailure(call: CodemodeNestedCall, theme: Theme, expanded: boolean, abortsScript: boolean): string {
	const cancelled = call.status === "cancelled";
	const status = cancelled ? "cancelled" : abortsScript ? "script failed" : "failed";
	const reason =
		diagnosticText(compactLine(call.error ?? ""), expanded) ||
		(cancelled ? "Stopped before completion" : "No error details were reported");
	return theme.fg(cancelled ? "muted" : "error", `${status}: ${reason}`);
}

function argumentValue(value: unknown): string {
	return typeof value === "string" ? compactLine(value) : (JSON.stringify(value) ?? String(value));
}

/** Recorded arguments the subject does not already show, one `key: value` per line. */
function expandedArgs(call: CodemodeNestedCall, subject: Subject): string {
	const text = sanitizeBinaryOutput(stripAnsi(call.args)).trim();
	if (!text || text === subject.text) return "";
	const parsed = readArgs(text);
	if (!parsed) return text;
	return Object.entries(parsed)
		.filter(([key]) => !subject.keys.includes(key))
		.map(([key, value]) => `${key}: ${argumentValue(value)}`)
		.join("\n");
}

/** Saved calls can predate structured diagnostics; the runtime's script error follows its output. */
function legacyScriptError(output: string, hasHeader: boolean): string {
	if (!hasHeader) return output;
	const marker = "\nScript error:\n";
	const section = `\n${output}`;
	const start = section.lastIndexOf(marker);
	return start < 0 ? "" : section.slice(start + marker.length).split(/\n\s*(?:at |\n)/, 1)[0];
}

function scriptText(code: string | null, state: CodemodeRenderState, pad: number): Text | undefined {
	if (!code) return undefined;
	state.scriptHighlighter ??= new CodeHighlighter();
	const highlighted = state.scriptHighlighter
		.highlight(replaceTabs(code.replace(/\r/g, "").trimEnd()), "javascript")
		.join("\n");
	return new Text(highlighted, pad, 0);
}

/** A muted label above an expanded section, so the script and its output stay distinguishable. */
function section(label: string, body: Text, theme: Theme, pad: number): Component[] {
	return [new Spacer(1), new TruncatedText(`${" ".repeat(pad)}${theme.fg("muted", label)}`), body];
}

export const codemodeRenderers: Pick<
	ToolDefinition<typeof codemodeSchema, CodemodeToolDetails | undefined, CodemodeRenderState>,
	"renderShell" | "renderCall" | "renderResult"
> = {
	renderShell: "self",
	renderCall(args, theme, context) {
		const indent = " ".repeat(headerPad(context.outputPad));
		const script =
			context.expanded && !context.state.result
				? scriptText(str(args?.code), context.state, rowPad(context.outputPad))
				: undefined;
		// The host asks for the call slot before the result slot, so read the header status at render time.
		return {
			render: (width) => {
				const status = context.state.result;
				if (status === "running") {
					return shimmerLine(indent, "Codemode", theme, context.state, context.invalidate).render(width);
				}
				const label = theme.fg("muted", "Codemode");
				const suffix = status === "failed" ? ` ${theme.fg("error", "failed")}` : "";
				const timing =
					context.expanded && status && context.durationMs !== undefined
						? `  ${theme.fg("dim", formatToolDuration(context.durationMs))}`
						: "";
				const header = new TruncatedText(`${indent}${label}${suffix}${timing}`).render(width);
				return script && !context.state.result ? [...header, ...script.render(width)] : header;
			},
			invalidate: () => script?.invalidate(),
		};
	},
	renderResult(result, { expanded, isPartial }, theme, context) {
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		const pad = rowPad(context.outputPad);
		const calls = result.details?.calls ?? [];
		const [first, ...rest] = result.content;
		const header = first?.type === "text" ? SCRIPT_HEADER.exec(first.text) : null;
		const scriptFailed = !isPartial && (context.isError || header?.[1] === "failed");
		// The header names the script's own state; a running nested call already says it is running.
		context.state.result = isPartial
			? calls.some((call) => call.status === "running")
				? "active"
				: "running"
			: scriptFailed
				? "failed"
				: "completed";
		const output =
			!isPartial && (expanded || (scriptFailed && !result.details?.scriptError))
				? getTextOutput({ content: header ? rest : result.content }, context.showImages).trim()
				: "";
		const retainedReason = scriptFailed ? compactLine(legacyScriptError(output, header !== null)) : "";
		const scriptReason = scriptFailed ? compactLine(result.details?.scriptError ?? "") || retainedReason : "";
		const scriptMessage = scriptReason.replace(/^Error: /, "");
		const propagated = scriptMessage
			? calls.find(
					(call) =>
						call.status === "error" &&
						call.error !== undefined &&
						compactLine(call.error).replace(/^Error: /, "") === scriptMessage,
				)
			: undefined;
		const indent = " ".repeat(pad);
		for (const call of calls) {
			const subject = operationSubject(call, expanded);
			const shown = truncateToWidth(subject.text, expanded ? 400 : 72);
			if (call.status === "running") {
				// A running operation shimmers in place of a status word; a shell prompt keeps its color.
				const prompt = isShell(call) ? `${theme.style("$", { fg: SHELL_PROMPT })} ` : "";
				const text = isShell(call) ? shown : [compactLine(call.name), shown].filter(Boolean).join(" ");
				component.addChild(shimmerLine(`${indent}${prompt}`, text, theme, context.state, context.invalidate));
			} else {
				const line = formatOperation(call, shown, theme, expanded);
				component.addChild(expanded ? new Text(line, pad, 0) : new TruncatedText(`${indent}${line}`));
			}
			if (call.status === "error" || call.status === "cancelled") {
				component.addChild(new Text(formatFailure(call, theme, expanded, call === propagated), pad + 2, 0));
			}
			const args = expanded ? expandedArgs(call, subject) : "";
			if (args) component.addChild(new Text(theme.fg("dim", args), pad + 2, 0));
		}
		if (
			scriptFailed &&
			!propagated &&
			(!expanded || !retainedReason || (scriptReason && retainedReason !== scriptReason))
		) {
			const fallback = result.details?.fullOutputPath
				? `Full output: ${result.details.fullOutputPath}`
				: "Expand to see script output.";
			component.addChild(
				new Text(theme.fg("error", `Script failed: ${diagnosticText(scriptReason, expanded) || fallback}`), pad, 0),
			);
		}
		if (!expanded) return component;

		const script = scriptText(str(context.args?.code), context.state, pad);
		if (script) for (const child of section("Script", script, theme, pad)) component.addChild(child);
		if (output) {
			const styled = replaceTabs(output)
				.split("\n")
				.map((line) => theme.fg(scriptFailed ? "error" : "toolOutput", line))
				.join("\n");
			for (const child of section("Output", new Text(styled, pad, 0), theme, pad)) component.addChild(child);
		}
		return component;
	},
};
