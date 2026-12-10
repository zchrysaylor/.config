import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Cause, Effect, Exit } from "effect";
import * as SubagentConfig from "../src/config.ts";

test("SubagentConfig returns empty config when subagent.json is missing", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-subagent-config-"));
	try {
		const missing = join(root, "subagent.json");
		const config = await Effect.runPromise(SubagentConfig.load(missing).pipe(Effect.provide(NodeServices.layer)));
		assert.deepEqual(config, {});
		assert.equal(SubagentConfig.resolveConfiguredModel(config, "explore"), undefined);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("SubagentConfig loads per-agent models and defaultModel fallback", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-subagent-config-"));
	try {
		const configPath = join(root, "subagent.json");
		await writeFile(
			configPath,
			JSON.stringify({
				defaultModel: "openai-codex/gpt-6.2-sol",
				models: {
					explore: "google-ai-ultra/gemini-4-hydrogen",
					general: "google-ai-ultra/gemini-4-neon",
				},
			}),
		);

		const config = await Effect.runPromise(SubagentConfig.load(configPath).pipe(Effect.provide(NodeServices.layer)));
		assert.equal(SubagentConfig.resolveConfiguredModel(config, "explore"), "google-ai-ultra/gemini-4-hydrogen");
		assert.equal(SubagentConfig.resolveConfiguredModel(config, "general"), "google-ai-ultra/gemini-4-neon");
		assert.equal(SubagentConfig.resolveConfiguredModel(config, "custom"), "openai-codex/gpt-6.2-sol");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("SubagentConfig fails with Subagent.ConfigError on malformed JSON or invalid schema", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-subagent-config-"));
	try {
		const invalidJsonPath = join(root, "bad-json.json");
		await writeFile(invalidJsonPath, "{not-valid-json");

		const badJson = await Effect.runPromiseExit(
			SubagentConfig.load(invalidJsonPath).pipe(Effect.provide(NodeServices.layer)),
		);
		assert.ok(Exit.isFailure(badJson));
		assert.equal(badJson.cause.reasons.find(Cause.isFailReason)?.error._tag, "Subagent.ConfigError");

		const invalidSchemaPath = join(root, "bad-schema.json");
		await writeFile(invalidSchemaPath, JSON.stringify({ models: { explore: "   " } }));

		const badSchema = await Effect.runPromiseExit(
			SubagentConfig.load(invalidSchemaPath).pipe(Effect.provide(NodeServices.layer)),
		);
		assert.ok(Exit.isFailure(badSchema));
		assert.equal(badSchema.cause.reasons.find(Cause.isFailReason)?.error._tag, "Subagent.ConfigError");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
