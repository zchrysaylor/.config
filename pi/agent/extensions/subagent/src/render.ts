import * as os from "node:os";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	formatReadLineRange,
	getMarkdownTheme,
	type Theme,
	type ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import {
	type AgentScope,
	COLLAPSED_ITEM_COUNT,
	type DisplayItem,
	type RawSubagentParams,
	type SingleResult,
	type SubagentDetails,
	aggregateUsage,
	formatUsageStats,
	getDisplayItems,
	getFailureSummary,
	getFinalOutput,
	isFailedResult,
	parseAgentScope,
} from "./domain.ts";

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" ? value : undefined;
}

function shortenPath(targetPath: string): string {
	const home = os.homedir();
	return targetPath.startsWith(home) ? `~${targetPath.slice(home.length)}` : targetPath;
}

/** Format a child tool call in Pi's built-in style for compact subagent progress rendering. */
export function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: ThemeColor, text: string) => string,
): string {
	switch (toolName) {
		case "bash": {
			const command = stringArg(args, "command") || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = stringArg(args, "file_path") || stringArg(args, "path") || "...";
			const filePath = shortenPath(rawPath);
			const lineRange = formatReadLineRange(args.offset, args.limit);
			let text = themeFg("accent", filePath);
			if (lineRange) text += themeFg("warning", lineRange);
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = stringArg(args, "file_path") || stringArg(args, "path") || "...";
			const filePath = shortenPath(rawPath);
			const content = stringArg(args, "content") ?? "";
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = stringArg(args, "file_path") || stringArg(args, "path") || "...";
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = stringArg(args, "path") || ".";
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = stringArg(args, "pattern") || "*";
			const rawPath = stringArg(args, "path") || ".";
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = stringArg(args, "pattern") ?? "";
			const rawPath = stringArg(args, "path") || ".";
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

/** Render the compact call header for a `subagent` tool invocation. */
export function renderSubagentCall(args: RawSubagentParams, theme: Theme): Text {
	const scope: AgentScope = parseAgentScope(args.agentScope);

	if (args.chain && args.chain.length > 0) {
		let text =
			theme.fg("toolTitle", theme.bold("subagent ")) +
			theme.fg("accent", `chain (${args.chain.length} steps)`) +
			theme.fg("muted", ` [${scope}]`);
		for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
			const step = args.chain[i];
			if (step === undefined) continue;
			const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
			const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
			text +=
				"\n  " +
				theme.fg("muted", `${i + 1}.`) +
				" " +
				theme.fg("accent", step.agent) +
				theme.fg("dim", ` ${preview}`);
		}
		if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
		return new Text(text, 0, 0);
	}

	if (args.tasks && args.tasks.length > 0) {
		let text =
			theme.fg("toolTitle", theme.bold("subagent ")) +
			theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
			theme.fg("muted", ` [${scope}]`);
		for (const item of args.tasks.slice(0, 3)) {
			const preview = item.task.length > 40 ? `${item.task.slice(0, 40)}...` : item.task;
			text += `\n  ${theme.fg("accent", item.agent)}${theme.fg("dim", ` ${preview}`)}`;
		}
		if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
		return new Text(text, 0, 0);
	}

	const agentName = args.agent || "...";
	const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
	let text =
		theme.fg("toolTitle", theme.bold("subagent ")) +
		theme.fg("accent", agentName) +
		theme.fg("muted", ` [${scope}]`);
	text += `\n  ${theme.fg("dim", preview)}`;
	return new Text(text, 0, 0);
}

/** Render collapsed or expanded TUI output for a `subagent` tool result. */
export function renderSubagentResult(
	result: AgentToolResult<SubagentDetails | undefined>,
	expanded: boolean,
	theme: Theme,
): Text | Container {
	const details = result.details;
	const fallbackText = () => {
		const first = result.content[0];
		return new Text(first?.type === "text" ? first.text : "(no output)", 0, 0);
	};

	if (!details || details.results.length === 0) {
		return fallbackText();
	}

	const mdTheme = getMarkdownTheme();
	const themeFg = (color: ThemeColor, text: string) => theme.fg(color, text);

	const renderDisplayItems = (items: ReadonlyArray<DisplayItem>, limit?: number) => {
		const toShow = limit !== undefined ? items.slice(-limit) : items;
		const skipped = limit !== undefined && items.length > limit ? items.length - limit : 0;
		let text = "";
		if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
		for (const item of toShow) {
			if (item.type === "text") {
				const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
				text += `${theme.fg("toolOutput", preview)}\n`;
			} else {
				text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, themeFg)}\n`;
			}
		}
		return text.trimEnd();
	};

	const resultIcon = (child: SingleResult): string => {
		if (child.status === "pending" || child.status === "running") return theme.fg("warning", "⏳");
		if (isFailedResult(child)) return theme.fg("error", "✗");
		return theme.fg("success", "✓");
	};

	if (details.mode === "single" && details.results.length === 1) {
		const single = details.results[0];
		if (single === undefined) return fallbackText();

		const isError = isFailedResult(single);
		const isRunning = single.status === "pending" || single.status === "running";
		const icon = resultIcon(single);
		const displayItems = getDisplayItems(single.messages);
		const finalOutput = getFinalOutput(single.messages);

		if (expanded) {
			const container = new Container();
			let header = `${icon} ${theme.fg("toolTitle", theme.bold(single.agent))}${theme.fg("muted", ` (${single.agentSource})`)}`;
			if (isRunning) header += ` ${theme.fg("warning", `[${single.status}]`)}`;
			else if (isError) header += ` ${theme.fg("error", `[${single.stopReason ?? single.status}]`)}`;
			container.addChild(new Text(header, 0, 0));
			if (isError && single.errorMessage) {
				container.addChild(new Text(theme.fg("error", `Error: ${single.errorMessage}`), 0, 0));
			}
			if (single.terminationSignal) {
				container.addChild(new Text(theme.fg("error", `Signal: ${single.terminationSignal}`), 0, 0));
			}
			if (single.stderr.trim()) {
				container.addChild(new Text(theme.fg("error", `stderr: ${single.stderr.trim()}`), 0, 0));
			}
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
			container.addChild(new Text(theme.fg("dim", single.task), 0, 0));
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
			if (displayItems.length === 0 && !finalOutput) {
				container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
			} else {
				for (const item of displayItems) {
					if (item.type === "toolCall") {
						container.addChild(
							new Text(theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, themeFg), 0, 0),
						);
					}
				}
				if (finalOutput) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
				}
			}
			const usageStr = formatUsageStats(single.usage, single.model);
			if (usageStr) {
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
			}
			return container;
		}

		let text = `${icon} ${theme.fg("toolTitle", theme.bold(single.agent))}${theme.fg("muted", ` (${single.agentSource})`)}`;
		if (isRunning) text += ` ${theme.fg("warning", `[${single.status}]`)}`;
		else if (isError) text += ` ${theme.fg("error", `[${single.stopReason ?? single.status}]`)}`;
		if (isError && single.errorMessage) text += `\n${theme.fg("error", `Error: ${single.errorMessage}`)}`;
		else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
		else {
			text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
			if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
		}
		const usageStr = formatUsageStats(single.usage, single.model);
		if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
		return new Text(text, 0, 0);
	}

	if (details.mode === "chain") {
		const successCount = details.results.filter((item) => item.status === "completed").length;
		const hasActive = details.results.some((item) => item.status === "pending" || item.status === "running");
		let icon = theme.fg("error", "✗");
		if (hasActive) icon = theme.fg("warning", "⏳");
		else if (successCount === details.results.length) icon = theme.fg("success", "✓");

		if (expanded) {
			const container = new Container();
			container.addChild(
				new Text(
					`${icon} ${theme.fg("toolTitle", theme.bold("chain "))}${theme.fg("accent", `${successCount}/${details.results.length} steps`)}`,
					0,
					0,
				),
			);

			for (const stepResult of details.results) {
				const rIcon = resultIcon(stepResult);
				const displayItems = getDisplayItems(stepResult.messages);
				const finalOutput = getFinalOutput(stepResult.messages);

				container.addChild(new Spacer(1));
				container.addChild(
					new Text(
						`${theme.fg("muted", `─── Step ${stepResult.step}: `) + theme.fg("accent", stepResult.agent)} ${rIcon}`,
						0,
						0,
					),
				);
				container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", stepResult.task), 0, 0));
				if (isFailedResult(stepResult) && stepResult.errorMessage) {
					container.addChild(new Text(theme.fg("error", `Error: ${stepResult.errorMessage}`), 0, 0));
				}
				if (stepResult.terminationSignal) {
					container.addChild(new Text(theme.fg("error", `Signal: ${stepResult.terminationSignal}`), 0, 0));
				}
				if (stepResult.stderr.trim()) {
					container.addChild(new Text(theme.fg("error", `stderr: ${stepResult.stderr.trim()}`), 0, 0));
				}
				for (const item of displayItems) {
					if (item.type === "toolCall") {
						container.addChild(
							new Text(theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, themeFg), 0, 0),
						);
					}
				}
				if (finalOutput) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
				}
				const stepUsage = formatUsageStats(stepResult.usage, stepResult.model);
				if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
			}

			const usageStr = formatUsageStats(aggregateUsage(details.results));
			if (usageStr) {
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
			}
			return container;
		}

		let text = `${icon} ${theme.fg("toolTitle", theme.bold("chain "))}${theme.fg("accent", `${successCount}/${details.results.length} steps`)}`;
		for (const stepResult of details.results) {
			const rIcon = resultIcon(stepResult);
			const displayItems = getDisplayItems(stepResult.messages);
			text += `\n\n${theme.fg("muted", `─── Step ${stepResult.step}: `)}${theme.fg("accent", stepResult.agent)} ${rIcon}`;
			if (displayItems.length === 0) {
				const failed = isFailedResult(stepResult);
				const summary = failed ? getFailureSummary(stepResult) : "(no output)";
				text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
			} else {
				text += `\n${renderDisplayItems(displayItems, 5)}`;
			}
		}
		const usageStr = formatUsageStats(aggregateUsage(details.results));
		if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
		text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
		return new Text(text, 0, 0);
	}

	if (details.mode === "parallel") {
		const running = details.results.filter((item) => item.status === "running").length;
		const pending = details.results.filter((item) => item.status === "pending").length;
		const successCount = details.results.filter((item) => item.status === "completed").length;
		const failCount = details.results.filter(isFailedResult).length;
		const isRunning = running > 0 || pending > 0;
		let icon = theme.fg("success", "✓");
		if (isRunning) icon = theme.fg("warning", "⏳");
		else if (failCount > 0) icon = theme.fg("warning", "◐");
		const status = isRunning
			? `${successCount + failCount}/${details.results.length} done, ${running} running, ${pending} pending`
			: `${successCount}/${details.results.length} tasks`;

		if (expanded && !isRunning) {
			const container = new Container();
			container.addChild(
				new Text(`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`, 0, 0),
			);

			for (const taskResult of details.results) {
				const rIcon = resultIcon(taskResult);
				const displayItems = getDisplayItems(taskResult.messages);
				const finalOutput = getFinalOutput(taskResult.messages);

				container.addChild(new Spacer(1));
				container.addChild(
					new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", taskResult.agent)} ${rIcon}`, 0, 0),
				);
				container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", taskResult.task), 0, 0));
				if (isFailedResult(taskResult) && taskResult.errorMessage) {
					container.addChild(new Text(theme.fg("error", `Error: ${taskResult.errorMessage}`), 0, 0));
				}
				if (taskResult.terminationSignal) {
					container.addChild(new Text(theme.fg("error", `Signal: ${taskResult.terminationSignal}`), 0, 0));
				}
				if (taskResult.stderr.trim()) {
					container.addChild(new Text(theme.fg("error", `stderr: ${taskResult.stderr.trim()}`), 0, 0));
				}
				for (const item of displayItems) {
					if (item.type === "toolCall") {
						container.addChild(
							new Text(theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, themeFg), 0, 0),
						);
					}
				}
				if (finalOutput) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
				}
				const taskUsage = formatUsageStats(taskResult.usage, taskResult.model);
				if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
			}

			const usageStr = formatUsageStats(aggregateUsage(details.results));
			if (usageStr) {
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
			}
			return container;
		}

		let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
		for (const taskResult of details.results) {
			const rIcon = resultIcon(taskResult);
			const displayItems = getDisplayItems(taskResult.messages);
			text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", taskResult.agent)} ${rIcon}`;
			if (displayItems.length === 0) {
				const failed = isFailedResult(taskResult);
				let summary = "(no output)";
				if (taskResult.status === "pending") summary = "(pending...)";
				else if (taskResult.status === "running") summary = "(running...)";
				else if (failed) summary = getFailureSummary(taskResult);
				text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
			} else {
				text += `\n${renderDisplayItems(displayItems, 5)}`;
			}
		}
		if (!isRunning) {
			const usageStr = formatUsageStats(aggregateUsage(details.results));
			if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
		}
		if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
		return new Text(text, 0, 0);
	}

	return fallbackText();
}
