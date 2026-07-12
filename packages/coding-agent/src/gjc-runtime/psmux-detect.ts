import * as fs from "node:fs";

/**
 * Windows psmux detection and tmux-provider resolution.
 *
 * psmux can report the generic `tmux 3.x` version banner and may be exposed
 * through a `tmux.exe` alias. A banner or basename alone is therefore not
 * sufficient evidence for a native tmux decision. This module resolves the
 * selected executable, compares it with both canonical psmux companions, and
 * returns an explicit psmux/native/ambiguous provider result.
 */

export const GJC_PSMUX_COMMAND_ENV = "GJC_PSMUX_COMMAND";
export const GJC_PSMUX_DETECTION_ENV = "GJC_PSMUX_DETECTION";
export const GJC_PSMUX_FORCE_DETECT_ENV = "GJC_PSMUX_FORCE_DETECT";

/** Names that psmux installs as the canonical executable / alias. */
export const PSMUX_BINARY_NAMES = ["psmux", "pmux", "tmux"] as const;

export type CanonicalPsmuxBinaryName = "psmux" | "pmux";
export type ProviderBanner = "unique-psmux-marker" | "generic" | "probe-error";

/** Substrings that uniquely identify psmux in version/help output. */
const PSMUX_VERSION_MARKERS = ["psmux", "pmux"] as const;

export type PsmuxSpawnRunner = (
	command: string,
	args: string[],
) => { exitCode: number | null; stdout?: string; stderr?: string };

/**
 * Resolves a tmux-class binary name to an executable path. A `null` result is
 * a clean not-found result; a thrown error is recorded as resolution failure.
 */
export type BinaryResolver = (candidate: string) => string | null;

/**
 * Returns a stable identity for a resolved executable, or null when identity
 * cannot be proven. The production implementation uses portable Node stat
 * metadata; tests inject deterministic identities rather than emulating
 * Windows filesystem APIs.
 */
export type ExecutableIdentityResolver = (resolvedPath: string) => string | null;

export type ExecutableResolution =
	| { state: "resolved"; path: string; identity: string | null }
	| { state: "not-found" }
	| { state: "error" };

export type ProviderDiagnosticCode =
	| "selected_command_unresolved"
	| "detection_disabled_conflict"
	| "psmux_override_unresolved"
	| "psmux_override_conflict"
	| "selected_identity_unresolved"
	| "companion_resolution_error"
	| "companion_identity_unresolved"
	| "companion_identity_conflict"
	| "arbitrary_wrapper";

export interface ProviderDiagnostic {
	code: ProviderDiagnosticCode;
	detail: string;
}

export interface ProviderEvidence {
	selectedCommand: string;
	selected: ExecutableResolution;
	banner: ProviderBanner;
	companions: Record<CanonicalPsmuxBinaryName, ExecutableResolution>;
	override?: { command: string; resolution: ExecutableResolution };
	detection: "enabled" | "disabled";
}

export interface ResolveGjcTmuxProviderOptions {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	runner?: PsmuxSpawnRunner;
	force?: boolean;
}
/** @deprecated Use ResolveGjcTmuxProviderOptions. */
export type ResolveGjcTmuxBinaryOptions = ResolveGjcTmuxProviderOptions;

/** A resolved provider only; `isPsmux` is intentionally absent from ambiguous results. */
export interface ResolvedTmuxBinary {
	kind: "psmux" | "native-tmux";
	command: string;
	resolvedPath: string;
	identity?: string;
	isPsmux: boolean;
	viaExplicitOverride: boolean;
	evidence: ProviderEvidence;
}

export type ProviderResolution =
	| ResolvedTmuxBinary
	| { kind: "ambiguous"; command?: string; diagnostic: ProviderDiagnostic };

interface VersionProbeResult {
	output: string;
	banner: ProviderBanner;
}

interface SelectedCommand {
	command: string;
	viaExplicitOverride: boolean;
	isPosixDefault: boolean;
}

