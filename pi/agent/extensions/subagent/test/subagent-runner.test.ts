import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Ref } from "effect";
import * as AgentCatalog from "../src/agent-catalog.ts";
import { MAX_CONCURRENCY, type SingleResult, emptyUsageStats } from "../src/domain.ts";
import * as SubagentProcess from "../src/subagent-process.ts";
import * as SubagentRunner from "../src/subagent-runner.ts";

const makeAssistantMessage = (text: string, model = "gemini-4-neon"): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-responses",
	provider: "google-ai-ultra",
	model,
	usage: {
		input: 10,
		output: 20,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 30,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 },
	},
	stopReason: "stop",
	timestamp: 1,
});

const makeResult = (overrides: Partial<SingleResult> & Pick<SingleResult, "agent" | "task">): SingleResult => ({
	agentSource: "user",
	status: "completed",
	exitCode: 0,
	messages: [makeAssistantMessage(`done:${overrides.task}`)],
	stderr: "",
	usage: { ...emptyUsageStats(), turns: 1, input: 10, output: 20, cost: 0.001 },
	...overrides,
});

async function setupAgentFixture() {
	const root = await mkdtemp(join(tmpdir(), "pi-subagent-runner-"));
	const userAgentsDir = join(root, "user-agents");
	const projectDir = join(root, "project");
	const projectAgentsDir = join(projectDir, ".pi", "agents");
	await mkdir(userAgentsDir, { recursive: true });
	await mkdir(projectAgentsDir, { recursive: true });

	const configPath = join(root, "subagent.json");
	await writeFile(
		configPath,
		JSON.stringify({
			models: {
				explore: "google-ai-ultra/gemini-4-hydrogen",
				general: "google-ai-ultra/gemini-4-neon",
			},
		}),
	);
	await writeFile(
		join(userAgentsDir, "explore.md"),
		`---\nname: explore\ndescription: Fast recon\ntools: read, grep\n---\nExplore instructions`,
	);
	await writeFile(
		join(userAgentsDir, "general.md"),
		`---\nname: general\ndescription: General worker\n---\nGeneral instructions`,
	);
	await writeFile(
		join(projectAgentsDir, "local.md"),
		`---\nname: local\ndescription: Repo-local agent\n---\nLocal instructions`,
	);

	return {
		root,
		userAgentsDir,
		projectDir,
		configPath,
		cleanup: () => rm(root, { recursive: true, force: true }),
	};
}

