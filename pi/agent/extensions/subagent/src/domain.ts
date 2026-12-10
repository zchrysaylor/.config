import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	parseFrontmatter,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Data, Effect, Option, Result, Schema } from "effect";

/** Maximum number of parallel subagent tasks allowed in one invocation. */
export const MAX_PARALLEL_TASKS = 8;

/** Maximum number of concurrently executing child processes in parallel mode. */
export const MAX_CONCURRENCY = 4;

/** Maximum number of items displayed in the collapsed single-agent TUI view. */
export const COLLAPSED_ITEM_COUNT = 10;

/** Maximum UTF-8 byte budget per task summary in parallel mode. */
export const PER_TASK_OUTPUT_CAP = 50 * 1024;

/** Byte reserve for the truncation notice in single and chain modes. */
export const TRUNCATION_NOTICE_RESERVE = 256;

/** Scope controlling which agent directories are searched. */
export const AgentScope = Schema.Literals(["user", "project", "both"]);

/** Scope controlling which agent directories are searched. */
export type AgentScope = typeof AgentScope.Type;

/** Origin directory tier for a discovered agent definition. */
export const AgentSource = Schema.Literals(["user", "project"]);

/** Origin directory tier for a discovered agent definition. */
export type AgentSource = typeof AgentSource.Type;

/** Execution lifecycle status of a single subagent run. */
export const ChildStatus = Schema.Literals(["pending", "running", "completed", "failed", "aborted"]);

/** Execution lifecycle status of a single subagent run. */
export type ChildStatus = typeof ChildStatus.Type;

/** Invocation mode for the subagent tool. */
export const SubagentMode = Schema.Literals(["single", "parallel", "chain"]);

/** Invocation mode for the subagent tool. */
export type SubagentMode = typeof SubagentMode.Type;

/** Parsed agent definition loaded from a Markdown file with YAML frontmatter. */
export const AgentConfig = Schema.Struct({
	name: Schema.NonEmptyString,
	description: Schema.NonEmptyString,
	tools: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
	model: Schema.optionalKey(Schema.NonEmptyString),
	systemPrompt: Schema.String,
	source: AgentSource,
	filePath: Schema.NonEmptyString,
});

/** Parsed agent definition loaded from a Markdown file with YAML frontmatter. */
export interface AgentConfig extends Schema.Schema.Type<typeof AgentConfig> {}

/** Result of discovering agents for a working directory and scope. */
export interface AgentDiscoveryResult {
	readonly agents: ReadonlyArray<AgentConfig>;
	readonly projectAgentsDir: string | null;
}

/** Result of resolving a single requested agent name and effective working directory. */
export interface ResolvedAgent {
	readonly agent: AgentConfig | undefined;
	readonly available: ReadonlyArray<AgentConfig>;
	readonly cwd: string;
}

/** Aggregated token, cost, and turn metrics for a subagent run. */
export const UsageStats = Schema.Struct({
	input: Schema.Number,
	output: Schema.Number,
	cacheRead: Schema.Number,
	cacheWrite: Schema.Number,
	cost: Schema.Number,
	contextTokens: Schema.Number,
	turns: Schema.Number,
});

/** Aggregated token, cost, and turn metrics for a subagent run. */
export interface UsageStats extends Schema.Schema.Type<typeof UsageStats> {}

/** Snapshot of one subagent execution, used for streaming updates and final tool details. */
export interface SingleResult {
	readonly agent: string;
	readonly agentSource: AgentSource | "unknown";
	readonly task: string;
	readonly status: ChildStatus;
	readonly exitCode: number | null;
	readonly messages: ReadonlyArray<Message>;
	readonly stderr: string;
	readonly usage: UsageStats;
	readonly model?: string | undefined;
	readonly stopReason?: string | undefined;
	readonly errorMessage?: string | undefined;
	readonly terminationSignal?: string | undefined;
	readonly step?: number | undefined;
}

/** Structured details attached to every subagent tool result. */
export interface SubagentDetails {
	readonly mode: SubagentMode;
	readonly results: ReadonlyArray<SingleResult>;
	readonly isError: boolean;
}

