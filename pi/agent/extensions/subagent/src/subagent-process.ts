import * as NodeServices from "@effect/platform-node/NodeServices";
import { Context, Effect, FileSystem, Layer, Option, Path, Ref, Result, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
	type DispatchDefaults,
	ProcessOutcome,
	PromptFileError,
	type ResolvedAgent,
	type SingleResult,
	SubagentSpawnError,
	applyMessageToResult,
	buildPiArgs,
	createUnstartedResult,
	emptyUsageStats,
	finalizeResult,
	parseJsonMessageLine,
	parseTerminationSignal,
} from "./domain.ts";

/** Resolved OS command and argument list for launching a child `pi` process. */
export interface PiInvocation {
	readonly command: string;
	readonly args: ReadonlyArray<string>;
}

/** Optional overrides for constructing {@link Service}. */
export interface SubagentProcessOptions {
	/** Custom invocation resolver (primarily for deterministic integration tests). */
	readonly resolveInvocation?: (args: ReadonlyArray<string>) => Effect.Effect<PiInvocation>;
}

/** Input required to execute one resolved subagent in an isolated child process. */
export interface RunAgentRequest {
	readonly dispatchDefaults: DispatchDefaults;
	readonly resolvedAgent: ResolvedAgent;
	readonly agentName: string;
	readonly task: string;
	readonly modelOverride?: string | undefined;
	readonly configuredModel?: string | undefined;
	readonly step?: number | undefined;
	readonly onUpdate?: ((snapshot: SingleResult) => Effect.Effect<void>) | undefined;
}

/** Contract for executing a single subagent in an isolated child process. */
export interface Interface {
	/** Spawn and run one subagent, streaming updates and returning its terminal {@link SingleResult}. */
	readonly run: (request: RunAgentRequest) => Effect.Effect<SingleResult>;
}

/** Adapter service owning child `pi` process execution, temp prompt lifetime, and JSONL streaming. */
export class Service extends Context.Service<Service, Interface>()("pi-subagent/SubagentProcess") {}

/**
 * Determine how to invoke the current `pi` executable across Node, Bun binaries, and PATH installs.
 *
 * @param args - CLI flags and prompt arguments to forward to the child `pi` process.
 * @returns An Effect yielding the concrete {@link PiInvocation}.
 */
export const resolvePiInvocation = Effect.fn("SubagentProcess.resolvePiInvocation")(function* (
	args: ReadonlyArray<string>,
) {
	const fsService = yield* FileSystem.FileSystem;
	const pathService = yield* Path.Path;
	const currentScript = process.argv[1];
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));

	if (currentScript !== undefined && !isBunVirtualScript) {
		const exists = yield* fsService.exists(currentScript).pipe(Effect.catch(() => Effect.succeed(false)));
		if (exists) {
			return { command: process.execPath, args: [currentScript, ...args] } satisfies PiInvocation;
		}
	}

	const execName = pathService.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: process.execPath, args } satisfies PiInvocation;
	}

	return { command: "pi", args } satisfies PiInvocation;
});