test("SubagentRunner handles single mode with subagent.json defaults + model override, chain {previous}, and stop-on-failure", async () => {
	const fixture = await setupAgentFixture();
	try {
		const recorded: Array<{
			readonly agent: string;
			readonly task: string;
			readonly modelOverride?: string | undefined;
			readonly configuredModel?: string | undefined;
		}> = [];

		const fakeProcess = Layer.succeed(
			SubagentProcess.Service,
			SubagentProcess.Service.of({
				run: (req) =>
					Effect.gen(function* () {
						recorded.push({
							agent: req.agentName,
							task: req.task,
							modelOverride: req.modelOverride,
							configuredModel: req.configuredModel,
						});
						if (req.task.includes("FAIL")) {
							return makeResult({
								agent: req.agentName,
								task: req.task,
								status: "failed",
								exitCode: 1,
								messages: [],
								errorMessage: "boom",
								...(req.step !== undefined ? { step: req.step } : {}),
							});
						}
						const result = makeResult({
							agent: req.agentName,
							task: req.task,
							model: req.modelOverride ?? req.configuredModel ?? req.resolvedAgent.agent?.model,
							messages: [makeAssistantMessage(`out(${req.agentName}:${req.task})`)],
							...(req.step !== undefined ? { step: req.step } : {}),
						});
						if (req.onUpdate) yield* req.onUpdate(result);
						return result;
					}),
			}),
		);

		const layer = SubagentRunner.layerWithoutDependencies({ configPath: fixture.configPath }).pipe(
			Layer.provide(Layer.mergeAll(AgentCatalog.layerWithoutDependencies({ userAgentsDir: fixture.userAgentsDir }), fakeProcess)),
			Layer.provide(NodeServices.layer),
		);

		const single = await Effect.runPromise(
			Effect.flatMap(SubagentRunner.Service, (runner) =>
				runner.execute({
					params: { agent: "general", task: "refactor", model: "pi-claude-cli/claude-opus-5-5:high" },
					cwd: fixture.projectDir,
					dispatchDefaults: {},
					projectTrusted: false,
				}),
			).pipe(Effect.provide(layer)),
		);
		assert.equal(single.text, "out(general:refactor)");
		assert.equal(single.details.isError, false);
		assert.equal(recorded[0]?.modelOverride, "pi-claude-cli/claude-opus-5-5:high");
		assert.equal(recorded[0]?.configuredModel, "google-ai-ultra/gemini-4-neon");

		const chain = await Effect.runPromise(
			Effect.flatMap(SubagentRunner.Service, (runner) =>
				runner.execute({
					params: {
						chain: [
							{ agent: "explore", task: "find auth" },
							{ agent: "general", task: "implement using {previous}" },
						],
					},
					cwd: fixture.projectDir,
					dispatchDefaults: {},
					projectTrusted: false,
				}),
			).pipe(Effect.provide(layer)),
		);
		assert.equal(chain.details.mode, "chain");
		assert.equal(chain.details.results.length, 2);
		assert.equal(chain.text, "out(general:implement using out(explore:find auth))");

		const failedChain = await Effect.runPromise(
			Effect.flatMap(SubagentRunner.Service, (runner) =>
				runner.execute({
					params: {
						chain: [
							{ agent: "explore", task: "FAIL step1" },
							{ agent: "general", task: "should not run" },
						],
					},
					cwd: fixture.projectDir,
					dispatchDefaults: {},
					projectTrusted: false,
				}),
			).pipe(Effect.provide(layer)),
		);
		assert.equal(failedChain.details.isError, true);
		assert.equal(failedChain.details.results.length, 1);
		assert.match(failedChain.text, /Chain stopped at step 1/);
	} finally {
		await fixture.cleanup();
	}
});

test("SubagentRunner enforces MAX_CONCURRENCY in parallel mode without sleeps and reports partial failures", async () => {
	const fixture = await setupAgentFixture();
	try {
		const program = Effect.gen(function* () {
			const activeRef = yield* Ref.make(0);
			const peakRef = yield* Ref.make(0);
			const gate = yield* Deferred.make<void>();
			const reachedMax = yield* Deferred.make<void>();

			const fakeProcess = Layer.succeed(
				SubagentProcess.Service,
				SubagentProcess.Service.of({
					run: (req) =>
						Effect.gen(function* () {
							const active = yield* Ref.updateAndGet(activeRef, (n) => n + 1);
							yield* Ref.update(peakRef, (peak) => Math.max(peak, active));
							if (active === MAX_CONCURRENCY) {
								yield* Deferred.succeed(reachedMax, undefined);
							}
							yield* Deferred.await(gate);
							yield* Ref.update(activeRef, (n) => n - 1);
							if (req.task === "task-2") {
								return makeResult({
									agent: req.agentName,
									task: req.task,
									status: "failed",
									exitCode: 1,
									messages: [],
									errorMessage: "failed task 2",
								});
							}
							return makeResult({ agent: req.agentName, task: req.task });
						}),
				}),
			);

			const layer = SubagentRunner.layerWithoutDependencies({ configPath: fixture.configPath }).pipe(
				Layer.provide(
					Layer.mergeAll(AgentCatalog.layerWithoutDependencies({ userAgentsDir: fixture.userAgentsDir }), fakeProcess),
				),
				Layer.provide(NodeServices.layer),
			);

			const tasks = Array.from({ length: 6 }, (_, i) => ({ agent: "explore", task: `task-${i}` }));
			const fiber = yield* Effect.flatMap(SubagentRunner.Service, (runner) =>
				runner.execute({
					params: { tasks },
					cwd: fixture.projectDir,
					dispatchDefaults: {},
					projectTrusted: false,
				}),
			).pipe(Effect.provide(layer), Effect.forkChild);

			yield* Deferred.await(reachedMax);
			yield* Deferred.succeed(gate, undefined);
			const result = yield* Fiber.join(fiber);
			const peak = yield* Ref.get(peakRef);
			return { result, peak };
		});

		const { result, peak } = await Effect.runPromise(program);
		assert.equal(peak, MAX_CONCURRENCY);
		assert.equal(result.details.mode, "parallel");
		assert.equal(result.details.isError, true);
		assert.match(result.text, /Parallel: 5\/6 succeeded/);
		assert.match(result.text, /failed task 2/);
	} finally {
		await fixture.cleanup();
	}
});

