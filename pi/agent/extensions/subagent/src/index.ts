import * as nodePath from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Cause, Effect, Exit, ManagedRuntime } from "effect";
import { Type } from "typebox";
import { loadUserAgentsSync } from "./agent-catalog.ts";
import {
	type SubagentDetails,
	createUnstartedResult,
	formatSubagentDescription,
	markDetailsAborted,
} from "./domain.ts";
import { renderSubagentCall, renderSubagentResult } from "./render.ts";
import * as SubagentRunner from "./subagent-runner.ts";

const AGENT_PARAM_DESCRIPTION =
	"The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead.";

const MODEL_PARAM_DESCRIPTION =
	'NEVER set this unless the user explicitly asks for a particular model or thinking level. Written as "provider/modelID", or "provider/modelID:thinking" (e.g. off, minimal, low, medium, high, xhigh, max) to include a thinking level.';

const TaskItem = Type.Object({
	agent: Type.String({ description: AGENT_PARAM_DESCRIPTION }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	model: Type.Optional(Type.String({ description: MODEL_PARAM_DESCRIPTION })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: AGENT_PARAM_DESCRIPTION }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	model: Type.Optional(Type.String({ description: MODEL_PARAM_DESCRIPTION })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: `${AGENT_PARAM_DESCRIPTION} (for single mode)` })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	model: Type.Optional(Type.String({ description: `${MODEL_PARAM_DESCRIPTION} (for single mode)` })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

type SubagentRuntime = ManagedRuntime.ManagedRuntime<SubagentRunner.Service, never>;

/** Register the Effect-backed `subagent` tool and manage its `ManagedRuntime` lifecycle. */
export default function subagentExtension(pi: ExtensionAPI): void {
	let runtime: SubagentRuntime | undefined;

	const getRuntime = (): SubagentRuntime => {
		if (runtime === undefined) {
			runtime = ManagedRuntime.make(SubagentRunner.layer);
		}
		return runtime;
	};

	pi.on("session_shutdown", async () => {
		if (runtime !== undefined) {
			const current = runtime;
			runtime = undefined;
			await current.dispose();
		}
	});

	// Tool execute results cannot set runtime error state directly, so patch it through the result hook.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as SubagentDetails | undefined;
		if (details?.isError) return { isError: true };
	});

	const userAgentsDir = nodePath.join(getAgentDir(), "agents");
	const initialDescription = formatSubagentDescription(
		userAgentsDir,
		CONFIG_DIR_NAME,
		loadUserAgentsSync(userAgentsDir),
	);

	pi.registerTool<typeof SubagentParams, SubagentDetails>({
		name: "subagent",
		label: "Subagent",
		promptSnippet: "Delegate tasks to specialized subagents with isolated context (single, parallel, or chained)",
		description: initialDescription,
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (signal?.aborted) {
				const mode = params.chain?.length ? "chain" : params.tasks?.length ? "parallel" : "single";
				const unstarted =
					mode === "single" && params.agent && params.task
						? [createUnstartedResult(params.agent, params.task, undefined, "aborted", "Subagent was aborted before starting")]
						: [];
				return {
					content: [{ type: "text", text: "Subagent was aborted before starting." }],
					details: { mode, results: unstarted, isError: true } satisfies SubagentDetails,
				};
			}

			let latestDetails: SubagentDetails | undefined;
			const program = Effect.gen(function* () {
				const runner = yield* SubagentRunner.Service;
				return yield* runner.execute({
					params,
					cwd: ctx.cwd,
					dispatchDefaults: {
						model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
						thinkingLevel: ctx.thinkingLevel,
					},
					projectTrusted: ctx.isProjectTrusted(),
					confirmProjectAgents: ctx.hasUI
						? (agents) =>
								Effect.promise(async () => {
									const sources = agents.map((agent) => `- ${agent.name}: ${agent.filePath}`).join("\n");
									return ctx.ui.confirm(
										"Run project-local agents?",
										`Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
									);
								})
						: undefined,
					onProgress: (progress) =>
						Effect.sync(() => {
							latestDetails = progress.details;
							onUpdate?.({
								content: [{ type: "text", text: progress.text }],
								details: progress.details,
							});
						}),
				});
			});

			const exit = await getRuntime().runPromiseExit(program, signal ? { signal } : undefined);

			if (Exit.isSuccess(exit)) {
				return {
					content: [{ type: "text", text: exit.value.text }],
					details: exit.value.details,
				};
			}

			if (Cause.hasInterrupts(exit.cause)) {
				const mode = params.chain?.length ? "chain" : params.tasks?.length ? "parallel" : "single";
				const abortedDetails =
					latestDetails !== undefined
						? markDetailsAborted(latestDetails)
						: ({
								mode,
								results:
									mode === "single" && params.agent && params.task
										? [createUnstartedResult(params.agent, params.task, undefined, "aborted", "Subagent was aborted")]
										: [],
								isError: true,
							} satisfies SubagentDetails);
				return {
					content: [{ type: "text", text: "Agent aborted: Subagent was aborted" }],
					details: abortedDetails,
				};
			}

			const failReason = exit.cause.reasons.find(Cause.isFailReason);
			if (failReason !== undefined) {
				const error = failReason.error;
				if (error._tag === "Subagent.ProjectAgentsRejectedError") {
					return {
						content: [{ type: "text", text: error.message }],
						details: { mode: error.mode, results: [], isError: false } satisfies SubagentDetails,
					};
				}
				if (error._tag === "Subagent.ConfigError") {
					const mode = params.chain?.length ? "chain" : params.tasks?.length ? "parallel" : "single";
					return {
						content: [{ type: "text", text: error.message }],
						details: { mode, results: [], isError: true } satisfies SubagentDetails,
					};
				}
				return {
					content: [{ type: "text", text: error.message }],
					details: { mode: error.mode, results: [], isError: true } satisfies SubagentDetails,
				};
			}

			return {
				content: [{ type: "text", text: `Subagent defect: ${Cause.pretty(exit.cause)}` }],
				details: { mode: "single", results: [], isError: true } satisfies SubagentDetails,
			};
		},

		renderCall(args, theme, _context) {
			return renderSubagentCall(args, theme);
		},

		renderResult(result, { expanded }, theme, _context) {
			return renderSubagentResult(result, expanded, theme);
		},
	});
}