/** Build the {@link Service} implementation from `ChildProcessSpawner`, `FileSystem`, and `Path`. */
export const make = (
	options?: SubagentProcessOptions,
): Effect.Effect<Interface, never, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fsService = yield* FileSystem.FileSystem;
		const pathService = yield* Path.Path;
		const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

		const getInvocation = (args: ReadonlyArray<string>): Effect.Effect<PiInvocation> =>
			options?.resolveInvocation !== undefined
				? options.resolveInvocation(args)
				: resolvePiInvocation(args).pipe(
						Effect.provideService(FileSystem.FileSystem, fsService),
						Effect.provideService(Path.Path, pathService),
					);

		const run = Effect.fn("SubagentProcess.run")(function* (request: RunAgentRequest) {
			const agent = request.resolvedAgent.agent;
			if (agent === undefined) {
				const available =
					request.resolvedAgent.available.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
				return createUnstartedResult(
					request.agentName,
					request.task,
					request.step,
					"failed",
					`Unknown agent: "${request.agentName}". Available agents: ${available}.`,
				);
			}

			const initialModel = buildPiArgs({
				agent,
				task: request.task,
				modelOverride: request.modelOverride,
				configuredModel: request.configuredModel,
				dispatchDefaults: request.dispatchDefaults,
			}).model;

			const stateRef = yield* Ref.make<SingleResult>({
				agent: request.agentName,
				agentSource: agent.source,
				task: request.task,
				status: "running",
				exitCode: null,
				messages: [],
				stderr: "",
				usage: emptyUsageStats(),
				...(initialModel !== undefined ? { model: initialModel } : {}),
				...(request.step !== undefined ? { step: request.step } : {}),
			});

			const emitUpdate = Effect.fnUntraced(function* () {
				if (request.onUpdate === undefined) return;
				const snapshot = yield* Ref.get(stateRef);
				yield* request.onUpdate(snapshot);
			});

			const executeScoped = Effect.scoped(
				Effect.gen(function* () {
					let systemPromptFile: string | undefined;
					if (agent.systemPrompt.trim().length > 0) {
						const tmpDir = yield* fsService
							.makeTempDirectoryScoped({ prefix: "pi-subagent-" })
							.pipe(
								Effect.mapError(
									(cause) =>
										new PromptFileError({
											message: "Failed to create temporary prompt directory",
											cause,
										}),
								),
							);
						const safeName = agent.name.replace(/[^\w.-]+/g, "_");
						const filePath = pathService.join(tmpDir, `prompt-${safeName}.md`);
						yield* fsService
							.writeFileString(filePath, agent.systemPrompt, { mode: 0o600 })
							.pipe(
								Effect.mapError(
									(cause) =>
										new PromptFileError({
											message: "Failed to write temporary system prompt file",
											cause,
										}),
								),
							);
						systemPromptFile = filePath;
					}

					const { args } = buildPiArgs({
						agent,
						task: request.task,
						modelOverride: request.modelOverride,
						configuredModel: request.configuredModel,
						dispatchDefaults: request.dispatchDefaults,
						systemPromptFile,
					});

					yield* emitUpdate();

					const invocation = yield* getInvocation(args);
					const child = yield* spawner
						.spawn(
							ChildProcess.make(invocation.command, invocation.args, {
								cwd: request.resolvedAgent.cwd,
								stdin: "ignore",
								stdout: "pipe",
								stderr: "pipe",
								forceKillAfter: "5 seconds",
							}),
						)
						.pipe(
							Effect.mapError(
								(cause) =>
									new SubagentSpawnError({
										message: cause.message,
										cause,
									}),
							),
						);

					const readStdout = child.stdout.pipe(
						Stream.decodeText(),
						Stream.splitLines,
						Stream.runForEach((line) => {
							const parsed = parseJsonMessageLine(line);
							if (Option.isNone(parsed)) return Effect.void;
							return Ref.update(stateRef, (current) => applyMessageToResult(current, parsed.value)).pipe(
								Effect.andThen(emitUpdate()),
							);
						}),
						Effect.catch(() => Effect.void),
					);

					const readStderr = child.stderr.pipe(
						Stream.decodeText(),
						Stream.runForEach((chunk) =>
							Ref.update(stateRef, (current) => ({ ...current, stderr: current.stderr + chunk })),
						),
						Effect.catch(() => Effect.void),
					);

					const [exitResult] = yield* Effect.all([Effect.result(child.exitCode), readStdout, readStderr], {
						concurrency: "unbounded",
					});

					if (Result.isSuccess(exitResult)) {
						return ProcessOutcome.Exited({ code: Number(exitResult.success) });
					}

					const signal = parseTerminationSignal(exitResult.failure.message);
					if (Option.isSome(signal)) {
						return ProcessOutcome.Signaled({ signal: signal.value });
					}

					return ProcessOutcome.SpawnFailed({ message: exitResult.failure.message });
				}),
			).pipe(
				Effect.catchTags({
					"Subagent.PromptFileError": (error) =>
						Effect.succeed(ProcessOutcome.SpawnFailed({ message: error.message })),
					"Subagent.SpawnError": (error) =>
						Effect.succeed(ProcessOutcome.SpawnFailed({ message: error.message })),
				}),
			);

			const outcome = yield* executeScoped;
			return yield* Ref.updateAndGet(stateRef, (current) => finalizeResult(current, outcome));
		});

		return Service.of({ run });
	});

/** Dependency-preserving Layer for {@link Service}, requiring `ChildProcessSpawner`, `FileSystem`, and `Path`. */
export const layerWithoutDependencies = (options?: SubagentProcessOptions) => Layer.effect(Service, make(options));

/** Ready-to-use Node Layer for {@link Service}. */
export const layer = (options?: SubagentProcessOptions) =>
	layerWithoutDependencies(options).pipe(Layer.provide(NodeServices.layer));