test("SubagentRunner enforces project-local agent confirmation based on trust context", async () => {
	const fixture = await setupAgentFixture();
	try {
		const fakeProcess = Layer.succeed(
			SubagentProcess.Service,
			SubagentProcess.Service.of({
				run: (req) => Effect.succeed(makeResult({ agent: req.agentName, task: req.task, agentSource: "project" })),
			}),
		);

		const layer = SubagentRunner.layerWithoutDependencies({ configPath: fixture.configPath }).pipe(
			Layer.provide(Layer.mergeAll(AgentCatalog.layerWithoutDependencies({ userAgentsDir: fixture.userAgentsDir }), fakeProcess)),
			Layer.provide(NodeServices.layer),
		);

		let promptedCount = 0;
		const rejected = await Effect.runPromiseExit(
			Effect.flatMap(SubagentRunner.Service, (runner) =>
				runner.execute({
					params: { agent: "local", task: "run local", agentScope: "both" },
					cwd: fixture.projectDir,
					dispatchDefaults: {},
					projectTrusted: false,
					confirmProjectAgents: () =>
						Effect.sync(() => {
							promptedCount += 1;
							return false;
						}),
				}),
			).pipe(Effect.provide(layer)),
		);
		assert.equal(promptedCount, 1);
		assert.ok(Exit.isFailure(rejected));
		const failReason = rejected.cause.reasons.find(Cause.isFailReason);
		assert.equal(failReason?.error._tag, "Subagent.ProjectAgentsRejectedError");

		const trustedResult = await Effect.runPromise(
			Effect.flatMap(SubagentRunner.Service, (runner) =>
				runner.execute({
					params: { agent: "local", task: "run local", agentScope: "both" },
					cwd: fixture.projectDir,
					dispatchDefaults: {},
					projectTrusted: true,
					confirmProjectAgents: () =>
						Effect.sync(() => {
							promptedCount += 1;
							return false;
						}),
				}),
			).pipe(Effect.provide(layer)),
		);
		assert.equal(promptedCount, 1);
		assert.equal(trustedResult.details.isError, false);
	} finally {
		await fixture.cleanup();
	}
});