/** Inherited model and thinking defaults from the parent session. */
export interface DispatchDefaults {
	readonly model?: string | undefined;
	readonly thinkingLevel?: ThinkingLevel | undefined;
}

/** Normalized item for single, parallel, or chained execution. */
export interface TaskSpec {
	readonly agent: string;
	readonly task: string;
	readonly model?: string | undefined;
	readonly cwd?: string | undefined;
}

/** Raw parameters received from the Pi tool invocation boundary. */
export interface RawSubagentParams {
	readonly agent?: string | undefined;
	readonly task?: string | undefined;
	readonly model?: string | undefined;
	readonly tasks?: ReadonlyArray<TaskSpec> | undefined;
	readonly chain?: ReadonlyArray<TaskSpec> | undefined;
	readonly agentScope?: unknown;
	readonly confirmProjectAgents?: boolean | undefined;
	readonly cwd?: string | undefined;
}

/** Discriminated execution plan parsed from tool parameters. */
export type ExecutionPlan = Data.TaggedEnum<{
	readonly Single: {
		readonly item: TaskSpec;
		readonly scope: AgentScope;
		readonly confirmProjectAgents: boolean;
	};
	readonly Parallel: {
		readonly tasks: ReadonlyArray<TaskSpec>;
		readonly scope: AgentScope;
		readonly confirmProjectAgents: boolean;
	};
	readonly Chain: {
		readonly steps: ReadonlyArray<TaskSpec>;
		readonly scope: AgentScope;
		readonly confirmProjectAgents: boolean;
	};
}>;

/** Constructors and exhaustive matcher for {@link ExecutionPlan}. */
export const ExecutionPlan = Data.taggedEnum<ExecutionPlan>();

/** Typed error returned when tool arguments do not describe a valid single, parallel, or chain run. */
export class InvalidSubagentRequestError extends Schema.TaggedError<InvalidSubagentRequestError>()(
	"Subagent.InvalidRequestError",
	{
		mode: SubagentMode,
		message: Schema.String,
	},
) {}

/** Typed error returned when the user declines running repo-local project agents. */
export class ProjectAgentsRejectedError extends Schema.TaggedError<ProjectAgentsRejectedError>()(
	"Subagent.ProjectAgentsRejectedError",
	{
		mode: SubagentMode,
		message: Schema.String,
	},
) {}

/** Typed error produced when writing a temporary system-prompt file fails. */
export class PromptFileError extends Schema.TaggedError<PromptFileError>()("Subagent.PromptFileError", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

/** Typed error produced when spawning or communicating with the child Pi process fails. */
export class SubagentSpawnError extends Schema.TaggedError<SubagentSpawnError>()("Subagent.SpawnError", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

/** Process termination outcome captured by the process adapter. */
export type ProcessOutcome = Data.TaggedEnum<{
	readonly Exited: { readonly code: number };
	readonly Signaled: { readonly signal: string };
	readonly SpawnFailed: { readonly message: string };
}>;

/** Constructors and exhaustive matcher for {@link ProcessOutcome}. */
export const ProcessOutcome = Data.taggedEnum<ProcessOutcome>();

/** Display item extracted from assistant messages for TUI rendering. */
export type DisplayItem =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "toolCall"; readonly name: string; readonly args: Record<string, unknown> };

const AgentFrontmatter = Schema.Struct({
	name: Schema.NonEmptyString,
	description: Schema.NonEmptyString,
	tools: Schema.optionalKey(Schema.Unknown),
	model: Schema.optionalKey(Schema.Unknown),
});

const decodeFrontmatter = Schema.decodeUnknownResult(AgentFrontmatter);

/** Normalize a frontmatter `tools` field from either comma-separated text or a YAML string array. */
export function parseToolList(value: unknown): ReadonlyArray<string> | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim())
		.filter((item) => item.length > 0);
	return tools.length > 0 ? tools : undefined;
}

