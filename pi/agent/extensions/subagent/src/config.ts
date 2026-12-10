import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Effect, FileSystem, Path, Schema } from "effect";

const NonBlankString = Schema.String.check(Schema.isPattern(/\S/));

/** Machine-local subagent model overrides loaded from `<agentDir>/subagent.json`. */
export const SubagentConfig = Schema.Struct({
	defaultModel: Schema.optionalKey(NonBlankString),
	models: Schema.optionalKey(Schema.Record(NonBlankString, NonBlankString)),
});

/** Machine-local subagent model overrides loaded from `<agentDir>/subagent.json`. */
export interface SubagentConfig extends Schema.Schema.Type<typeof SubagentConfig> {}

/** Typed error returned when `<agentDir>/subagent.json` cannot be read or fails schema validation. */
export class SubagentConfigError extends Schema.TaggedError<SubagentConfigError>()("Subagent.ConfigError", {
	source: Schema.String,
	message: Schema.String,
}) {}

const decodeConfigJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SubagentConfig));

/**
 * Resolve the default model path for a given agent name from {@link SubagentConfig}.
 *
 * Per-agent `models[agentName]` takes precedence over `defaultModel`.
 */
export function resolveConfiguredModel(config: SubagentConfig, agentName: string): string | undefined {
	const specific = config.models?.[agentName]?.trim();
	if (specific && specific.length > 0) return specific;
	const fallback = config.defaultModel?.trim();
	return fallback && fallback.length > 0 ? fallback : undefined;
}

/**
 * Load machine-local subagent configuration from `<getAgentDir()>/subagent.json` (or an explicit path).
 *
 * A missing file resolves to an empty config `{}` so machines without local overrides inherit the active session model.
 */
export const load = Effect.fn("SubagentConfig.load")(function* (configPath?: string) {
	const fsService = yield* FileSystem.FileSystem;
	const pathService = yield* Path.Path;
	const resolvedPath = configPath ?? pathService.join(getAgentDir(), "subagent.json");

	const content = yield* fsService.readFileString(resolvedPath).pipe(
		Effect.catchIf(
			(error) => error.reason._tag === "NotFound",
			() => Effect.succeed<string | undefined>(undefined),
		),
		Effect.mapError(
			() =>
				new SubagentConfigError({
					source: resolvedPath,
					message: `Cannot read subagent configuration: ${resolvedPath}`,
				}),
		),
	);

	if (content === undefined) return {} satisfies SubagentConfig;

	return yield* decodeConfigJson(content).pipe(
		Effect.mapError(
			(error) =>
				new SubagentConfigError({
					source: resolvedPath,
					message: `Invalid subagent configuration in ${resolvedPath}: ${error.message}`,
				}),
		),
	);
});
