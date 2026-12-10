import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Effect, Exit, Option } from "effect";
import {
	type AgentConfig,
	PER_TASK_OUTPUT_CAP,
	ProcessOutcome,
	applyMessageToResult,
	buildPiArgs,
	createPendingResult,
	emptyUsageStats,
	finalizeResult,
	formatSubagentDescription,
	markDetailsAborted,
	parseAgentDocument,
	parseExecutionPlan,
	parseJsonMessageLine,
	parseTerminationSignal,
	truncateParallelOutput,
} from "../src/domain.ts";

const makeAssistantMessage = (text: string, overrides?: Partial<AssistantMessage>): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-responses",
	provider: "google-ai-ultra",
	model: "gemini-4-neon",
	usage: {
		input: 100,
		output: 50,
		cacheRead: 20,
		cacheWrite: 10,
		totalTokens: 180,
		cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
	},
	stopReason: "stop",
	timestamp: 1,
	...overrides,
});

test("parseAgentDocument parses comma-separated and array tools and rejects missing required fields", () => {
	const commaDoc = `---
name: explore
description: Fast recon
tools: read, grep, find
model: google-ai-ultra/gemini-4-hydrogen
---
Investigate fast.`;

	const parsedComma = parseAgentDocument("/tmp/explore.md", "user", commaDoc);
	assert.ok(Option.isSome(parsedComma));
	assert.equal(parsedComma.value.name, "explore");
	assert.deepEqual(parsedComma.value.tools, ["read", "grep", "find"]);
	assert.equal(parsedComma.value.model, "google-ai-ultra/gemini-4-hydrogen");
	assert.equal(parsedComma.value.systemPrompt.trim(), "Investigate fast.");

	const arrayDoc = `---
name: general
description: General worker
tools:
  - read
  - edit
---
Work autonomously.`;
	const parsedArray = parseAgentDocument("/tmp/general.md", "project", arrayDoc);
	assert.ok(Option.isSome(parsedArray));
	assert.deepEqual(parsedArray.value.tools, ["read", "edit"]);
	assert.equal(parsedArray.value.model, undefined);

	const invalidDoc = `---
name: broken
---
Missing description.`;
	assert.ok(Option.isNone(parseAgentDocument("/tmp/broken.md", "user", invalidDoc)));
});

test("parseExecutionPlan enforces exactly one mode and parallel task limit", async () => {
	const single = await Effect.runPromise(
		parseExecutionPlan({ agent: "explore", task: "find files", model: "openai-codex/gpt-6.2-sol:high" }, "explore"),
	);
	assert.equal(single._tag, "Single");
	assert.equal(single.item.model, "openai-codex/gpt-6.2-sol:high");

	const bothModes = await Effect.runPromiseExit(
		parseExecutionPlan(
			{
				agent: "explore",
				task: "find files",
				tasks: [{ agent: "general", task: "edit" }],
			},
			"explore, general",
		),
	);
	assert.ok(Exit.isFailure(bothModes));

	const tooMany = await Effect.runPromiseExit(
		parseExecutionPlan(
			{
				tasks: Array.from({ length: 9 }, (_, i) => ({ agent: "explore", task: `task ${i}` })),
			},
			"explore",
		),
	);
	assert.ok(Exit.isFailure(tooMany));
});