test("SubagentProcess streams JSONL, cleans up temp prompt file, and terminates child on fiber interrupt", async () => {
	const fixture = await setupAgentFixture();
	try {
		const fakePi = join(fixture.root, "fake-pi.mjs");
		const argsLog = join(fixture.root, "args.json");
		const startedMarker = join(fixture.root, "started.txt");

		await writeFile(
			fakePi,
			`import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const promptIdx = args.indexOf("--append-system-prompt");
const promptPath = promptIdx >= 0 ? args[promptIdx + 1] : undefined;
const promptText = promptPath ? readFileSync(promptPath, "utf8") : "";
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ args, promptPath, promptText }));

if (args.at(-1)?.includes("HANG")) {
  writeFileSync(${JSON.stringify(startedMarker)}, promptPath ?? "no-prompt");
  setInterval(() => {}, 1000);
} else {
  const msg = {
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "hello from child" }],
      api: "openai-responses",
      provider: "google-ai-ultra",
      model: "gemini-4-hydrogen",
      usage: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0005 } },
      stopReason: "stop",
      timestamp: 1,
    },
  };
  process.stderr.write("minor warning\\n");
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
`,
		);

		const layer = SubagentProcess.layer({
			resolveInvocation: (args) => Effect.succeed({ command: process.execPath, args: [fakePi, ...args] }),
		});

		const updates: SingleResult[] = [];
		const result = await Effect.runPromise(
			Effect.flatMap(SubagentProcess.Service, (proc) =>
				proc.run({
					dispatchDefaults: {},
					resolvedAgent: {
						agent: {
							name: "explore",
							description: "Fast recon",
							tools: ["read", "grep"],
							model: "google-ai-ultra/gemini-4-hydrogen",
							systemPrompt: "Custom system prompt body",
							source: "user",
							filePath: join(fixture.userAgentsDir, "explore.md"),
						},
						available: [],
						cwd: fixture.projectDir,
					},
					agentName: "explore",
					task: "inspect repo",
					modelOverride: "openai-codex/gpt-6.2-sol:high",
					onUpdate: (snapshot) => Effect.sync(() => { updates.push(snapshot); }),
				}),
			).pipe(Effect.provide(layer)),
		);

		assert.equal(result.status, "completed");
		assert.equal(result.exitCode, 0);
		assert.equal(result.usage.turns, 1);
		assert.equal(result.stderr.trim(), "minor warning");
		assert.ok(updates.length >= 2);

		const logged = JSON.parse(await readFile(argsLog, "utf8")) as {
			args: string[];
			promptPath: string;
			promptText: string;
		};
		assert.ok(logged.args.includes("--model"));
		assert.ok(logged.args.includes("openai-codex/gpt-6.2-sol:high"));
		assert.equal(logged.promptText, "Custom system prompt body");
		await assert.rejects(() => access(logged.promptPath));

		// Now verify interruption cleans up the hanging child and its temp prompt file.
		const interruptProgram = Effect.gen(function* () {
			const proc = yield* SubagentProcess.Service;
			const fiber = yield* proc
				.run({
					dispatchDefaults: {},
					resolvedAgent: {
						agent: {
							name: "explore",
							description: "Fast recon",
							systemPrompt: "Will be interrupted",
							source: "user",
							filePath: join(fixture.userAgentsDir, "explore.md"),
						},
						available: [],
						cwd: fixture.projectDir,
					},
					agentName: "explore",
					task: "HANG forever",
				})
				.pipe(Effect.forkChild);

			let promptPath = "";
			const deadline = Date.now() + 5000;
			while (Date.now() < deadline) {
				const content = yield* Effect.tryPromise(() => readFile(startedMarker, "utf8")).pipe(
					Effect.catch(() => Effect.succeed("")),
				);
				if (content.length > 0) {
					promptPath = content;
					break;
				}
				yield* Effect.sleep("20 millis");
			}
			assert.ok(promptPath.length > 0, "fake-pi child did not start in time");
			yield* Fiber.interrupt(fiber);
			return promptPath;
		}).pipe(Effect.provide(layer));

		const interruptedPromptPath = await Effect.runPromise(interruptProgram);
		await assert.rejects(() => access(interruptedPromptPath));
	} finally {
		await fixture.cleanup();
	}
});

test("Pi discovers and loads the Effect subagent extension with Available subagents description", async () => {
	const extensionEntry = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.ts");
	const fixture = await setupAgentFixture();
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		const fakeAgentDir = join(fixture.root, "agent-home");
		await mkdir(join(fakeAgentDir, "agents"), { recursive: true });
		await writeFile(
			join(fakeAgentDir, "agents", "explore.md"),
			`---\nname: explore\ndescription: Fast codebase recon\n---\nExplore.`,
		);
		await writeFile(
			join(fakeAgentDir, "agents", "general.md"),
			`---\nname: general\ndescription: General worker\n---\nWork.`,
		);
		process.env.PI_CODING_AGENT_DIR = fakeAgentDir;

		const loaded = await discoverAndLoadExtensions([extensionEntry], fixture.projectDir, fakeAgentDir);
		assert.equal(loaded.errors.length, 0);
		const ext = loaded.extensions[0];
		assert.ok(ext);
		const tool = ext.tools.get("subagent");
		assert.ok(tool);
		assert.match(tool.definition.description, /Available subagents:\n- explore: Fast codebase recon\n- general: General worker$/);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		await fixture.cleanup();
	}
});
