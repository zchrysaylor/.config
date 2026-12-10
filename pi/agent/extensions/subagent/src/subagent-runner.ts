import * as NodeServices from "@effect/platform-node/NodeServices";
import { Context, Effect, FileSystem, Layer, Path, Ref } from "effect";
import * as AgentCatalog from "./agent-catalog.ts";
import * as SubagentConfig from "./config.ts";
import {
	type AgentConfig,
	type AgentScope,
	type DispatchDefaults,
	ExecutionPlan,
	type InvalidSubagentRequestError,
	MAX_CONCURRENCY,
	ProjectAgentsRejectedError,
	type RawSubagentParams,
	type ResolvedAgent,
	type SingleResult,
	type SubagentDetails,
	type SubagentMode,
	createPendingResult,
	formatAvailableAgents,
	getFinalOutput,
	getResultOutput,
	isFailedResult,
	parseAgentScope,
	parseExecutionPlan,
	truncateModelOutput,
	truncateParallelOutput,
} from "./domain.ts";
import * as SubagentProcess from "./subagent-process.ts";

/** Streaming progress payload emitted while a subagent run is executing. */
export interface SubagentProgress {
	readonly text: string;
	readonly details: SubagentDetails;
}

/** Final output and structured details returned by {@link Interface.execute}. */
export interface ExecuteSubagentResult {
	readonly text: string;
	readonly details: SubagentDetails;
}

/** Input to {@link Interface.execute} from an entrypoint adapter. */
export interface ExecuteSubagentRequest {
	readonly params: RawSubagentParams;
	readonly cwd: string;
	readonly dispatchDefaults: DispatchDefaults;
	readonly projectTrusted: boolean;
	/** Optional interactive confirmation gate for untrusted repo-local agents. */
	readonly confirmProjectAgents?: ((agents: ReadonlyArray<AgentConfig>) => Effect.Effect<boolean>) | undefined;
	/** Optional streaming progress observer for live UI updates and abort snapshot tracking. */
	readonly onProgress?: ((progress: SubagentProgress) => Effect.Effect<void>) | undefined;
}

/** Optional configuration overrides for constructing {@link Service}. */
export interface SubagentRunnerOptions {
	/** Custom path to the machine-local subagent JSON config file. Defaults to `<getAgentDir()>/subagent.json`. */
	readonly configPath?: string | undefined;
}

/** Application service contract coordinating single, parallel, and chained subagent runs. */
export interface Interface {
	/** Validate parameters, load local config, enforce project-agent approval, and execute the requested plan. */
	readonly execute: (
		request: ExecuteSubagentRequest,
	) => Effect.Effect<
		ExecuteSubagentResult,
		InvalidSubagentRequestError | ProjectAgentsRejectedError | SubagentConfig.SubagentConfigError
	>;
}

/** Application service owning subagent orchestration policy across all execution modes. */
export class Service extends Context.Service<Service, Interface>()("pi-subagent/SubagentRunner") {}

const makeDetails = (
	mode: SubagentMode,
	results: ReadonlyArray<SingleResult>,
	forceError = false,
): SubagentDetails => ({
	mode,
	results,
	isError: forceError || results.some(isFailedResult),
});

/** Build the {@link Service} implementation from `AgentCatalog`, `SubagentProcess`, `FileSystem`, and `Path`. */
export const make = (
	options?: SubagentRunnerOptions,
): Effect.Effect<
	Interface,
	never,
	AgentCatalog.Service | SubagentProcess.Service | FileSystem.FileSystem | Path.Path
