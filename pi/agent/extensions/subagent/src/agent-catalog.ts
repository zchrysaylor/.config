import * as fs from "node:fs";
import * as nodePath from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Context, Effect, FileSystem, Layer, Option, Path } from "effect";
import {
	type AgentConfig,
	type AgentDiscoveryResult,
	type AgentScope,
	type AgentSource,
	type ResolvedAgent,
	parseAgentDocument,
} from "./domain.ts";

/** Options configuring where {@link Service} discovers user and project agents. */
export interface AgentCatalogOptions {
	/** Directory containing user-level agent Markdown files. Defaults to `<getAgentDir()>/agents`. */
	readonly userAgentsDir?: string | undefined;
	/** Project configuration directory name searched upward from `cwd`. Defaults to `CONFIG_DIR_NAME`. */
	readonly configDirName?: string | undefined;
}

/** Contract for discovering and resolving subagent Markdown definitions. */
export interface Interface {
	/** Discover available agents for a working directory and scope. */
	readonly discover: (cwd: string, scope: AgentScope) => Effect.Effect<AgentDiscoveryResult>;
	/** Resolve a requested agent name and effective working directory. */
	readonly resolve: (
		defaultCwd: string,
		scope: AgentScope,
		name: string,
		cwd?: string,
	) => Effect.Effect<ResolvedAgent>;
}

/** Application service owning user and project subagent discovery. */
export class Service extends Context.Service<Service, Interface>()("pi-subagent/AgentCatalog") {}

/**
 * Synchronously read user-level agent definitions for Pi's synchronous tool registration hook.
 *
 * Uses the same {@link parseAgentDocument} domain parser as the async Effect service.
 */
export function loadUserAgentsSync(
	userAgentsDir = nodePath.join(getAgentDir(), "agents"),
): ReadonlyArray<AgentConfig> {
	if (!fs.existsSync(userAgentsDir)) return [];

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(userAgentsDir, { withFileTypes: true });
	} catch {
		return [];
	}

	const agents: AgentConfig[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = nodePath.join(userAgentsDir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf8");
		} catch {
			continue;
		}

		const parsed = parseAgentDocument(filePath, "user", content);
		if (Option.isSome(parsed)) agents.push(parsed.value);
	}

	return agents;
}

/** Build the {@link Service} implementation from Effect `FileSystem` and `Path`. */
export const make = (
	options?: AgentCatalogOptions,
): Effect.Effect<Interface, never, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fsService = yield* FileSystem.FileSystem;
		const pathService = yield* Path.Path;
		const userAgentsDir = options?.userAgentsDir ?? pathService.join(getAgentDir(), "agents");
		const configDirName = options?.configDirName ?? CONFIG_DIR_NAME;

		const isDirectory = (dirPath: string): Effect.Effect<boolean> =>
			fsService.stat(dirPath).pipe(
				Effect.map((info) => info.type === "Directory"),
				Effect.catch(() => Effect.succeed(false)),
			);

		const isReadableFile = (filePath: string): Effect.Effect<boolean> =>
			fsService.stat(filePath).pipe(
				Effect.map((info) => info.type === "File"),
				Effect.catch(() => Effect.succeed(false)),
			);

		const loadAgentsFromDir = Effect.fnUntraced(function* (
			dir: string,
			source: AgentSource,
		): Effect.fn.Return<ReadonlyArray<AgentConfig>> {
			const exists = yield* isDirectory(dir);
			if (!exists) return [];

			const entries = yield* fsService
				.readDirectory(dir)
				.pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([])));
			const markdownFiles = entries.filter((name) => name.endsWith(".md"));

			const loaded = yield* Effect.forEach(markdownFiles, (name) =>
				Effect.gen(function* () {
					const filePath = pathService.join(dir, name);
					if (!(yield* isReadableFile(filePath))) return Option.none<AgentConfig>();
					const content = yield* fsService
						.readFileString(filePath)
						.pipe(
							Effect.map(Option.some),
							Effect.catch(() => Effect.succeed(Option.none<string>())),
						);
					return Option.flatMap(content, (text) => parseAgentDocument(filePath, source, text));
				}),
			);

			const agents: AgentConfig[] = [];
			for (const entry of loaded) {
				if (Option.isSome(entry)) agents.push(entry.value);
			}
			return agents;
		});

		const findNearestProjectAgentsDir = Effect.fnUntraced(function* (
			cwd: string,
		): Effect.fn.Return<string | null> {
			let currentDir = pathService.resolve(cwd);
			while (true) {
				const candidate = pathService.join(currentDir, configDirName, "agents");
				if (yield* isDirectory(candidate)) return candidate;
				const parentDir = pathService.dirname(currentDir);
				if (parentDir === currentDir) return null;
				currentDir = parentDir;
			}
		});

		const discover = Effect.fn("AgentCatalog.discover")(function* (cwd: string, scope: AgentScope) {
			const projectAgentsDir = yield* findNearestProjectAgentsDir(cwd);
			const userAgents = scope === "project" ? [] : yield* loadAgentsFromDir(userAgentsDir, "user");
			const projectAgents =
				scope === "user" || projectAgentsDir === null
					? []
					: yield* loadAgentsFromDir(projectAgentsDir, "project");

			const agentMap = new Map<string, AgentConfig>();
			if (scope === "both") {
				for (const agent of userAgents) agentMap.set(agent.name, agent);
				for (const agent of projectAgents) agentMap.set(agent.name, agent);
			} else if (scope === "user") {
				for (const agent of userAgents) agentMap.set(agent.name, agent);
			} else {
				for (const agent of projectAgents) agentMap.set(agent.name, agent);
			}

			return { agents: Array.from(agentMap.values()), projectAgentsDir };
		});

		const resolve = Effect.fn("AgentCatalog.resolve")(function* (
			defaultCwd: string,
			scope: AgentScope,
			name: string,
			cwd?: string,
		) {
			const effectiveCwd = pathService.resolve(defaultCwd, cwd ?? ".");
			const discovery = yield* discover(effectiveCwd, scope);
			return {
				agent: discovery.agents.find((candidate) => candidate.name === name),
				available: discovery.agents,
				cwd: effectiveCwd,
			};
		});

		return Service.of({ discover, resolve });
	});

/** Dependency-preserving Layer for {@link Service}, requiring `FileSystem` and `Path`. */
export const layerWithoutDependencies = (options?: AgentCatalogOptions) => Layer.effect(Service, make(options));

/** Ready-to-use Node Layer for {@link Service}. */
export const layer = (options?: AgentCatalogOptions) =>
	layerWithoutDependencies(options).pipe(Layer.provide(NodeServices.layer));
