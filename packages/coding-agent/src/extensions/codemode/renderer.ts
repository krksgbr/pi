/**
 * Codemode's interactive transcript shows each recorded nested operation in order. The host
 * expands the result as a unit: the operation rows stay in place, followed by source and output.
 */

import { Container, Spacer, Text, TruncatedText, truncateToWidth } from "@earendil-works/pi-tui";
import type { ToolDefinition } from "../../core/extensions/types.ts";
import { getTextOutput, replaceTabs, shortenPath, str } from "../../core/tools/render-utils.ts";
import { CodeHighlighter, type Theme } from "../../modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../utils/ansi.ts";
import { sanitizeBinaryOutput } from "../../utils/shell.ts";
import type { CodemodeNestedCall, CodemodeToolDetails, codemodeSchema } from "./tool.ts";

const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;
const UUID = /\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi;
const CREDENTIAL =
	/(?:(?:password|passwd|secret|token|api[-_ ]?key|authorization|credential)\s*[:=]|--(?:password|token|api[-_]?key|secret)\s|\bbearer\s|:\/\/[^\s/]*:[^\s/]*@|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,})/i;

type CodemodeRenderState = { hasResult?: true; scriptHighlighter?: CodeHighlighter };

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

function operationTarget(call: CodemodeNestedCall): string {
	const field = (value: unknown) => {
		const text = typeof value === "string" ? compactLine(value) : "";
		return CREDENTIAL.test(text) ? "" : text.replace(UUID, "[id]");
	};
	if (call.name === "models.classify" || call.name === "models.generateImages") {
		return /^[\w.-]+\/[\w./:@+-]+$/.test(call.args) ? field(call.args) : "";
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
		return [field(args.name), ...gestures.slice(0, 4)].filter(Boolean).join(" ");
	}
	if (call.name === "bash") {
		const command = args.command;
		if (
			typeof command !== "string" ||
			CREDENTIAL.test(command) ||
			/(?:^|\s)(?:-u|--user|--header|-H)(?:[=\s]|$)/.test(command)
		)
			return "";
		return field(firstShellSegment(command.trimStart()));
	}
	if (["read", "write", "edit", "tilth_read", "tilth_write", "tilth_edit"].includes(call.name)) {
		return field(shortenPath(args.path ?? args.file_path));
	}
	if (call.name === "subagent_launch") return field(args.description);
	if (call.name === "todo") return [field(args.action), field(args.subject)].filter(Boolean).join(" ");
	return "";
}

function formatOperation(
	call: CodemodeNestedCall,
	target: string,
	theme: Theme,
	expanded: boolean,
	abortsScript: boolean,
): string {
	const title = theme.fg("toolTitle", compactLine(call.name));
	const detail = target ? ` ${theme.fg("text", target)}` : "";
	if (call.status === "error" || call.status === "cancelled") {
		const cancelled = call.status === "cancelled";
		const status = cancelled ? "cancelled" : abortsScript ? "script failed" : "failed";
		const reason =
			diagnosticText(compactLine(call.error ?? ""), expanded) ||
			(cancelled ? "Stopped before completion" : "No error details were reported");
		return `${title} ${theme.fg(cancelled ? "muted" : "error", `${status}: ${reason}`)}${detail ? ` ·${detail}` : ""}`;
	}
	if (call.status === "running") return `${title} ${theme.fg("warning", "running")}${detail}`;
	const cost =
		expanded && call.cost
			? ` ${theme.fg("dim", `$${call.cost >= 0.01 ? call.cost.toFixed(2) : call.cost.toPrecision(2)}`)}`
			: "";
	return `${title}${detail}${cost}`;
}

function expandedArgs(args: string, displayedTarget: string): string {
	const text = sanitizeBinaryOutput(stripAnsi(args)).trim();
	if (!text || text === displayedTarget) return "";
	const parsed = readArgs(text);
	if (parsed) {
		const values = Object.values(parsed);
		if (values.length === 0 || (values.length === 1 && values[0] === displayedTarget)) return "";
	}
	return text;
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

export const codemodeRenderers: Pick<
	ToolDefinition<typeof codemodeSchema, CodemodeToolDetails | undefined, CodemodeRenderState>,
	"renderShell" | "renderCall" | "renderResult"
> = {
	renderShell: "self",
	renderCall(args, theme, context) {
		if (!context.isPartial || context.state.hasResult) return new Container();
		const component = new Container();
		const pad = Math.max(2, context.outputPad);
		component.addChild(new TruncatedText(`${" ".repeat(pad)}${theme.fg("muted", "Codemode")}`));
		const script = context.expanded ? scriptText(str(args?.code), context.state, pad) : undefined;
		if (script) component.addChild(script);
		// The host asks for the call slot first, so the first result can take its place in the same frame.
		return {
			render: (width) => (context.state.hasResult ? [] : component.render(width)),
			invalidate: () => component.invalidate(),
		};
	},
	renderResult(result, { expanded, isPartial }, theme, context) {
		context.state.hasResult = true;
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		const pad = Math.max(2, context.outputPad);
		const indent = " ".repeat(pad);
		const calls = result.details?.calls ?? [];
		const [first, ...rest] = result.content;
		const header = first?.type === "text" ? SCRIPT_HEADER.exec(first.text) : null;
		const scriptFailed = !isPartial && (context.isError || header?.[1] === "failed");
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
		const operationPad = context.outputPad + 2;
		const operationIndent = " ".repeat(operationPad);
		for (const call of calls) {
			const target = truncateToWidth(operationTarget(call), 72);
			const line = formatOperation(call, target, theme, expanded, call === propagated);
			component.addChild(
				expanded || call.status === "error" || call.status === "cancelled"
					? new Text(line, operationPad, 0)
					: new TruncatedText(`${operationIndent}${line}`),
			);
			const args = expanded ? expandedArgs(call.args, target) : "";
			if (args) component.addChild(new Text(theme.fg("dim", args), operationPad + 2, 0));
		}
		const showScriptStatus = isPartial && !calls.some((call) => call.status === "running");
		if (showScriptStatus || (calls.length === 0 && !scriptFailed)) {
			const label = theme.fg("muted", "Codemode");
			const status = showScriptStatus ? ` ${theme.fg("warning", "running")}` : "";
			component.addChild(new TruncatedText(`${indent}${label}${status}`));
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
		if (script) {
			component.addChild(new Spacer(1));
			component.addChild(script);
		}
		if (output) {
			const styled = replaceTabs(output)
				.split("\n")
				.map((line) => theme.fg(scriptFailed ? "error" : "toolOutput", line))
				.join("\n");
			component.addChild(new Spacer(1));
			component.addChild(new Text(styled, pad, 0));
		}
		return component;
	},
};