> =>
	Effect.gen(function* () {
	const catalog = yield* AgentCatalog.Service;
	const processRunner = yield* SubagentProcess.Service;
	const fsService = yield* FileSystem.FileSystem;
	const pathService = yield* Path.Path;

	const safeRealPath = (target: string): Effect.Effect<string> =>
		fsService.realPath(target).pipe(Effect.catch(() => Effect.succeed(pathService.resolve(target))));

	const enforceProjectApproval = Effect.fn("SubagentRunner.enforceProjectApproval")(function* (input: {
		readonly mode: SubagentMode;
		readonly scope: AgentScope;
		readonly confirmEnabled: boolean;
		readonly projectTrusted: boolean;
		readonly sessionProjectAgentsDir: string | null;
		readonly resolvedAgents: ReadonlyArray<ResolvedAgent>;
		readonly confirm: ((agents: ReadonlyArray<AgentConfig>) => Effect.Effect<boolean>) | undefined;
	}) {
		if (
			(input.scope !== "project" && input.scope !== "both") ||
			!input.confirmEnabled ||
			input.confirm === undefined
		) {
			return;
		}

		const byPath = new Map<string, AgentConfig>();
		for (const resolved of input.resolvedAgents) {
			if (resolved.agent?.source === "project") {
				byPath.set(resolved.agent.filePath, resolved.agent);
			}
		}
		if (byPath.size === 0) return;

		const trustedDir =
			input.projectTrusted && input.sessionProjectAgentsDir !== null
				? yield* safeRealPath(input.sessionProjectAgentsDir)
				: undefined;

		const unapproved: AgentConfig[] = [];
		for (const agent of byPath.values()) {
			const agentDir = yield* safeRealPath(pathService.dirname(agent.filePath));
			if (trustedDir === undefined || agentDir !== trustedDir) {
				unapproved.push(agent);
			}
		}
		if (unapproved.length === 0) return;

		const approved = yield* input.confirm(unapproved);
		if (!approved) {
			return yield* new ProjectAgentsRejectedError({
				mode: input.mode,
				message: "Canceled: project-local agents not approved.",
			});
		}
	});

	const execute = Effect.fn("SubagentRunner.execute")(function* (request: ExecuteSubagentRequest) {
		const scope = parseAgentScope(request.params.agentScope);
		const localConfig = yield* SubagentConfig.load(options?.configPath).pipe(
			Effect.provideService(FileSystem.FileSystem, fsService),
			Effect.provideService(Path.Path, pathService),
		);
		const sessionDiscovery = yield* catalog.discover(request.cwd, scope);
		const plan = yield* parseExecutionPlan(request.params, formatAvailableAgents(sessionDiscovery.agents));

		const emitProgress = (progress: SubagentProgress): Effect.Effect<void> =>
			request.onProgress !== undefined ? request.onProgress(progress) : Effect.void;

		return yield* ExecutionPlan.$match(plan, {
			Single: ({ item, scope: planScope, confirmProjectAgents }) =>
				Effect.gen(function* () {
					const resolved = yield* catalog.resolve(request.cwd, planScope, item.agent, item.cwd);
					yield* enforceProjectApproval({
						mode: "single",
						scope: planScope,
						confirmEnabled: confirmProjectAgents,
						projectTrusted: request.projectTrusted,
						sessionProjectAgentsDir: sessionDiscovery.projectAgentsDir,
						resolvedAgents: [resolved],
						confirm: request.confirmProjectAgents,
					});

					const result = yield* processRunner.run({
						dispatchDefaults: request.dispatchDefaults,
						resolvedAgent: resolved,
						agentName: item.agent,
						task: item.task,
						modelOverride: item.model,
						configuredModel: SubagentConfig.resolveConfiguredModel(localConfig, item.agent),
						onUpdate: (snapshot) =>
							emitProgress({
								text: getFinalOutput(snapshot.messages) || "(running...)",
								details: makeDetails("single", [snapshot]),
							}),
					});

					const details = makeDetails("single", [result]);
					if (isFailedResult(result)) {
						const errorMsg = getResultOutput(result);
						return {
							text: truncateModelOutput(`Agent ${result.stopReason || result.status}: ${errorMsg}`),
							details,
						};
					}

					return {
						text: truncateModelOutput(getFinalOutput(result.messages) || "(no output)"),
						details,
					};
				}),

			Parallel: ({ tasks, scope: planScope, confirmProjectAgents }) =>
				Effect.gen(function* () {
					const resolvedTasks = yield* Effect.forEach(tasks, (task) =>
						catalog.resolve(request.cwd, planScope, task.agent, task.cwd),
					);
					yield* enforceProjectApproval({
						mode: "parallel",
						scope: planScope,
						confirmEnabled: confirmProjectAgents,
						projectTrusted: request.projectTrusted,
						sessionProjectAgentsDir: sessionDiscovery.projectAgentsDir,
						resolvedAgents: resolvedTasks,
						confirm: request.confirmProjectAgents,
					});

					const resultsRef = yield* Ref.make<ReadonlyArray<SingleResult>>(
						tasks.map((task) => createPendingResult(task.agent, task.task)),
					);

					const emitParallelProgress = Effect.fnUntraced(function* () {
						const snapshot = yield* Ref.get(resultsRef);
						const running = snapshot.filter((item) => item.status === "running").length;
						const pending = snapshot.filter((item) => item.status === "pending").length;
						const done = snapshot.length - running - pending;
						yield* emitProgress({
							text: `Parallel: ${done}/${snapshot.length} done, ${running} running, ${pending} pending...`,
							details: makeDetails("parallel", snapshot),
						});
					});

					const updateSlot = (index: number, value: SingleResult): Effect.Effect<void> =>
						Ref.update(resultsRef, (current) => current.map((item, i) => (i === index ? value : item))).pipe(
							Effect.andThen(emitParallelProgress()),
						);

					const results = yield* Effect.forEach(
						tasks,
						(task, index) => {
							const resolved = resolvedTasks[index];
							if (resolved === undefined) {
								return Effect.die(new Error(`Missing resolved agent for parallel task index ${index}`));
							}
							return processRunner
								.run({
									dispatchDefaults: request.dispatchDefaults,
									resolvedAgent: resolved,
									agentName: task.agent,
									task: task.task,
									modelOverride: task.model,
									configuredModel: SubagentConfig.resolveConfiguredModel(localConfig, task.agent),
									onUpdate: (snapshot) => updateSlot(index, snapshot),
								})
								.pipe(Effect.tap((finalResult) => updateSlot(index, finalResult)));
						},
						{ concurrency: MAX_CONCURRENCY },
					);

					const successCount = results.filter((item) => !isFailedResult(item)).length;
					const summaries = results.map((item) => {
						const output = truncateParallelOutput(getResultOutput(item));
						const status =
							isFailedResult(item) && item.stopReason && item.stopReason !== "end"
								? `${item.status} (${item.stopReason})`
								: item.status;
						return `### [${item.agent}] ${status}\n\n${output}`;
					});

					return {
						text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						details: makeDetails("parallel", results),
					};
				}),

			Chain: ({ steps, scope: planScope, confirmProjectAgents }) =>
				Effect.gen(function* () {
					const resolvedSteps = yield* Effect.forEach(steps, (step) =>
						catalog.resolve(request.cwd, planScope, step.agent, step.cwd),
					);
					yield* enforceProjectApproval({
						mode: "chain",
						scope: planScope,
						confirmEnabled: confirmProjectAgents,
						projectTrusted: request.projectTrusted,
						sessionProjectAgentsDir: sessionDiscovery.projectAgentsDir,
						resolvedAgents: resolvedSteps,
						confirm: request.confirmProjectAgents,
					});

					const completed: SingleResult[] = [];
					let previousOutput = "";

					for (let i = 0; i < steps.length; i++) {
						const step = steps[i];
						const resolved = resolvedSteps[i];
						if (step === undefined || resolved === undefined) continue;

						const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);
						const priorSnapshot = [...completed];

						const result = yield* processRunner.run({
							dispatchDefaults: request.dispatchDefaults,
							resolvedAgent: resolved,
							agentName: step.agent,
							task: taskWithContext,
							modelOverride: step.model,
							configuredModel: SubagentConfig.resolveConfiguredModel(localConfig, step.agent),
							step: i + 1,
							onUpdate: (snapshot) =>
								emitProgress({
									text: getFinalOutput(snapshot.messages) || "(running...)",
									details: makeDetails("chain", [...priorSnapshot, snapshot]),
								}),
						});

						completed.push(result);

						if (isFailedResult(result)) {
							const errorMsg = getResultOutput(result);
							return {
								text: truncateModelOutput(`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}`),
								details: makeDetails("chain", completed),
							};
						}

						previousOutput = getFinalOutput(result.messages);
					}

					const lastResult = completed[completed.length - 1];
					const finalOutput = lastResult !== undefined ? getFinalOutput(lastResult.messages) : "";
					return {
						text: truncateModelOutput(finalOutput || "(no output)"),
						details: makeDetails("chain", completed),
					};
				}),
		});
	});

	return Service.of({ execute });
});

/** Dependency-preserving Layer for {@link Service}. */
export const layerWithoutDependencies = (options?: SubagentRunnerOptions) => Layer.effect(Service, make(options));

/** Ready-to-use production Node Layer for {@link Service}. */
export const layer = layerWithoutDependencies().pipe(
	Layer.provide(Layer.mergeAll(AgentCatalog.layerWithoutDependencies(), SubagentProcess.layerWithoutDependencies())),
	Layer.provide(NodeServices.layer),
);
