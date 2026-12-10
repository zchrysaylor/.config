import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Effect } from "effect";
import * as AgentCatalog from "../src/agent-catalog.ts";

test("AgentCatalog discovers user and nearest ancestor project agents and handles scope overrides", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-subagent-catalog-"));
	try {
		const userAgentsDir = join(root, "user-agents");
		const projectRoot = join(root, "repo");
		const projectAgentsDir = join(projectRoot, ".pi", "agents");
		const nestedCwd = join(projectRoot, "packages", "web");

		await mkdir(userAgentsDir, { recursive: true });
		await mkdir(projectAgentsDir, { recursive: true });
		await mkdir(nestedCwd, { recursive: true });

		await writeFile(
			join(userAgentsDir, "explore.md"),
			`---\nname: explore\ndescription: User explore\nmodel: google-ai-ultra/gemini-4-hydrogen\n---\nUser prompt`,
		);
		await writeFile(
			join(userAgentsDir, "general.md"),
			`---\nname: general\ndescription: User general\n---\nGeneral prompt`,
		);
		await writeFile(join(userAgentsDir, "broken.md"), `---\nname: missing-description\n---\nIgnored`);

		await writeFile(
			join(projectAgentsDir, "explore.md"),
			`---\nname: explore\ndescription: Project explore override\n---\nProject prompt`,
		);
		await writeFile(
			join(projectAgentsDir, "custom.md"),
			`---\nname: custom\ndescription: Repo custom agent\n---\nCustom prompt`,
		);

		const layer = AgentCatalog.layer({ userAgentsDir, configDirName: ".pi" });

		const userOnly = await Effect.runPromise(
			Effect.flatMap(AgentCatalog.Service, (catalog) => catalog.discover(nestedCwd, "user")).pipe(
				Effect.provide(layer),
			),
		);
		assert.deepEqual(
			userOnly.agents.map((a) => `${a.name}:${a.source}`).sort(),
			["explore:user", "general:user"],
		);
		assert.equal(userOnly.projectAgentsDir, projectAgentsDir);

		const both = await Effect.runPromise(
			Effect.flatMap(AgentCatalog.Service, (catalog) => catalog.discover(nestedCwd, "both")).pipe(
				Effect.provide(layer),
			),
		);
		const byName = new Map(both.agents.map((a) => [a.name, a]));
		assert.equal(byName.get("explore")?.source, "project");
		assert.equal(byName.get("explore")?.description, "Project explore override");
		assert.equal(byName.get("general")?.source, "user");
		assert.equal(byName.get("custom")?.source, "project");

		const projectOnly = await Effect.runPromise(
			Effect.flatMap(AgentCatalog.Service, (catalog) => catalog.resolve(nestedCwd, "project", "custom")).pipe(
				Effect.provide(layer),
			),
		);
		assert.equal(projectOnly.agent?.name, "custom");
		assert.equal(projectOnly.cwd, nestedCwd);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