/**
 * Parse a Markdown agent definition with YAML frontmatter.
 *
 * @param filePath - Absolute path to the agent Markdown file.
 * @param source - Whether the file came from the user or project directory.
 * @param content - Raw UTF-8 file contents.
 * @returns `Option.some(AgentConfig)` when required frontmatter fields are valid, otherwise `Option.none()`.
 */
export function parseAgentDocument(
	filePath: string,
	source: AgentSource,
	content: string,
): Option.Option<AgentConfig> {
	const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
	const decoded = decodeFrontmatter(frontmatter);
	if (Result.isFailure(decoded)) return Option.none();

	const tools = parseToolList(decoded.success.tools);
	const rawModel = typeof decoded.success.model === "string" ? decoded.success.model.trim() : "";
	const model = rawModel.length > 0 ? rawModel : undefined;

	return Option.some({
		name: decoded.success.name,
		description: decoded.success.description,
		...(tools !== undefined ? { tools } : {}),
		...(model !== undefined ? { model } : {}),
		systemPrompt: body,
		source,
		filePath,
	});
}

/**
 * Parse raw tool parameters into a validated {@link ExecutionPlan}.
 *
 * @param params - Unvalidated tool parameters from Pi.
 * @param availableSummary - Formatted list of available agents used in error guidance.
 * @returns An Effect yielding a valid {@link ExecutionPlan} or failing with {@link InvalidSubagentRequestError}.
 */
const decodeAgentScope = Schema.decodeUnknownResult(AgentScope);

/** Parse an untrusted `agentScope` value, defaulting to `"user"` when omitted or invalid. */
export function parseAgentScope(value: unknown): AgentScope {
	const decoded = decodeAgentScope(value);
	return Result.isSuccess(decoded) ? decoded.success : "user";
}