test("buildPiArgs applies model precedence override > configuredModel > agent.model > dispatchDefaults.model", () => {
	const explore: AgentConfig = {
		name: "explore",
		description: "Fast recon",
		tools: ["read", "grep"],
		model: "frontmatter/model",
		systemPrompt: "Prompt",
		source: "user",
		filePath: "/agents/explore.md",
	};

	const withOverride = buildPiArgs({
		agent: explore,
		task: "scan",
		modelOverride: "pi-claude-cli/claude-opus-5-5:high",
		configuredModel: "google-ai-ultra/gemini-4-hydrogen",
		dispatchDefaults: { model: "google-ai-ultra/gemini-4-neon", thinkingLevel: "high" },
		systemPromptFile: "/tmp/p.md",
	});
	assert.equal(withOverride.model, "pi-claude-cli/claude-opus-5-5:high");
	assert.deepEqual(withOverride.args, [
		"--mode",
		"json",
		"-p",
		"--no-session",
		"--model",
		"pi-claude-cli/claude-opus-5-5:high",
		"--tools",
		"read,grep",
		"--append-system-prompt",
		"/tmp/p.md",
		"Task: scan",
	]);

	const withConfigured = buildPiArgs({
		agent: explore,
		task: "scan",
		modelOverride: "   ",
		configuredModel: "google-ai-ultra/gemini-4-hydrogen",
		dispatchDefaults: { model: "google-ai-ultra/gemini-4-neon", thinkingLevel: "high" },
	});
	assert.equal(withConfigured.model, "google-ai-ultra/gemini-4-hydrogen");
	assert.ok(!withConfigured.args.includes("--thinking"));

	const withFrontmatter = buildPiArgs({
		agent: explore,
		task: "scan",
		dispatchDefaults: { model: "google-ai-ultra/gemini-4-neon", thinkingLevel: "high" },
	});
	assert.equal(withFrontmatter.model, "frontmatter/model");
	assert.ok(!withFrontmatter.args.includes("--thinking"));

	const inherited: AgentConfig = {
		name: "inherit",
		description: "Inherits session model",
		systemPrompt: "",
		source: "user",
		filePath: "/agents/inherit.md",
	};
	const withInherited = buildPiArgs({
		agent: inherited,
		task: "do work",
		dispatchDefaults: { model: "google-ai-ultra/gemini-4-neon", thinkingLevel: "medium" },
	});
	assert.equal(withInherited.model, "google-ai-ultra/gemini-4-neon");
	assert.ok(withInherited.args.includes("--thinking"));
	assert.ok(withInherited.args.includes("medium"));
});

test("formatSubagentDescription sorts agents deterministically and omits block when empty", () => {
	const empty = formatSubagentDescription("/u/agents", ".pi", []);
	assert.ok(!empty.includes("Available subagents:"));

	const description = formatSubagentDescription("/u/agents", ".pi", [
		{
			name: "general",
			description: "General worker",
			systemPrompt: "",
			source: "user",
			filePath: "/u/agents/general.md",
		},
		{
			name: "explore",
			description: "Fast recon",
			systemPrompt: "",
			source: "user",
			filePath: "/u/agents/explore.md",
		},
	]);
	assert.match(description, /Available subagents:\n- explore: Fast recon\n- general: General worker$/);
});

test("message decoding, result finalization, abort marking, and parallel truncation work cleanly", () => {
	const msg = makeAssistantMessage("Found it");
	const line = JSON.stringify({ type: "message_end", message: msg });
	const parsed = parseJsonMessageLine(line);
	assert.ok(Option.isSome(parsed));
	assert.ok(Option.isNone(parseJsonMessageLine("{not json")));
	assert.ok(Option.isNone(parseJsonMessageLine(JSON.stringify({ type: "turn_start" }))));

	const initial = {
		...createPendingResult("explore", "search"),
		status: "running" as const,
		usage: emptyUsageStats(),
	};
	const updated = applyMessageToResult(initial, parsed.value);
	assert.equal(updated.usage.turns, 1);
	assert.equal(updated.usage.input, 100);
	assert.equal(updated.model, "gemini-4-neon");

	const completed = finalizeResult(updated, ProcessOutcome.Exited({ code: 0 }));
	assert.equal(completed.status, "completed");

	const signaled = finalizeResult(updated, ProcessOutcome.Signaled({ signal: "SIGTERM" }));
	assert.equal(signaled.status, "failed");
	assert.equal(signaled.terminationSignal, "SIGTERM");

	assert.equal(
		Option.getOrUndefined(parseTerminationSignal("Process interrupted due to receipt of signal: 'SIGKILL'")),
		"SIGKILL",
	);

	const abortedDetails = markDetailsAborted({
		mode: "parallel",
		results: [completed, { ...initial, status: "running" }],
		isError: false,
	});
	assert.equal(abortedDetails.isError, true);
	assert.equal(abortedDetails.results[0]?.status, "completed");
	assert.equal(abortedDetails.results[1]?.status, "aborted");

	const big = "x".repeat(PER_TASK_OUTPUT_CAP + 512);
	const truncated = truncateParallelOutput(big);
	assert.match(truncated, /Output truncated: 512 bytes omitted/);
});