const DEFAULT_BINARY_RESOLVER: BinaryResolver = candidate => {
	if (!candidate) return null;
	const stripped = candidate.trim().replace(/^["']|["']$/g, "");
	if (!stripped) return null;
	return Bun.which(stripped) ?? null;
};

const DEFAULT_EXECUTABLE_IDENTITY_RESOLVER: ExecutableIdentityResolver = resolvedPath => {
	try {
		const canonicalPath = fs.realpathSync.native(resolvedPath);
		const stat = fs.statSync(canonicalPath);
		// A non-zero device/inode pair is the portable proof that two resolved
		// paths refer to the same executable. Do not invent Windows-only APIs
		// when the runtime cannot provide that proof.
		if (!stat.isFile() || stat.dev === 0 || stat.ino === 0) return null;
		return `${stat.dev}:${stat.ino}`;
	} catch {
		return null;
	}
};

let activeBinaryResolver: BinaryResolver = DEFAULT_BINARY_RESOLVER;
let activeExecutableIdentityResolver: ExecutableIdentityResolver = DEFAULT_EXECUTABLE_IDENTITY_RESOLVER;

/** @internal Test-only seam; production code never calls this. */
export function __setBinaryResolverForTests(resolver: BinaryResolver | null): void {
	activeBinaryResolver = resolver ?? DEFAULT_BINARY_RESOLVER;
	clearPsmuxDetectionCache();
}

/** @internal Test-only seam for deterministic executable-identity evidence. */
export function __setExecutableIdentityResolverForTests(resolver: ExecutableIdentityResolver | null): void {
	activeExecutableIdentityResolver = resolver ?? DEFAULT_EXECUTABLE_IDENTITY_RESOLVER;
	clearPsmuxDetectionCache();
}

const providerCache = new Map<string, ProviderResolution>();
const versionProbeCache = new Map<string, VersionProbeResult>();

export function envDisabled(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no";
}

function envForcesProbe(value: string | undefined): boolean {
	if (value === undefined || envDisabled(value)) return false;
	return value.trim().length > 0;
}

function readSpawnRunner(): PsmuxSpawnRunner {
	return (command, args) => {
		try {
			const result = Bun.spawnSync([command, ...args], {
				stdout: "pipe",
				stderr: "pipe",
				env: process.env,
			});
			return {
				exitCode: result.exitCode,
				stdout: result.stdout.toString(),
				stderr: result.stderr.toString(),
			};
		} catch {
			return { exitCode: -1, stdout: "", stderr: "" };
		}
	};
}

function probeVersionOutput(command: string, runner: PsmuxSpawnRunner): VersionProbeResult {
	let successful = false;
	for (const flag of ["-V", "--version"]) {
		const result = runner(command, [flag]);
		if (result.exitCode !== 0) continue;
		successful = true;
		const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
		if (output.trim().length > 0) {
			return {
				output,
				banner: outputMentionsPsmux(output) ? "unique-psmux-marker" : "generic",
			};
		}
	}
	return { output: "", banner: successful ? "generic" : "probe-error" };
}

function probeResolvedVersion(command: string, runner: PsmuxSpawnRunner, force: boolean): VersionProbeResult {
	if (!force) {
		const cached = versionProbeCache.get(command);
		if (cached) return cached;
	}
	const result = probeVersionOutput(command, runner);
	if (!force) versionProbeCache.set(command, result);
	return result;
}

function outputMentionsPsmux(output: string): boolean {
	const normalized = output.toLowerCase();
	return PSMUX_VERSION_MARKERS.some(marker => normalized.includes(marker));
}

function normalizedCommandBaseName(command: string): string {
	const normalized = command
		.trim()
		.replace(/^["']|["']$/g, "")
		.replace(/\\/g, "/");
	const basename = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
	return basename.endsWith(".exe") ? basename.slice(0, -4) : basename;
}

function isNamedPsmuxCommand(command: string): boolean {
	const basename = normalizedCommandBaseName(command);
	return basename === "psmux" || basename === "pmux";
}

function isNamedTmuxCommand(command: string): boolean {
	return normalizedCommandBaseName(command) === "tmux";
}

function sameLexicalCommand(left: string, right: string): boolean {
	return (
		left
			.trim()
			.replace(/\\/g, "/")
			.replace(/\.exe$/i, "")
			.toLowerCase() ===
		right
			.trim()
			.replace(/\\/g, "/")
			.replace(/\.exe$/i, "")
			.toLowerCase()
	);
}

function resolveExecutable(candidate: string): ExecutableResolution {
	try {
		const path = activeBinaryResolver(candidate)?.trim();
		if (!path) return { state: "not-found" };
		try {
			const identity = activeExecutableIdentityResolver(path)?.trim() || null;
			return { state: "resolved", path, identity };
		} catch {
			return { state: "resolved", path, identity: null };
		}
	} catch {
		return { state: "error" };
	}
}

function canResolve(candidate: string): boolean {
	try {
		return Boolean(activeBinaryResolver(candidate)?.trim());
	} catch {
		return false;
	}
}

function selectCommand(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, detectionDisabled: boolean): SelectedCommand {
	const explicit = env.GJC_TMUX_COMMAND?.trim() || env.GJC_TEAM_TMUX_COMMAND?.trim();
	if (explicit) return { command: explicit, viaExplicitOverride: true, isPosixDefault: false };

	if (platform === "win32" && !detectionDisabled) {
		for (const candidate of PSMUX_BINARY_NAMES) {
			if (canResolve(candidate)) return { command: candidate, viaExplicitOverride: false, isPosixDefault: false };
		}
	}

	return { command: "tmux", viaExplicitOverride: false, isPosixDefault: platform !== "win32" };
}

function resolutionCacheToken(resolution: ExecutableResolution): string {
	if (resolution.state !== "resolved") return resolution.state;
	return `resolved:${resolution.path}:${resolution.identity ?? "<identity-unavailable>"}`;
}

function makeProviderCacheKey(
	platform: NodeJS.Platform,
	selected: SelectedCommand,
	evidence: ProviderEvidence,
	force: boolean,
): string {
	return [
		`platform=${platform}`,
		`selected-command=${selected.command}`,
		`selected-explicit=${selected.viaExplicitOverride}`,
		`selected-posix-default=${selected.isPosixDefault}`,
		`selected=${resolutionCacheToken(evidence.selected)}`,
		`banner=${evidence.banner}`,
		`psmux=${resolutionCacheToken(evidence.companions.psmux)}`,
		`pmux=${resolutionCacheToken(evidence.companions.pmux)}`,
		`override=${evidence.override ? `${evidence.override.command}:${resolutionCacheToken(evidence.override.resolution)}` : "none"}`,
		`detection=${evidence.detection}`,
		`force=${force}`,
	].join("\u0000");
}

function sanitizeDiagnosticDetail(value: string): string {
	return value
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 160);
}

function diagnostic(code: ProviderDiagnosticCode, detail: string): ProviderDiagnostic {
	return { code, detail: sanitizeDiagnosticDetail(detail) };
}

function ambiguous(command: string, code: ProviderDiagnosticCode, detail: string): ProviderResolution {
	return { kind: "ambiguous", command, diagnostic: diagnostic(code, detail) };
}

function resolvedProvider(
	kind: "psmux" | "native-tmux",
	selected: SelectedCommand,
	resolvedPath: string,
	identity: string | null,
	evidence: ProviderEvidence,
): ResolvedTmuxBinary {
	return {
		kind,
		command: selected.command,
		resolvedPath,
		identity: identity ?? undefined,
		isPsmux: kind === "psmux",
		viaExplicitOverride: selected.viaExplicitOverride,
		evidence,
	};
}

function isPosixLiteralTmuxFallback(
	platform: NodeJS.Platform,
	selected: SelectedCommand,
	selectedResolution: ExecutableResolution,
): boolean {
	return (
		platform !== "win32" &&
		selected.isPosixDefault &&
		selected.command === "tmux" &&
		selectedResolution.state === "not-found"
	);
}

function providerError(diagnostic: ProviderDiagnostic): Error {
	return new Error(`gjc_tmux_provider_ambiguous:${diagnostic.code}`);
}

/**
 * Resolve the selected tmux command through the provider lattice. A result is
 * psmux, native-tmux, or ambiguous; callers that mutate tmux state must branch
 * on `kind` and refuse the ambiguous variant.
 */
export function resolveGjcTmuxProvider(options: ResolveGjcTmuxProviderOptions = {}): ProviderResolution {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const runner = options.runner ?? readSpawnRunner();
	const detectionDisabled = envDisabled(env[GJC_PSMUX_DETECTION_ENV]);
	const force = options.force === true || envForcesProbe(env[GJC_PSMUX_FORCE_DETECT_ENV]);
	const selectedCommand = selectCommand(env, platform, detectionDisabled);
	const selected = resolveExecutable(selectedCommand.command);
	const selectedPath = selected.state === "resolved" ? selected.path : undefined;
	const version = selectedPath
		? probeResolvedVersion(selectedPath, runner, force)
		: { output: "", banner: "probe-error" as const };
	const overrideCommand = env[GJC_PSMUX_COMMAND_ENV]?.trim();
	const override = overrideCommand
		? { command: overrideCommand, resolution: resolveExecutable(overrideCommand) }
		: undefined;
	const companions: Record<CanonicalPsmuxBinaryName, ExecutableResolution> = detectionDisabled
		? { psmux: { state: "not-found" }, pmux: { state: "not-found" } }
		: { psmux: resolveExecutable("psmux"), pmux: resolveExecutable("pmux") };
	const evidence: ProviderEvidence = {
		selectedCommand: selectedCommand.command,
		selected,
		banner: version.banner,
		companions,
		override,
		detection: detectionDisabled ? "disabled" : "enabled",
	};
	const cacheKey = makeProviderCacheKey(platform, selectedCommand, evidence, force);
	if (!force) {
		const cached = providerCache.get(cacheKey);
		if (cached) return cached;
	}

	let result: ProviderResolution;
	if (selected.state !== "resolved") {
		if (isPosixLiteralTmuxFallback(platform, selectedCommand, selected)) {
			// Native POSIX historically invokes literal `tmux` and lets its normal
			// launch path report a missing executable. Retain that compatibility
			// exception without allowing an explicit unresolved command to pass.
			result = resolvedProvider("native-tmux", selectedCommand, "tmux", null, evidence);
		} else {
			result = ambiguous(
				selectedCommand.command,
				"selected_command_unresolved",
				`selected command could not be resolved: ${selectedCommand.command}`,
			);
		}
	} else if (detectionDisabled) {
		if (selectedCommand.viaExplicitOverride && isNamedPsmuxCommand(selected.path)) {
			result = ambiguous(
				selectedCommand.command,
				"detection_disabled_conflict",
				"psmux or pmux was selected while psmux detection is disabled",
			);
		} else if (version.banner === "unique-psmux-marker") {
			result = ambiguous(
				selectedCommand.command,
				"detection_disabled_conflict",
				"the selected command reported a unique psmux marker while detection is disabled",
			);
		} else if (override) {
			result = ambiguous(
				selectedCommand.command,
				"detection_disabled_conflict",
				"GJC_PSMUX_COMMAND conflicts with disabled psmux detection",
			);
		} else {
			result = resolvedProvider("native-tmux", selectedCommand, selected.path, selected.identity, evidence);
		}
	} else if (override) {
		if (override.resolution.state !== "resolved") {
			result = ambiguous(
				selectedCommand.command,
				"psmux_override_unresolved",
				`GJC_PSMUX_COMMAND could not be resolved: ${override.command}`,
			);
		} else if (sameLexicalCommand(selectedCommand.command, override.command)) {
			result = resolvedProvider("psmux", selectedCommand, selected.path, selected.identity, evidence);
		} else if (!selected.identity || !override.resolution.identity) {
			result = ambiguous(
				selectedCommand.command,
				"psmux_override_conflict",
				"GJC_PSMUX_COMMAND identity could not be established",
			);
		} else if (selected.identity === override.resolution.identity) {
			result = resolvedProvider("psmux", selectedCommand, selected.path, selected.identity, evidence);
		} else {
			result = ambiguous(
				selectedCommand.command,
				"psmux_override_conflict",
				"GJC_PSMUX_COMMAND resolves to a different executable",
			);
		}
	} else if (version.banner === "unique-psmux-marker") {
		result = resolvedProvider("psmux", selectedCommand, selected.path, selected.identity, evidence);
	} else if (isNamedPsmuxCommand(selected.path)) {
		result = resolvedProvider("psmux", selectedCommand, selected.path, selected.identity, evidence);
	} else if (!selected.identity) {
		result = ambiguous(
			selectedCommand.command,
			"selected_identity_unresolved",
			"the selected command executable identity could not be established",
		);
	} else {
		const companionValues = Object.values(companions);
		if (companionValues.some(companion => companion.state === "error")) {
			result = ambiguous(
				selectedCommand.command,
				"companion_resolution_error",
				"a canonical psmux companion could not be resolved reliably",
			);
		} else if (companionValues.some(companion => companion.state === "resolved" && !companion.identity)) {
			result = ambiguous(
				selectedCommand.command,
				"companion_identity_unresolved",
				"a canonical psmux companion executable identity could not be established",
			);
		} else {
			const resolvedCompanions = companionValues.filter(
				(companion): companion is Extract<ExecutableResolution, { state: "resolved" }> =>
					companion.state === "resolved",
			);
			const sameCount = resolvedCompanions.filter(companion => companion.identity === selected.identity).length;
			const differentCount = resolvedCompanions.length - sameCount;
			if (sameCount > 0 && differentCount === 0) {
				result = resolvedProvider("psmux", selectedCommand, selected.path, selected.identity, evidence);
			} else if (sameCount > 0 && differentCount > 0) {
				result = ambiguous(
					selectedCommand.command,
					"companion_identity_conflict",
					"canonical psmux companions resolve to conflicting executable identities",
				);
			} else if (!isNamedTmuxCommand(selected.path)) {
				result = ambiguous(
					selectedCommand.command,
					"arbitrary_wrapper",
					`the selected command is not a canonical tmux executable: ${selectedCommand.command}`,
				);
			} else {
				result = resolvedProvider("native-tmux", selectedCommand, selected.path, selected.identity, evidence);
			}
		}
	}

	if (!force) providerCache.set(cacheKey, result);
	return result;
}

/**
 * Compatibility resolver for callers that only support a resolved provider.
 * It throws rather than mapping ambiguous evidence to `isPsmux: false`.
 */
export function resolveGjcTmuxBinary(options: ResolveGjcTmuxProviderOptions = {}): ResolvedTmuxBinary {
	const provider = resolveGjcTmuxProvider(options);
	if (provider.kind === "ambiguous") throw providerError(provider.diagnostic);
	return provider;
}

/**
 * Compatibility boolean probe. Ambiguous evidence throws instead of being
 * reported as native/non-psmux.
 */
export function detectPsmux(
	command: string,
	options: { force?: boolean; env?: NodeJS.ProcessEnv; runner?: PsmuxSpawnRunner; platform?: NodeJS.Platform } = {},
): boolean {
	const env = { ...(options.env ?? process.env), GJC_TMUX_COMMAND: command };
	return resolveGjcTmuxBinary({ env, runner: options.runner, force: options.force, platform: options.platform })
		.isPsmux;
}

export interface PsmuxProbe {
	command: string;
	versionOutput: string;
	isPsmux: boolean;
}

/**
 * Probe a command after provider classification. Ambiguous evidence throws so
 * callers cannot use a false `isPsmux` result as a native authorization.
 */
export function probePsmux(
	command: string,
	options: { env?: NodeJS.ProcessEnv; runner?: PsmuxSpawnRunner; force?: boolean; platform?: NodeJS.Platform } = {},
): PsmuxProbe {
	const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), GJC_TMUX_COMMAND: command };
	const runner = options.runner ?? readSpawnRunner();
	const force = options.force === true || envForcesProbe(env[GJC_PSMUX_FORCE_DETECT_ENV]);
	const binary = resolveGjcTmuxBinary({ env, runner, force, platform: options.platform });
	const output = probeResolvedVersion(binary.resolvedPath, runner, force);
	return { command: binary.resolvedPath, versionOutput: output.output, isPsmux: binary.isPsmux };
}

/** Test-only helper: drop all in-process provider and version-probe caches. */
export function clearPsmuxDetectionCache(): void {
	providerCache.clear();
	versionProbeCache.clear();
}