export function parseExecutionPlan(
	params: RawSubagentParams,
	availableSummary: string,
): Effect.Effect<ExecutionPlan, InvalidSubagentRequestError> {
	const scope = parseAgentScope(params.agentScope);
	const confirmProjectAgents = params.confirmProjectAgents ?? true;

	const hasChain = (params.chain?.length ?? 0) > 0;
	const hasTasks = (params.tasks?.length ?? 0) > 0;
	const hasSingle = Boolean(params.agent && params.task);
	const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

	if (modeCount !== 1) {
		return Effect.fail(
			new InvalidSubagentRequestError({
				mode: "single",
				message: `Invalid parameters. Provide exactly one mode: {agent, task}, {tasks}, or {chain}. Available agents: ${availableSummary}`,
			}),
		);
	}

	if (hasChain && params.chain !== undefined) {
		return Effect.succeed(ExecutionPlan.Chain({ steps: params.chain, scope, confirmProjectAgents }));
	}

	if (hasTasks && params.tasks !== undefined) {
		if (params.tasks.length > MAX_PARALLEL_TASKS) {
			return Effect.fail(
				new InvalidSubagentRequestError({
					mode: "parallel",
					message: `Too many parallel tasks (${params.tasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
				}),
			);
		}
		return Effect.succeed(ExecutionPlan.Parallel({ tasks: params.tasks, scope, confirmProjectAgents }));
	}

	if (params.agent !== undefined && params.task !== undefined) {
		const item: TaskSpec = {
			agent: params.agent,
			task: params.task,
			...(params.model !== undefined ? { model: params.model } : {}),
			...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
		};
		return Effect.succeed(ExecutionPlan.Single({ item, scope, confirmProjectAgents }));
	}

	return Effect.fail(
		new InvalidSubagentRequestError({
			mode: "single",
			message: `Invalid parameters. Available agents: ${availableSummary}`,
		}),
	);
}

/** Create a zeroed {@link UsageStats} value. */
export function emptyUsageStats(): UsageStats {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		contextTokens: 0,
		turns: 0,
	};
}

/** Create an initial pending {@link SingleResult} placeholder for parallel scheduling. */
export function createPendingResult(agent: string, task: string): SingleResult {
	return {
		agent,
		agentSource: "unknown",
		task,
		status: "pending",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: emptyUsageStats(),
	};
}

/** Create a terminal {@link SingleResult} for a run that did not launch a child process. */
export function createUnstartedResult(
	agent: string,
	task: string,
	step: number | undefined,
	status: "aborted" | "failed",
	errorMessage?: string,
): SingleResult {
	return {
		agent,
		agentSource: "unknown",
		task,
		status,
		exitCode: null,
		messages: [],
		stderr: "",
		usage: emptyUsageStats(),
		...(errorMessage !== undefined ? { errorMessage } : {}),
		...(step !== undefined ? { step } : {}),
	};
}

/**
 * Resolve the effective model string and whether the child should inherit dispatch thinking level.
 *
 * Precedence: explicit tool `modelOverride` > local `configuredModel` > agent frontmatter `agentModel` > `dispatchDefaults.model`.
 */
export function resolveModelConfig(
	modelOverride: string | undefined,
	configuredModel: string | undefined,
	agentModel: string | undefined,
	dispatchDefaults: DispatchDefaults,
): { readonly model: string | undefined; readonly inheritsDispatchConfig: boolean } {
	const normalize = (value: string | undefined): string | undefined => {
		const trimmed = value?.trim();
		return trimmed && trimmed.length > 0 ? trimmed : undefined;
	};
	const override = normalize(modelOverride);
	const configured = normalize(configuredModel);
	const frontmatter = normalize(agentModel);
	const inheritsDispatchConfig = override === undefined && configured === undefined && frontmatter === undefined;
	const model = override ?? configured ?? frontmatter ?? dispatchDefaults.model;
	return { model, inheritsDispatchConfig };
}

/**
 * Build CLI arguments for spawning a child `pi` process in JSON print mode.
 *
 * @param input - Resolved agent, task text, optional model overrides, dispatch defaults, and optional prompt file path.
 * @returns Ordered CLI argument list and effective model string.
 */
export function buildPiArgs(input: {
	readonly agent: AgentConfig;
	readonly task: string;
	readonly modelOverride?: string | undefined;
	readonly configuredModel?: string | undefined;
	readonly dispatchDefaults: DispatchDefaults;
	readonly systemPromptFile?: string | undefined;
}): { readonly args: ReadonlyArray<string>; readonly model: string | undefined } {
	const args: string[] = ["--mode", "json", "-p", "--no-session"];
	const { model, inheritsDispatchConfig } = resolveModelConfig(
		input.modelOverride,
		input.configuredModel,
		input.agent.model,
		input.dispatchDefaults,
	);
	if (model !== undefined) args.push("--model", model);
	if (inheritsDispatchConfig && input.dispatchDefaults.thinkingLevel !== undefined) {
		args.push("--thinking", input.dispatchDefaults.thinkingLevel);
	}
	if (input.agent.tools !== undefined && input.agent.tools.length > 0) {
		args.push("--tools", input.agent.tools.join(","));
	}
	if (input.systemPromptFile !== undefined) {
		args.push("--append-system-prompt", input.systemPromptFile);
	}
	args.push(`Task: ${input.task}`);
	return { args, model };
}

/**
 * Build the `subagent` tool description with an OpenCode-style `Available subagents:` catalog.
 *
 * @param userAgentsDir - Path to the user-level agents directory.
 * @param configDirName - Project config directory name (e.g. `.pi`).
 * @param agents - Discovered user-level agents.
 * @returns Complete tool description string with deterministic agent ordering.
 */
export function formatSubagentDescription(
	userAgentsDir: string,
	configDirName: string,
	agents: ReadonlyArray<AgentConfig>,
): string {
	const baseDescription = [
		"Delegate tasks to specialized subagents with isolated context.",
		"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
		`Default agent scope is "user" (from ${userAgentsDir}).`,
		`To enable project-local agents in ${configDirName}/agents, set agentScope: "both" (or "project").`,
	].join(" ");

	const sorted = agents.toSorted((a, b) => a.name.localeCompare(b.name));
	if (sorted.length === 0) return baseDescription;

	return [
		baseDescription,
		"",
		"Available subagents:",
		...sorted.map(
			(agent) =>
				`- ${agent.name}: ${agent.description || "This subagent should only be called when explicitly requested."}`,
		),
	].join("\n");
}

/** Format a compact agent list summary for diagnostics. */
export function formatAvailableAgents(agents: ReadonlyArray<AgentConfig>): string {
	if (agents.length === 0) return "none";
	return agents.map((agent) => `${agent.name} (${agent.source})`).join(", ");
}

const MessageEndEnvelope = Schema.Struct({
	type: Schema.Literal("message_end"),
	message: Schema.Struct({
		role: Schema.Literals(["user", "assistant", "toolResult"]),
	}),
});

const decodeMessageEndEnvelope = Schema.decodeUnknownResult(MessageEndEnvelope);

/**
 * Parse a single JSONL stdout line emitted by `pi --mode json` and extract any session message.
 *
 * @param line - Raw line from child stdout.
 * @returns `Option.some(Message)` for `message_end` events with a valid message role, else `Option.none()`.
 */
export function parseJsonMessageLine(line: string): Option.Option<Message> {
	const trimmed = line.trim();
	if (trimmed.length === 0) return Option.none();

	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return Option.none();
	}

	const envelope = decodeMessageEndEnvelope(parsed);
	if (Result.isFailure(envelope)) return Option.none();

	// SAFETY: `decodeMessageEndEnvelope` verified `parsed.type === "message_end"` and `parsed.message.role`
	// is one of Pi's `Message` roles emitted by `pi --mode json`.
	const raw = parsed as { readonly message: Message };
	return Option.some(raw.message);
}

/** Apply one decoded child session message immutably onto a {@link SingleResult}. */
export function applyMessageToResult(current: SingleResult, message: Message): SingleResult {
	const messages = [...current.messages, message];
	if (message.role !== "assistant") {
		return { ...current, messages };
	}

	const usage: UsageStats = {
		turns: current.usage.turns + 1,
		input: current.usage.input + message.usage.input,
		output: current.usage.output + message.usage.output,
		cacheRead: current.usage.cacheRead + message.usage.cacheRead,
		cacheWrite: current.usage.cacheWrite + message.usage.cacheWrite,
		cost: current.usage.cost + message.usage.cost.total,
		contextTokens: message.usage.totalTokens,
	};

	const model = current.model ?? message.model;
	return {
		...current,
		messages,
		usage,
		...(model !== undefined ? { model } : {}),
		stopReason: message.stopReason,
		...(message.errorMessage !== undefined ? { errorMessage: message.errorMessage } : {}),
	};
}

/** Extract a POSIX signal name from `NodeChildProcessSpawner`'s exitCode error message if present. */
export function parseTerminationSignal(message: string): Option.Option<string> {
	const match = message.match(/receipt of signal:\s*'([^']+)'/);
	return match?.[1] !== undefined ? Option.some(match[1]) : Option.none();
}

/** Transition a running {@link SingleResult} to its terminal status based on {@link ProcessOutcome}. */
export function finalizeResult(current: SingleResult, outcome: ProcessOutcome): SingleResult {
	return ProcessOutcome.$match(outcome, {
		SpawnFailed: ({ message }): SingleResult => ({
			...current,
			exitCode: null,
			status: "failed",
			errorMessage: `Failed to spawn subagent: ${message}`,
		}),
		Signaled: ({ signal }): SingleResult => ({
			...current,
			exitCode: null,
			terminationSignal: signal,
			status: "failed",
			errorMessage: current.errorMessage || `Subagent terminated by signal ${signal}`,
		}),
		Exited: ({ code }): SingleResult => {
			if (code !== 0) {
				return {
					...current,
					exitCode: code,
					status: "failed",
					errorMessage: current.errorMessage || `Subagent exited with code ${code}`,
				};
			}
			if (current.stopReason === "aborted") {
				return { ...current, exitCode: code, status: "aborted" };
			}
			if (current.stopReason === "error") {
				return { ...current, exitCode: code, status: "failed" };
			}
			return { ...current, exitCode: code, status: "completed" };
		},
	});
}

/** Mark any in-flight or pending results in a {@link SubagentDetails} snapshot as aborted. */
export function markDetailsAborted(details: SubagentDetails): SubagentDetails {
	const results = details.results.map((result): SingleResult => {
		if (result.status !== "running" && result.status !== "pending") return result;
		return {
			...result,
			status: "aborted",
			errorMessage: result.errorMessage || "Subagent was aborted",
		};
	});
	return {
		...details,
		results,
		isError: true,
	};
}

/** Return the final assistant text block from a transcript, or an empty string if none exists. */
export function getFinalOutput(messages: ReadonlyArray<Message>): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg !== undefined && msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") return part.text;
			}
		}
	}
	return "";
}

/** Return true when a child result ended in failure or abortion. */
export function isFailedResult(result: SingleResult): boolean {
	return result.status === "failed" || result.status === "aborted";
}

/** Collect deduplicated diagnostic evidence for a failed or aborted child result. */
export function getFailureEvidence(result: SingleResult): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};

	add("Error", result.errorMessage);
	add("Signal", result.terminationSignal);
	add("stderr", result.stderr);
	add("Assistant output", getFinalOutput(result.messages));
	return evidence.join("\n\n") || "(no output)";
}

/** Return a single-line or compact summary for a failed child result in collapsed views. */
export function getFailureSummary(result: SingleResult): string {
	return (
		result.errorMessage?.trim() ||
		(result.terminationSignal ? `Terminated by signal ${result.terminationSignal}` : "") ||
		result.stderr.trim() ||
		getFinalOutput(result.messages) ||
		"(no output)"
	);
}

/** Return model-facing text for a single child result, preferring failure evidence when failed. */
export function getResultOutput(result: SingleResult): string {
	return isFailedResult(result) ? getFailureEvidence(result) : getFinalOutput(result.messages) || "(no output)";
}

/** Truncate one parallel task's model-facing output to {@link PER_TASK_OUTPUT_CAP} UTF-8 bytes. */
export function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	let truncated = output.slice(0, PER_TASK_OUTPUT_CAP);
	while (Buffer.byteLength(truncated, "utf8") > PER_TASK_OUTPUT_CAP) {
		truncated = truncated.slice(0, -1);
	}
	return `${truncated}\n\n[Output truncated: ${byteLength - Buffer.byteLength(truncated, "utf8")} bytes omitted. Full output preserved in tool details.]`;
}

/** Truncate single or chain model-facing output using Pi's default line/byte limits. */
export function truncateModelOutput(output: string): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;

	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
	});
	const omittedBytes = initial.totalBytes - body.outputBytes;
	const notice = `[Output truncated: ${omittedBytes} bytes omitted. Full output preserved in tool details.]`;
	return body.content ? `${body.content}\n\n${notice}` : notice;
}

/** Extract assistant text blocks and tool calls in chronological order for display rendering. */
export function getDisplayItems(messages: ReadonlyArray<Message>): ReadonlyArray<DisplayItem> {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") {
					items.push({ type: "text", text: part.text });
				} else if (part.type === "toolCall") {
					items.push({ type: "toolCall", name: part.name, args: part.arguments });
				}
			}
		}
	}
	return items;
}

/** Sum usage statistics across multiple subagent runs. */
export function aggregateUsage(results: ReadonlyArray<SingleResult>): UsageStats {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let cost = 0;
	let turns = 0;
	for (const result of results) {
		input += result.usage.input;
		output += result.usage.output;
		cacheRead += result.usage.cacheRead;
		cacheWrite += result.usage.cacheWrite;
		cost += result.usage.cost;
		turns += result.usage.turns;
	}
	return { input, output, cacheRead, cacheWrite, cost, contextTokens: 0, turns };
}

/** Format a token count compactly (e.g. `950`, `4.2k`, `128k`, `1.4M`). */
export function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

/** Format usage stats and optional model name into a compact status footer string. */
export function formatUsageStats(usage: UsageStats, model?: string): string {
	const parts: string[] = [];
	if (usage.turns > 0) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input > 0) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output > 0) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead > 0) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite > 0) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost > 0) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens > 0) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	if (model) parts.push(model);
	return parts.join(" ");
}
