import { Buffer } from "node:buffer";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { VERSION } from "@gajae-code/utils/dirs";
import { safeStderrWrite } from "@gajae-code/utils/safe-stderr";
import type { Args } from "../cli/args";
import { resolveGjcTmuxProvider } from "./psmux-detect";
import { tmuxRuntimeSessionPath } from "./session-layout";
import {
	GJC_COORDINATOR_SESSION_ID_ENV,
	GJC_COORDINATOR_SESSION_STATE_FILE_ENV,
	GJC_TMUX_OWNER_GENERATION_ENV,
	GJC_TMUX_OWNER_SERVER_KEY_ENV,
	GJC_TMUX_OWNER_STATE_DIR_ENV,
} from "./session-state-sidecar";
import {
	buildGjcTmuxExactOptionTarget,
	buildGjcTmuxExactSessionTarget,
	buildGjcTmuxProfileCommands,
	buildGjcTmuxSessionName,
	buildGjcTmuxSessionSlug,
	GJC_DEFAULT_TMUX_SESSION,
	GJC_TMUX_ACTIVE_SESSION_ENV,
	GJC_TMUX_COMMAND_ENV,
	GJC_TMUX_MOUSE_ENV,
	GJC_TMUX_PROFILE_ENV,
	GJC_TMUX_SESSION_PREFIX,
	type GjcTmuxProfileCommand,
} from "./tmux-common";
import {
	captureOwnerGenerationBaselineSync,
	classifyCgroup,
	executeTmuxOwnerIsolationPlanSync,
	isOwnerGenerationBaselineCurrentSync,
	lifecyclePaths,
	type OwnerIsolationProbeSync,
	planTmuxOwnerIsolationSync,
	replaceOwnerGenerationSync,
	type TmuxServerProof,
} from "./tmux-owner-isolation";
import {
	findGjcTmuxSessionByName,
	findGjcTmuxSessionByScope,
	type GjcTmuxSessionStatus,
	type ProvenTmuxSessionIdentity,
	proveGjcTmuxSessionMutationTarget,
} from "./tmux-sessions";

export {
	buildGjcTmuxExactSessionTarget,
	buildGjcTmuxProfileCommands,
	GJC_DEFAULT_TMUX_SESSION,
	GJC_TMUX_COMMAND_ENV,
	GJC_TMUX_MOUSE_ENV,
	GJC_TMUX_PROFILE_ENV,
	GJC_TMUX_SESSION_PREFIX,
};

export const GJC_TMUX_LAUNCHED_ENV = "GJC_TMUX_LAUNCHED";
export const GJC_LAUNCH_POLICY_ENV = "GJC_LAUNCH_POLICY";
export const GJC_TMUX_WINDOW_LABEL_MAX_WIDTH = 48;

const TERMINAL_TITLE_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

type LaunchPolicy = "direct" | "tmux";

interface TtyState {
	stdin: boolean;
	stdout: boolean;
	columns?: number;
	rows?: number;
}

export interface TmuxLaunchContext {
	parsed: Args;
	rawArgs: string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	argv?: string[];
	execPath?: string;
	platform?: NodeJS.Platform;
	tty?: TtyState;
	spawnSync?: TmuxSpawnSync;
	tmuxAvailable?: boolean;
	tmuxStatusLines?: number;
	worktreeBranch?: string | null;
	currentBranch?: string | null;
	existingBranchSessionName?: string | null;
	project?: string | null;
	diagnosticWriter?: (message: string) => void;
	/**
	 * Synchronous owner-isolation proof boundary for managed tmux creation.
	 * Production uses Linux /proc probes; callers may inject deterministic proofs.
	 */
	ownerIsolationProbe?: OwnerIsolationProbeSync;
	/** Test seam for deterministic default-probe caller cgroup classification. */
	callerCgroupReader?: () => string | null;
}

export interface TmuxSpawnResult {
	exitCode: number | null;
	signalCode?: string | null;
	stderr?: string;
	stdout?: string;
}
export interface TmuxTerminalSize {
	columns: number;
	rows: number;
}

export type TmuxSpawnSync = (command: string, args: string[], options: TmuxSpawnOptions) => TmuxSpawnResult;

export interface TmuxSpawnOptions {
	cwd: string;
	env: NodeJS.ProcessEnv;
	stdin: "inherit" | "pipe";
	stdout: "inherit" | "pipe";
	stderr: "inherit" | "pipe";
	/**
	 * Captures control-plane stderr for sanitized, bounded diagnostics. PTY-bound
	 * commands retain inherited stderr for multiplexer compatibility.
	 */
	captureStderr?: boolean;
	/** Internal scoped-bootstrap input; never used for ordinary tmux commands. */
	stdinLine?: string;
}

export interface NativeManagedCreatePlan {
	kind: "native-managed-create";
	tmuxCommand: string;
	sessionName: string;
	cwd: string;
	innerCommand: string;
	newSessionArgs: string[];
	initialSize?: TmuxTerminalSize;
	branch?: string | null;
	attachSessionName?: string;
	project?: string | null;
	sessionId?: string | null;
	sessionStateFile?: string | null;
	/** Immutable Linux-managed owner provenance, assigned immediately before creation. */
	ownerGeneration?: string;
	/** Generation state captured before owner-isolation planning; required for publication CAS. */
	ownerGenerationBaseline?: import("./tmux-owner-isolation").OwnerGenerationBaseline;
	/** Native tmux session identity emitted atomically by `new-session -P -F`. */
	createdSessionId?: string;
	/** Safe server identity proven immediately after creation. */
	createdServerIdentity?: { pid: number; startTime: string };
	platform: NodeJS.Platform;
}
interface NonNativeLaunchPlanFields {
	/** Non-native variants intentionally expose no managed-creation capability. */
	sessionName?: never;
	innerCommand?: never;
	newSessionArgs?: never;
	initialSize?: never;
	branch?: never;
	project?: never;
	sessionId?: never;
	sessionStateFile?: never;
}

export interface PsmuxRefusedPlan extends NonNativeLaunchPlanFields {
	kind: "psmux-refused";
	tmuxCommand: string;
	cwd: string;
	platform: NodeJS.Platform;
}

export interface AmbiguousRefusedPlan extends NonNativeLaunchPlanFields {
	kind: "ambiguous-refused";
	cwd: string;
	platform: NodeJS.Platform;
	diagnostic: { code: string; detail: string };
}

export type TmuxLaunchPlan = NativeManagedCreatePlan | PsmuxRefusedPlan | AmbiguousRefusedPlan;

function explicitTmuxSessionName(env: NodeJS.ProcessEnv): string | undefined {
	return env.GJC_TMUX_SESSION?.trim() || undefined;
}
function hasCurrentGjcVersion(session: GjcTmuxSessionStatus | undefined): boolean {
	return session?.version === VERSION;
}

function allowsExistingTmuxAttach(parsed: Args, env: NodeJS.ProcessEnv): boolean {
	// `--resume` belongs to the inner GJC session resolver. Let it reach main.ts so
	// value-less resume can show the session picker and valued resume can honor the target.
	return Boolean(parsed.continue || explicitTmuxSessionName(env));
}

function findExistingSessionForLaunch(context: {
	env: NodeJS.ProcessEnv;
	project: string;
	branch?: string | null;
}): string | undefined {
	const explicit = explicitTmuxSessionName(context.env);
	if (explicit) return findGjcTmuxSessionByName(explicit, context.env)?.name;
	const scoped = findGjcTmuxSessionByScope(context.project, context.branch, context.env);
	return hasCurrentGjcVersion(scoped) ? scoped?.name : undefined;
}

export interface GjcTmuxProfileResult {
	skipped: boolean;
	commands: GjcTmuxProfileCommand[];
	failures: Array<{ command: GjcTmuxProfileCommand; stderr?: string }>;
}

export interface GjcTmuxProfileContext {
	tmuxCommand: string;
	target: string;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	spawnSync?: TmuxSpawnSync;
	branch?: string | null;
	branchSlug?: string | null;
	project?: string | null;
	sessionId?: string | null;
	sessionStateFile?: string | null;
	ownerGeneration?: string | null;
	ownerServerKey?: string | null;
	version?: string | null;
}

function tmuxExitMarkerPath(sessionStateFile: string): string {
	return path.join(path.dirname(sessionStateFile), "tmux-exit.json");
}

function buildPosixTmuxExitMarkerPrefix(markerPath: string): string {
	const markerDir = path.dirname(markerPath);
	return [
		`__gjc_tmux_exit_marker=${shellQuote(markerPath)}`,
		"__gjc_tmux_write_exit_marker() { __gjc_tmux_status=$?",
		"__gjc_tmux_ended_at=$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date)",
		`mkdir -p ${shellQuote(markerDir)} 2>/dev/null || true`,
		'printf \'{"schema_version":1,"source":"tmux_inner_shell","ended_at":"%s","exit_code":%s}\\n\' "$__gjc_tmux_ended_at" "$__gjc_tmux_status" > "$__gjc_tmux_exit_marker" 2>/dev/null || true',
		"}",
		"trap __gjc_tmux_write_exit_marker EXIT",
	].join("; ");
}

function buildPowerShellTmuxExitMarkerFinally(markerPath: string): string {
	const markerDir = path.win32.dirname(markerPath);
	return [
		"} finally {",
		"\ttry {",
		`\t\tNew-Item -ItemType Directory -Force -Path ${powershellQuote(markerDir)} -ErrorAction Stop | Out-Null`,
		"\t\t$__gjcTmuxExitMarker = @{ schema_version = 1; source = 'tmux_inner_shell'; ended_at = (Get-Date).ToUniversalTime().ToString('o'); exit_code = $__gjcTmuxExitCode } | ConvertTo-Json -Compress",
		`\t\tSet-Content -LiteralPath ${powershellQuote(markerPath)} -Value $__gjcTmuxExitMarker -Encoding UTF8 -ErrorAction Stop`,
		"\t} catch {",
		"\t}",
		"}",
	].join("\n");
}

interface CommandResolutionContext {
	cwd: string;
	argv: string[];
	execPath: string;
	extraEnv?: Record<string, string>;
	tmuxExitMarkerPath?: string;
	platform?: NodeJS.Platform;
}

function parseLaunchPolicy(env: NodeJS.ProcessEnv): LaunchPolicy {
	const raw = env[GJC_LAUNCH_POLICY_ENV]?.trim().toLowerCase();
	if (raw === "direct" || raw === "tmux") return raw;
	if (env.GJC_NO_TMUX === "1" || env.GJC_NO_TMUX === "true") return "direct";
	return "tmux";
}

function isInteractiveRootLaunch(parsed: Args, tty: TtyState): boolean {
	return (
		tty.stdin &&
		tty.stdout &&
		!parsed.help &&
		!parsed.version &&
		!parsed.print &&
		parsed.mode === undefined &&
		parsed.export === undefined &&
		parsed.listModels === undefined
	);
}

function isBunVirtualPath(value: string | undefined): boolean {
	return value?.startsWith("/$bunfs/") === true;
}

const MAX_TMUX_DIAGNOSTIC_DETAIL_CODE_POINTS = 240;
const TERMINAL_DIAGNOSTIC_CONTROLS =
	/(?:\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|.)?|\u009b[0-?]*[ -/]*[@-~]|\u009d[^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)?|[\u0000-\u001f\u007f-\u009f])/g;

function sanitizeTmuxDiagnostic(stderr: string | undefined): string {
	const detail = stderr?.replace(TERMINAL_DIAGNOSTIC_CONTROLS, "").trim() ?? "";
	return Array.from(detail).slice(0, MAX_TMUX_DIAGNOSTIC_DETAIL_CODE_POINTS).join("");
}

function formatTmuxLaunchDiagnostic(stage: string, stderr?: string): string {
	const detail = sanitizeTmuxDiagnostic(stderr);
	const suffix = detail ? ` ${detail}` : "";
	return `gjc --tmux failed after creating tmux session: ${stage}.${suffix}\n`;
}
function formatAmbiguousTmuxProviderDiagnostic(diagnostic: { code: string; detail: string }): string {
	const detail = sanitizeTmuxDiagnostic(diagnostic.detail);
	const suffix = detail ? ` ${detail}` : "";
	return (
		`gjc --tmux cannot safely select a tmux provider (${diagnostic.code}).${suffix} ` +
		"Set GJC_TMUX_COMMAND to a resolved native tmux executable or set GJC_PSMUX_COMMAND to the selected psmux executable.\n"
	);
}

function isExplicitTmuxRequest(context: TmuxLaunchContext): boolean {
	return context.parsed.tmux === true && context.rawArgs.includes("--tmux");
}

/**
 * Detect a corrupted gjc.cmd / gjc.bat wrapper at well-known PATH locations.
 * On Windows, `gjc.cmd` / `gjc.bat` files at the front of PATH that turn out
 * to be PE-binary garbage (e.g. a 194MB PE image written over the wrapper)
 * cause cmd.exe to hang silently when invoked from PowerShell — cmd reads
 * the binary as text and never returns, so the user sees the prompt return
 * with no output but no actual launch. This probe surfaces that failure mode
 * in the diagnostic so the user gets a clear "wrapper corrupted" hint instead
 * of a silent exit. Best-effort: returns null when the file is missing,
 * unreadable, or under 1KB (real CMD wrappers are 100-500 bytes; the original
 * 194MB PE-binary garbage was obviously out of band). Sync because the
 * call site (launchDefaultTmuxIfNeeded) is sync; uses statSync + 2-byte
 * read.
 */
function detectCorruptedGjcWrapper(): string | null {
	if (process.platform !== "win32") return null;
	const pathEnv = process.env.PATH ?? "";
	if (!pathEnv) return null;
	const seen = new Set<string>();
	for (const dir of pathEnv.split(path.delimiter)) {
		for (const name of ["gjc.cmd", "gjc.bat"]) {
			const full = path.join(dir, name);
			if (seen.has(full)) continue;
			seen.add(full);
			try {
				const stat = fs.statSync(full);
				if (!stat.isFile()) continue;
				if (stat.size < 1024) continue;
				if (stat.size > 64 * 1024) {
					return `Detected suspicious gjc wrapper at ${full}: ${stat.size} bytes (expected <1KB). The wrapper may be corrupted; cmd.exe will hang reading it as text. Recreate it from the gjc-tmux.cmd template.`;
				}
				const head = fs.readFileSync(full);
				if (head.byteLength < 2) continue;
				const view = new Uint8Array(head);
				if (view[0] === 0x4d && view[1] === 0x5a) {
					return `Detected PE-binary gjc wrapper at ${full} (MZ header, ${stat.size} bytes). cmd.exe will hang reading it as text. Recreate the wrapper from the gjc-tmux.cmd template.`;
				}
			} catch {}
		}
	}
	return null;
}
function formatTmuxUnavailableDiagnostic(platform: NodeJS.Platform): string {
	if (platform === "win32") {
		return (
			`gjc --tmux requested but no tmux executable was found; cannot continue without a tmux-backed session. ` +
			"GJC searched for psmux, pmux, and tmux on PATH. " +
			"Install psmux (https://github.com/psmux/psmux) for native Windows tmux support, or use WSL with real tmux. " +
			"You can also point GJC at a specific binary via GJC_TMUX_COMMAND.\n"
		);
	}
	return "gjc --tmux requested but no tmux executable was found; cannot continue without a tmux-backed session.\n";
}

function shellQuote(value: string): string {
	if (value.length === 0) return "''";
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildEnvAssignments(values: Record<string, string> | undefined): string {
	const entries = Object.entries(values ?? {});
	return entries.length === 0 ? "" : ` ${entries.map(([key, value]) => `${key}=${shellQuote(value)}`).join(" ")}`;
}
function powershellQuote(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}
function stripRootTmuxFlag(rawArgs: string[]): string[] {
	return rawArgs.filter(arg => arg !== "--tmux");
}

function buildWindowsPowerShellInnerCommand(context: CommandResolutionContext, rawArgs: string[]): string {
	const command = resolveCurrentGjcCommand(context);
	const envLines = Object.entries({ [GJC_TMUX_LAUNCHED_ENV]: "1", ...(context.extraEnv ?? {}) }).map(
		([key, value]) => `$env:${key} = ${powershellQuote(value)}`,
	);
	// Resolve the inner command and arguments. PowerShell's `&` call operator
	// accepts a single command followed by its arguments directly (no script
	// block needed). Wrapping the call in `& { ... }` would be invalid because
	// adjacent single-quoted tokens inside a script block body are a parser
	// error: `& { 'a' 'b' }` fails with "Unexpected token 'b'" because PowerShell
	// only concatenates adjacent *double-quoted* strings, and even then only in
	// expression position. Emitting the arguments as a comma-separated array
	// (`& 'cmd' @('a','b')`) is also rejected because arrays are not valid as
	// the second-and-later positional arguments to `&` in command position. The
	// correct form is `& 'cmd' 'arg1' 'arg2'` — exactly what the joined
	// resolvedCommand + innerArgs produces below.
	const resolvedCommand = command.map(powershellQuote).join(" ");
	const innerArgs = stripRootTmuxFlag(rawArgs).map(powershellQuote).join(" ");
	const invocation = `& ${resolvedCommand} ${innerArgs}`;
	const exitLine = "if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 }";
	const script = context.tmuxExitMarkerPath
		? [
				...envLines,
				"$__gjcTmuxExitCode = 1",
				"try {",
				`\t${invocation}`,
				"\tif ($null -ne $LASTEXITCODE) { $__gjcTmuxExitCode = $LASTEXITCODE } else { $__gjcTmuxExitCode = 1 }",
				buildPowerShellTmuxExitMarkerFinally(context.tmuxExitMarkerPath),
				"exit $__gjcTmuxExitCode",
			].join("\n")
		: [...envLines, invocation, exitLine].join("\n");
	// Encode the script as UTF-16LE base64 for pwsh -EncodedCommand. Do NOT
	// prepend a UTF-16LE BOM (0xFF 0xFE): the BOM survives the decode and is
	// inserted as a literal U+FEFF character in front of the first script
	// token, which pwsh then reports as a "term not recognized" parse error
	// (e.g. "﻿$env:GJC_TMUX_LAUNCHED"). pwsh expects the decoded buffer to
	// start with the first character of the script, not with a BOM.
	const body = Buffer.from(script, "utf16le");
	const encodedCommand = body.toString("base64");
	return `pwsh -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encodedCommand}`;
}

export function applyGjcTmuxProfile(context: GjcTmuxProfileContext): GjcTmuxProfileResult {
	const env = context.env ?? process.env;
	const branchSlug = context.branch ? buildGjcTmuxSessionSlug(context.branch) : (context.branchSlug ?? null);
	// The psmux UX filter (mouse / set-clipboard / mode-style /
	// set-window-option) now lives in buildGjcTmuxProfileCommands so every
	// caller — gjc --tmux planning, gjc session create, gjc team bootstrap —
	// applies the same drop set when the active multiplexer is psmux. We pass
	// the resolved tmuxCommand through the new opts seam so the filter
	// engages for this exact command, not whatever the resolver returns at
	// profile-build time.
	const commands = buildGjcTmuxProfileCommands(
		context.target,
		env,
		{
			branch: context.branch ?? null,
			branchSlug,
			project: context.project ?? null,
			sessionId: context.sessionId ?? env[GJC_COORDINATOR_SESSION_ID_ENV] ?? null,
			sessionStateFile: context.sessionStateFile ?? env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV] ?? null,
			ownerGeneration: context.ownerGeneration ?? null,
			ownerServerKey: context.ownerServerKey ?? null,
			version: context.version ?? null,
		},
		{ tmuxCommand: context.tmuxCommand },
	);
	if (commands.length === 0) return { skipped: true, commands: [], failures: [] };
	const spawnSync = context.spawnSync ?? defaultSpawnSync;
	const cwd = context.cwd ?? process.cwd();
	const options: TmuxSpawnOptions = {
		cwd,
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		captureStderr: true,
	};
	const failures: GjcTmuxProfileResult["failures"] = [];
	for (const command of commands) {
		const result = spawnSync(context.tmuxCommand, command.args, options);
		if (result.exitCode !== 0) failures.push({ command, stderr: result.stderr });
	}
	return { skipped: false, commands, failures };
}

function resolveCurrentGjcCommand(context: CommandResolutionContext): string[] {
	const entrypoint = context.argv[1];
	if (!entrypoint) return ["gjc"];
	if (isBunVirtualPath(entrypoint)) {
		return isBunVirtualPath(context.execPath) ? ["gjc"] : [context.execPath];
	}
	const pathModule = pathModuleForPlatform(context.platform);
	const resolvedEntrypoint = pathModule.isAbsolute(entrypoint)
		? entrypoint
		: pathModule.resolve(context.cwd, entrypoint);
	if (entrypoint.endsWith(".ts") || entrypoint.endsWith(".js") || entrypoint.endsWith(".mjs")) {
		return [context.execPath, resolvedEntrypoint];
	}
	return [resolvedEntrypoint];
}
function isWindowsPlatform(platform: NodeJS.Platform | undefined): boolean {
	return platform === "win32";
}
function pathModuleForPlatform(platform: NodeJS.Platform | undefined): typeof path.win32 | typeof path {
	return isWindowsPlatform(platform) ? path.win32 : path;
}

function buildInnerCommand(context: CommandResolutionContext, rawArgs: string[]): string {
	if (isWindowsPlatform(context.platform)) return buildWindowsPowerShellInnerCommand(context, rawArgs);
	const command = resolveCurrentGjcCommand(context);
	const quoted = [...command, ...stripRootTmuxFlag(rawArgs)].map(shellQuote).join(" ");
	const invocation = `env ${GJC_TMUX_LAUNCHED_ENV}=1${buildEnvAssignments(context.extraEnv)} ${quoted}`;
	if (!context.tmuxExitMarkerPath) return `exec ${invocation}`;
	return `${buildPosixTmuxExitMarkerPrefix(context.tmuxExitMarkerPath)}; ${invocation}; exit $?`;
}

function visibleWidth(value: string): number {
	return Bun.stringWidth(value);
}

function truncateVisible(value: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(value) <= maxWidth) return value;
	if (maxWidth === 1) return "…";

	let result = "";
	for (const char of value) {
		if (visibleWidth(`${result}${char}…`) > maxWidth) break;
		result += char;
	}

	return `${result}…`;
}

function truncateVisibleTail(value: string, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	if (visibleWidth(value) <= maxWidth) return value;
	if (maxWidth === 1) return "…";

	let result = "";
	for (const char of Array.from(value).reverse()) {
		if (visibleWidth(`…${char}${result}`) > maxWidth) break;
		result = `${char}${result}`;
	}

	return `…${result}`;
}

const GJC_TMUX_WINDOW_BRANCH_SEPARATOR = "-";
const GJC_TMUX_WINDOW_TITLE_PREFIX = "GJC-";
const GJC_TMUX_TERMINAL_TITLE_PREFIX = "GJC: ";
const GJC_TMUX_ROOT_TERMINAL_TITLE_OPTION = "@gjc-root-terminal-title";
const GJC_TMUX_ROOT_TERMINAL_TITLE_SESSION_OPTION = "@gjc-root-terminal-title-session";
const GJC_TMUX_DYNAMIC_SESSION_TITLE = "GJC: #{session_name}";

function sanitizeTmuxWindowTitleSegment(value: string): string {
	return value.replace(/:+/g, "-");
}

function sanitizeTmuxWindowProjectName(project: string): string {
	const trimmed = project.trim();
	if (!trimmed || /^\.+$/.test(trimmed)) return "gjc";
	if (trimmed.startsWith(".")) return sanitizeTmuxWindowTitleSegment(`dot-${trimmed.replace(/^\.+/, "")}`);
	return sanitizeTmuxWindowTitleSegment(trimmed);
}

function buildGjcTmuxPrefixedTitle(prefix: string, cwd: string, branch: string | null | undefined): string {
	const project = sanitizeTmuxWindowProjectName(path.basename(path.resolve(cwd)) || "gjc");
	const projectTitle = `${prefix}${project}`;
	const trimmedBranch = sanitizeTmuxWindowTitleSegment(branch?.trim() ?? "");
	if (!trimmedBranch) return truncateVisible(projectTitle, GJC_TMUX_WINDOW_LABEL_MAX_WIDTH);

	const separatorWidth = visibleWidth(GJC_TMUX_WINDOW_BRANCH_SEPARATOR);
	const projectWidth = visibleWidth(projectTitle);
	const fullTitle = `${projectTitle}${GJC_TMUX_WINDOW_BRANCH_SEPARATOR}${trimmedBranch}`;
	if (visibleWidth(fullTitle) <= GJC_TMUX_WINDOW_LABEL_MAX_WIDTH) return fullTitle;

	const remainingBranchWidth = GJC_TMUX_WINDOW_LABEL_MAX_WIDTH - projectWidth - separatorWidth;
	if (remainingBranchWidth <= 0) return truncateVisible(projectTitle, GJC_TMUX_WINDOW_LABEL_MAX_WIDTH);

	return `${projectTitle}${GJC_TMUX_WINDOW_BRANCH_SEPARATOR}${truncateVisibleTail(trimmedBranch, remainingBranchWidth)}`;
}

export function buildGjcTmuxWindowTitle(cwd: string, branch: string | null | undefined): string {
	return buildGjcTmuxPrefixedTitle(GJC_TMUX_WINDOW_TITLE_PREFIX, cwd, branch);
}

function buildGjcTmuxRootTerminalTitle(cwd: string, branch: string | null | undefined): string {
	return buildGjcTmuxPrefixedTitle(GJC_TMUX_TERMINAL_TITLE_PREFIX, cwd, branch);
}

function sanitizeGjcTmuxRootTerminalTitle(title: string): string {
	return title.replace(TERMINAL_TITLE_CONTROL_CHARS, "").trim() || "GJC";
}

function buildGjcTmuxRootTerminalTitleFormat(sessionName: string): string {
	if (!sessionName.startsWith(GJC_TMUX_SESSION_PREFIX)) return GJC_TMUX_DYNAMIC_SESSION_TITLE;
	return `#{?#{==:#{${GJC_TMUX_ROOT_TERMINAL_TITLE_SESSION_OPTION}},#{session_name}},#{${GJC_TMUX_ROOT_TERMINAL_TITLE_OPTION}},${GJC_TMUX_DYNAMIC_SESSION_TITLE}}`;
}

function buildGjcTmuxRootTerminalTitleCommands(
	target: string,
	sessionName: string,
	title: string,
): GjcTmuxProfileCommand[] {
	const sanitized = sanitizeGjcTmuxRootTerminalTitle(title);
	const format = buildGjcTmuxRootTerminalTitleFormat(sessionName);
	return [
		{
			description: "remember tmux client terminal title fallback",
			args: ["set-option", "-t", target, GJC_TMUX_ROOT_TERMINAL_TITLE_OPTION, sanitized],
		},
		{
			description: "remember tmux client terminal title session",
			args: ["set-option", "-t", target, GJC_TMUX_ROOT_TERMINAL_TITLE_SESSION_OPTION, sessionName],
		},
		{ description: "enable tmux client terminal title", args: ["set-option", "-t", target, "set-titles", "on"] },
		{
			description: "set dynamic tmux client terminal title",
			args: ["set-option", "-t", target, "set-titles-string", format],
		},
	];
}

function applyGjcTmuxRootTerminalTitleProfile(context: {
	tmuxCommand: string;
	target: string;
	sessionName: string;
	title: string | undefined;
	spawnSync: TmuxSpawnSync;
	options: TmuxSpawnOptions;
}): void {
	if (!context.title) return;
	for (const command of buildGjcTmuxRootTerminalTitleCommands(context.target, context.sessionName, context.title)) {
		context.spawnSync(context.tmuxCommand, command.args, context.options);
	}
}

function shouldSetGjcTmuxRootTerminalTitle(parsed: Args, env: NodeJS.ProcessEnv): boolean {
	return !parsed.noTitle && !env.PI_NO_TITLE;
}

function buildTmuxRenameWindowArgs(title: string, target?: string): string[] {
	return target ? ["rename-window", "-t", target, "--", title] : ["rename-window", "--", title];
}

function renameTmuxWindow(
	tmuxCommand: string,
	title: string,
	spawnSync: TmuxSpawnSync,
	options: TmuxSpawnOptions,
	target?: string,
): void {
	spawnSync(tmuxCommand, buildTmuxRenameWindowArgs(title, target), options);
}

function renameExistingTmuxWindowIfNeeded(context: TmuxLaunchContext): void {
	const env = context.env ?? process.env;
	if (!env.TMUX || env[GJC_TMUX_LAUNCHED_ENV] === "1") return;
	if (parseLaunchPolicy(env) === "direct") return;

	const tty = context.tty ?? { stdin: Boolean(process.stdin.isTTY), stdout: Boolean(process.stdout.isTTY) };
	if (!isInteractiveRootLaunch(context.parsed, tty)) return;

	const provider = resolveGjcTmuxProvider({ platform: context.platform, env });
	if (provider.kind === "ambiguous") {
		(context.diagnosticWriter ?? safeStderrWrite)(formatAmbiguousTmuxProviderDiagnostic(provider.diagnostic));
		return;
	}
	// Psmux does not have a managed-owner identity. Preserve an ambient psmux
	// session rather than renaming it through a launch path that cannot prove
	// ownership.
	if (provider.kind === "psmux") return;
	const tmuxCommand = provider.command;
	const tmuxAvailable = context.tmuxAvailable ?? Bun.which(tmuxCommand) !== null;
	if (!tmuxAvailable) return;

	const cwd = context.cwd ?? process.cwd();
	const branch = context.worktreeBranch ?? context.currentBranch ?? readCurrentBranch(cwd);
	const title = buildGjcTmuxWindowTitle(context.project ?? cwd, branch);
	const spawnSync = context.spawnSync ?? defaultSpawnSync;
	renameTmuxWindow(tmuxCommand, title, spawnSync, {
		cwd,
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		captureStderr: true,
	});
}

function readCurrentBranch(cwd: string): string | null {
	try {
		const result = Bun.spawnSync(["git", "symbolic-ref", "--quiet", "--short", "HEAD"], {
			cwd,
			stdout: "pipe",
			stderr: "ignore",
		});
		if (result.exitCode !== 0) return null;
		const branch = result.stdout.toString().trim();
		return branch || null;
	} catch {
		return null;
	}
}

function createdSessionTarget(plan: NativeManagedCreatePlan): string {
	return plan.createdSessionId ?? plan.sessionName;
}

function createdSessionExactTarget(plan: NativeManagedCreatePlan, env: NodeJS.ProcessEnv): string {
	return plan.createdSessionId ?? buildGjcTmuxExactSessionTarget(plan.sessionName, { env });
}

function createdSessionOptionTarget(plan: NativeManagedCreatePlan, env: NodeJS.ProcessEnv): string {
	// Native tmux assigns `$N` atomically during creation. Keep that immutable
	// identity (with its required empty-window suffix) for every later option
	// mutation; a reusable session name could resolve to a different session.
	if (plan.createdSessionId) return `${plan.createdSessionId}:`;
	return buildGjcTmuxExactOptionTarget(plan.sessionName, { env });
}

function cleanupCreatedTmuxSession(
	plan: NativeManagedCreatePlan,
	spawnSync: TmuxSpawnSync,
	options: TmuxSpawnOptions,
	probe: OwnerIsolationProbeSync,
): void {
	if (!isCreatedTmuxSessionIdentityStable(plan, spawnSync, options, probe))
		throw new Error("gjc_tmux_exact_cleanup_uncertain");
	const nativeSessionId = plan.createdSessionId!;
	const expectedPid = plan.createdServerIdentity!.pid;
	const guarded = spawnSync(
		plan.tmuxCommand,
		[
			"if-shell",
			"-t",
			nativeSessionId,
			"-F",
			`#{&&:#{==:#{pid},${expectedPid}},#{&&:#{==:#{session_id},${nativeSessionId}},#{==:#{session_name},${plan.sessionName}}}}`,
			`kill-session -t ${nativeSessionId} \\; display-message -p __gjc_tmux_guarded_cleanup_ok__`,
			"display-message -p __gjc_tmux_guarded_cleanup_refused__",
		],
		options,
	);
	if (guarded.exitCode !== 0 || guarded.stdout?.trim() !== "__gjc_tmux_guarded_cleanup_ok__")
		throw new Error("gjc_tmux_exact_cleanup_uncertain");
}

function cleanupCreatedTmuxSessionAfterFailure(
	plan: NativeManagedCreatePlan,
	spawnSync: TmuxSpawnSync,
	options: TmuxSpawnOptions,
	probe: OwnerIsolationProbeSync,
	primary: Error,
): void {
	try {
		cleanupCreatedTmuxSession(plan, spawnSync, options, probe);
	} catch (cleanupError) {
		throw new AggregateError([primary, cleanupError], "gjc_tmux_exact_cleanup_uncertain");
	}
}

function isCreatedTmuxSessionIdentityStable(
	plan: NativeManagedCreatePlan,
	spawnSync: TmuxSpawnSync,
	options: TmuxSpawnOptions,
	probe: OwnerIsolationProbeSync,
): boolean {
	if (!plan.createdSessionId || !plan.createdServerIdentity) return false;
	try {
		const before = probe.probeServer(plan.tmuxCommand);
		if (
			before.state !== "safe" ||
			before.pid !== plan.createdServerIdentity.pid ||
			before.startTime !== plan.createdServerIdentity.startTime
		)
			return false;
		const binding = spawnSync(
			plan.tmuxCommand,
			["display-message", "-p", "-t", plan.createdSessionId, "#{session_id}\t#{session_name}"],
			options,
		);
		const after = probe.probeServer(plan.tmuxCommand);
		return (
			binding.exitCode === 0 &&
			binding.stdout?.trim() === `${plan.createdSessionId}\t${plan.sessionName}` &&
			after.state === "safe" &&
			after.pid === before.pid &&
			after.startTime === before.startTime
		);
	} catch {
		return false;
	}
}
function isTmuxAttachDisconnectError(result: TmuxSpawnResult): boolean {
	if (result.signalCode === "SIGHUP") return true;
	return /\b(?:EIO|input\/output error)\b/i.test(result.stderr ?? "");
}
function normalizeTmuxTerminalDimension(value: number | undefined): number | undefined {
	if (value === undefined || !Number.isSafeInteger(value) || value <= 0) return undefined;
	return value;
}

function normalizeTmuxStatusLineCount(value: number | undefined): number {
	if (value === undefined || !Number.isSafeInteger(value) || value <= 0) return 0;
	return value;
}

function parseTmuxStatusLineCount(value: string): number {
	const normalized = value.trim().toLowerCase();
	if (normalized.length === 0 || normalized === "off" || normalized === "0") return 0;
	if (normalized === "on") return 1;
	const parsed = Number.parseInt(normalized, 10);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1;
}

function readTmuxStatusLineCount(tmuxCommand: string, cwd: string, env: NodeJS.ProcessEnv): number {
	const result = Bun.spawnSync([tmuxCommand, "show-options", "-gqv", "status"], {
		cwd,
		env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) return 0;
	return parseTmuxStatusLineCount(new TextDecoder().decode(result.stdout));
}

function resolveCallerTmuxTerminalSize(tty: TtyState, tmuxStatusLines = 0): TmuxTerminalSize | undefined {
	if (!tty.stdout) return undefined;
	const columns = normalizeTmuxTerminalDimension(tty.columns);
	const rows = normalizeTmuxTerminalDimension(tty.rows);
	if (columns === undefined || rows === undefined) return undefined;
	const adjustedRows = Math.max(1, rows - normalizeTmuxStatusLineCount(tmuxStatusLines));
	return { columns, rows: adjustedRows };
}

function buildTmuxNewSessionSizeArgs(size: TmuxTerminalSize | undefined): string[] {
	return size ? ["-x", String(size.columns), "-y", String(size.rows)] : [];
}

// Keep the freshly created native tmux window in automatic sizing mode so
// attach-session fits it to the actual client rather than pinning the initial
// detached dimensions.
function ensureCreatedTmuxWindowTracksCallerTerminal(
	plan: NativeManagedCreatePlan,
	spawnSync: TmuxSpawnSync,
	options: TmuxSpawnOptions,
): void {
	if (!plan.initialSize) return;
	spawnSync(
		plan.tmuxCommand,
		["set-window-option", "-t", createdSessionOptionTarget(plan, options.env), "window-size", "latest"],
		options,
	);
}

export function buildDefaultTmuxLaunchPlan(context: TmuxLaunchContext): TmuxLaunchPlan | undefined {
	const env = context.env ?? process.env;
	const policy = parseLaunchPolicy(env);
	if (!context.parsed.tmux || policy === "direct") return undefined;
	if (env.TMUX || env[GJC_TMUX_LAUNCHED_ENV] === "1") return undefined;
	const platform = context.platform ?? process.platform;
	const tty = context.tty ?? {
		stdin: Boolean(process.stdin.isTTY),
		stdout: Boolean(process.stdout.isTTY),
		columns: process.stdout.columns,
		rows: process.stdout.rows,
	};
	if (policy === "tmux" && !isInteractiveRootLaunch(context.parsed, tty)) return undefined;

	const cwd = context.cwd ?? process.cwd();
	const branch = context.worktreeBranch ?? context.currentBranch ?? readCurrentBranch(cwd);
	const project = context.project ?? cwd;
	const provider = resolveGjcTmuxProvider({ platform, env });
	if (provider.kind === "ambiguous") {
		return { kind: "ambiguous-refused", cwd, platform, diagnostic: provider.diagnostic };
	}
	const tmuxCommand = provider.command;
	const tmuxAvailable = context.tmuxAvailable ?? Bun.which(tmuxCommand) !== null;
	if (!tmuxAvailable) {
		(context.diagnosticWriter ?? safeStderrWrite)(formatTmuxUnavailableDiagnostic(platform));
		return undefined;
	}
	if (provider.kind === "psmux") return { kind: "psmux-refused", tmuxCommand, cwd, platform };
	const existingSessionName = allowsExistingTmuxAttach(context.parsed, env)
		? "existingBranchSessionName" in context
			? (context.existingBranchSessionName ?? undefined)
			: findExistingSessionForLaunch({
					env,
					project,
					branch,
				})
		: undefined;

	const sessionName = buildGjcTmuxSessionName(env, { branch });
	const sessionId = env[GJC_COORDINATOR_SESSION_ID_ENV]?.trim() || sessionName;
	// The session ROOT is keyed by the active GJC session (GJC_SESSION_ID), NOT the
	// coordinator/tmux identity. Fall back to the coordinator id only for standalone
	// tmux launches with no GJC session context.
	const gjcSessionId = env.GJC_SESSION_ID?.trim() || sessionId;
	const sessionStateFile =
		env[GJC_COORDINATOR_SESSION_STATE_FILE_ENV]?.trim() ||
		tmuxRuntimeSessionPath(cwd, gjcSessionId, buildGjcTmuxSessionSlug(sessionName));
	const innerCommand = buildInnerCommand(
		{
			cwd,
			argv: context.argv ?? process.argv,
			execPath: context.execPath ?? process.execPath,
			extraEnv: {
				[GJC_COORDINATOR_SESSION_ID_ENV]: sessionId,
				[GJC_COORDINATOR_SESSION_STATE_FILE_ENV]: sessionStateFile,
				[GJC_TMUX_ACTIVE_SESSION_ENV]: sessionName,
			},
			tmuxExitMarkerPath: tmuxExitMarkerPath(sessionStateFile),
			platform,
		},
		context.rawArgs,
	);
	const tmuxStatusLines =
		context.tmuxStatusLines ??
		(context.tmuxAvailable === undefined ? readTmuxStatusLineCount(tmuxCommand, cwd, env) : 0);
	const initialSize = resolveCallerTmuxTerminalSize(tty, tmuxStatusLines);
	return {
		kind: "native-managed-create",
		tmuxCommand,
		platform,
		sessionName,
		cwd,
		innerCommand,
		newSessionArgs: [
			"new-session",
			"-d",
			...buildTmuxNewSessionSizeArgs(initialSize),
			"-s",
			sessionName,
			"-c",
			cwd,
			"-P",
			"-F",
			"#{session_id}",
			innerCommand,
		],
		initialSize,
		branch,
		project,
		sessionId,
		sessionStateFile,
		attachSessionName: existingSessionName,
	};
}

function prepareManagedOwnerLifecycle(plan: NativeManagedCreatePlan, context: TmuxLaunchContext): void {
	if (plan.ownerGeneration) return;
	const sessionId = plan.sessionId ?? plan.sessionName;
	const stateDir = path.dirname(plan.sessionStateFile ?? path.join(plan.cwd, ".gjc", "runtime"));
	const generation = crypto.randomUUID();
	// Stage the generation in the child command. It becomes current only after
	// immutable creation proof and ownership tagging complete.
	plan.ownerGeneration = generation;
	const innerCommand = buildInnerCommand(
		{
			cwd: plan.cwd,
			argv: context.argv ?? process.argv,
			execPath: context.execPath ?? process.execPath,
			extraEnv: {
				[GJC_COORDINATOR_SESSION_ID_ENV]: sessionId,
				[GJC_COORDINATOR_SESSION_STATE_FILE_ENV]: plan.sessionStateFile ?? "",
				[GJC_TMUX_ACTIVE_SESSION_ENV]: plan.sessionName,
				[GJC_TMUX_OWNER_GENERATION_ENV]: generation,
				[GJC_TMUX_OWNER_STATE_DIR_ENV]: stateDir,
				[GJC_TMUX_OWNER_SERVER_KEY_ENV]: plan.tmuxCommand,
			},
			// Linux managed owner close signals the pane PID. Do not place the exit-marker shell
			// in front of it; `buildInnerCommand` therefore execs the GJC owner directly.
			tmuxExitMarkerPath: plan.platform === "linux" ? undefined : tmuxExitMarkerPath(plan.sessionStateFile ?? ""),
			platform: plan.platform,
		},
		context.rawArgs,
	);
	plan.innerCommand = innerCommand;
	plan.newSessionArgs = [...plan.newSessionArgs.slice(0, -1), innerCommand];
}

function defaultSpawnSync(command: string, args: string[], options: TmuxSpawnOptions): TmuxSpawnResult {
	// Only attach-session is interactive. Every other command is control-plane
	// traffic and must not write unbounded, untrusted terminal bytes directly.
	const interactiveAttach = args[0] === "attach-session";
	const stdin = options.stdinLine === undefined ? options.stdin : Buffer.from(`${options.stdinLine}\n`);
	const stdio = interactiveAttach
		? { stdin, stdout: options.stdout, stderr: options.stderr }
		: { stdin, stdout: options.stdout, stderr: "pipe" as const };
	const result = Bun.spawnSync({
		cmd: [command, ...args],
		cwd: options.cwd,
		env: options.env,
		...stdio,
	});
	const stderrText = stdio.stderr === "pipe" ? new TextDecoder().decode(result.stderr) : undefined;
	return {
		exitCode: result.exitCode,
		signalCode: result.signalCode,
		stderr: stderrText,
		stdout: result.stdout ? new TextDecoder().decode(result.stdout) : "",
	};
}

function defaultOwnerIsolationProbe(
	plan: NativeManagedCreatePlan,
	env: NodeJS.ProcessEnv,
	spawn: TmuxSpawnSync,
	callerCgroupReader?: () => string | null,
): OwnerIsolationProbeSync {
	const stateDir = path.dirname(plan.sessionStateFile ?? path.join(plan.cwd, ".gjc", "runtime"));
	const probeServer = (): TmuxServerProof => {
		if (plan.platform !== "linux") {
			return { state: "safe", pid: 1, startTime: "not-applicable", cgroup: { classification: "not_applicable" } };
		}
		const probe = spawn(plan.tmuxCommand, ["display-message", "-p", "#{pid}"], {
			cwd: plan.cwd,
			env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		if (probe.exitCode !== 0) {
			return /no server running|failed to connect|error connecting/.test(probe.stderr ?? "")
				? { state: "absent" }
				: { state: "unverifiable" };
		}
		const pid = Number(probe.stdout?.trim());
		let startTime: string | undefined;
		let cgroupText: string | null = null;
		try {
			const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			startTime = stat
				.slice(stat.lastIndexOf(")") + 2)
				.trim()
				.split(/\s+/)[19];
			cgroupText = fs.readFileSync(`/proc/${pid}/cgroup`, "utf8");
		} catch {}
		if (!startTime) return { state: "unverifiable" };
		const cgroup = classifyCgroup({ platform: plan.platform, cgroupText });
		return {
			state:
				cgroup.classification === "safe"
					? "safe"
					: cgroup.classification === "unsafe_service"
						? "unsafe"
						: "unverifiable",
			pid,
			startTime,
			cgroup,
		};
	};
	return {
		readCallerCgroup:
			plan.platform !== "linux"
				? () => null
				: (callerCgroupReader ??
					(() => {
						try {
							return fs.readFileSync("/proc/self/cgroup", "utf8");
						} catch {
							return null;
						}
					})),
		probeServer,
		recordAttempt: ({ attempt }) => {
			const generation = plan.ownerGeneration ?? plan.sessionName;
			const root = lifecyclePaths(stateDir, plan.sessionId ?? plan.sessionName, generation).root;
			fs.mkdirSync(root, { recursive: true, mode: 0o700 });
			const file = path.join(root, `attempt-${attempt.token}.json`);
			let descriptor: number | undefined;
			try {
				descriptor = fs.openSync(file, "wx", 0o600);
				fs.writeFileSync(
					descriptor,
					`${JSON.stringify({
						schema_version: 1,
						generation,
						session_id: plan.sessionId ?? plan.sessionName,
						...attempt,
						created_at: new Date().toISOString(),
					})}\n`,
				);
				fs.fsyncSync(descriptor);
				fs.closeSync(descriptor);
				descriptor = undefined;
				const directory = fs.openSync(root, "r");
				try {
					fs.fsyncSync(directory);
				} finally {
					fs.closeSync(directory);
				}
			} finally {
				if (descriptor !== undefined) fs.closeSync(descriptor);
			}
		},
	};
}

function createIsolatedTmuxSession(
	plan: NativeManagedCreatePlan,
	spawn: TmuxSpawnSync,
	options: TmuxSpawnOptions,
	diagnostic: (message: string) => void,
	probe: OwnerIsolationProbeSync,
): TmuxSpawnResult {
	const sessionId = plan.sessionId ?? plan.sessionName;
	const stateDir = path.dirname(plan.sessionStateFile ?? path.join(plan.cwd, ".gjc", "runtime"));
	const baseline = captureOwnerGenerationBaselineSync(stateDir, sessionId);
	plan.ownerGenerationBaseline = baseline;
	const ownerPlan = planTmuxOwnerIsolationSync(
		{
			schema_version: 1,
			op: "plan",
			platform: plan.platform,
			session_id: sessionId,
			owner_generation: plan.ownerGeneration ?? plan.sessionName,
			baseline,
			cwd: plan.cwd,
			state_dir: stateDir,
			socket_key: plan.tmuxCommand,
			tmux_argv: [plan.tmuxCommand, ...plan.newSessionArgs],
		},
		probe,
	);
	let executed: TmuxSpawnResult | undefined;
	const outcome = executeTmuxOwnerIsolationPlanSync(ownerPlan, {
		socketKey: plan.tmuxCommand,
		spawn: (argv, stdinLine) => {
			executed = spawn(argv[0]!, argv.slice(1), {
				...options,
				stdin: stdinLine ? "pipe" : options.stdin,
				stdinLine,
			});
			const nativeSessionId = executed.stdout?.trim();
			if (/^\$\d+$/.test(nativeSessionId ?? "")) plan.createdSessionId = nativeSessionId;
			return { exitCode: executed.exitCode, stdout: executed.stdout };
		},
		probeServer: probe.probeServer,
		isCurrentGeneration: () => isOwnerGenerationBaselineCurrentSync(stateDir, sessionId, baseline),
		cleanupSpawned: ({ nativeSessionId, server }) => {
			plan.createdSessionId = nativeSessionId;
			plan.createdServerIdentity = { pid: server.pid!, startTime: server.startTime! };
			cleanupCreatedTmuxSessionAfterFailure(plan, spawn, options, probe, new Error("owner_generation_stale"));
		},
	});
	// A failed planned spawn is the new-session failure. Let its established
	// diagnostic path report it exactly once instead of replacing it with an
	// isolation diagnostic.
	if (executed && executed.exitCode !== 0) return executed;
	if (!outcome.ok) {
		diagnostic(`tmux owner isolation failed: ${outcome.code}`);
		return { exitCode: 1, stderr: outcome.diagnostic };
	}
	if (outcome.native_session_id) plan.createdSessionId = outcome.native_session_id;
	plan.createdServerIdentity = { pid: outcome.server_pid, startTime: outcome.server_start_time };
	return executed ?? { exitCode: 1, stderr: "tmux owner isolation did not execute" };
}

function requiredProfileFailure(profile: GjcTmuxProfileResult): GjcTmuxProfileResult["failures"][number] | undefined {
	const requiredOptions = new Set([
		"@gjc-profile",
		"@gjc-session-id",
		"@gjc-session-state-file",
		"@gjc-owner-generation",
		"@gjc-owner-server-key",
	]);
	return profile.failures.find(item => requiredOptions.has(String(item.command.args[item.command.args.length - 2])));
}

function emitOptionalProfileDiagnostics(profile: GjcTmuxProfileResult, diagnostic: (message: string) => void): void {
	for (const failure of profile.failures) {
		if (requiredProfileFailure({ ...profile, failures: [failure] })) continue;
		diagnostic("optional tmux profile command failed");
	}
}

export function launchDefaultTmuxIfNeeded(context: TmuxLaunchContext): boolean {
	const env = context.env ?? process.env;
	const diagnostic = context.diagnosticWriter ?? safeStderrWrite;
	const plan = buildDefaultTmuxLaunchPlan(context);
	if (!plan) {
		// Direct launches inside an ambient native tmux session retain their
		// existing title behavior. Psmux and ambiguous providers are preserved.
		renameExistingTmuxWindowIfNeeded(context);
		const tty = context.tty ?? {
			stdin: Boolean(process.stdin.isTTY),
			stdout: Boolean(process.stdout.isTTY),
		};
		const platform = context.platform ?? process.platform;
		const provider = resolveGjcTmuxProvider({ platform, env });
		const tmuxAvailable =
			provider.kind === "ambiguous" ? false : (context.tmuxAvailable ?? Bun.which(provider.command) !== null);
		if (
			isExplicitTmuxRequest(context) &&
			parseLaunchPolicy(env) !== "direct" &&
			!env.TMUX &&
			env[GJC_TMUX_LAUNCHED_ENV] !== "1" &&
			isInteractiveRootLaunch(context.parsed, tty) &&
			!tmuxAvailable
		)
			return true;
		return false;
	}
	if (plan.kind === "ambiguous-refused") {
		diagnostic(formatAmbiguousTmuxProviderDiagnostic(plan.diagnostic));
		return true;
	}
	if (plan.kind === "psmux-refused") {
		diagnostic("psmux cannot provide immutable owner identity; refusing managed session creation.\n");
		throw new Error("gjc_tmux_owner_isolation_native_session_identity_unavailable");
	}

	const rawSpawnSync = context.spawnSync ?? defaultSpawnSync;
	const options: TmuxSpawnOptions = {
		cwd: plan.cwd,
		env,
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
	};
	const spawnSync = rawSpawnSync;
	const attachOptions: TmuxSpawnOptions = { ...options };
	const controlOptions: TmuxSpawnOptions = {
		...options,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		captureStderr: true,
	};

	const ownerIsolationProbe =
		context.ownerIsolationProbe ?? defaultOwnerIsolationProbe(plan, env, rawSpawnSync, context.callerCgroupReader);
	const probeOptions: TmuxSpawnOptions = { ...controlOptions };
	// new-session needs pipe stdio because the user terminal must remain untouched
	// until the final attach-session takes over.
	const newSessionOptions: TmuxSpawnOptions = {
		...options,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		captureStderr: true,
	};
	const windowTitle = buildGjcTmuxWindowTitle(plan.project ?? plan.cwd, plan.branch);
	const rootTerminalTitle = shouldSetGjcTmuxRootTerminalTitle(context.parsed, env)
		? buildGjcTmuxRootTerminalTitle(plan.project ?? plan.cwd, plan.branch)
		: undefined;
	const buildProfileInputs = (): GjcTmuxProfileContext => ({
		tmuxCommand: plan.tmuxCommand,
		target: createdSessionTarget(plan),
		cwd: plan.cwd,
		env,
		spawnSync,
		branch: plan.branch,
		project: plan.project,
		sessionId: plan.sessionId ?? null,
		sessionStateFile: plan.sessionStateFile ?? null,
		ownerGeneration: plan.ownerGeneration ?? null,
		ownerServerKey: plan.tmuxCommand,
		version: VERSION,
	});
	const probeHasSession = (): TmuxSpawnResult =>
		spawnSync(plan.tmuxCommand, ["has-session", "-t", createdSessionExactTarget(plan, env)], probeOptions);
	const attachCreatedSession = (): TmuxSpawnResult =>
		spawnSync(plan.tmuxCommand, ["attach-session", "-t", createdSessionExactTarget(plan, env)], attachOptions);

	if (plan.attachSessionName) {
		let existingTarget: string;
		let existingProof: ProvenTmuxSessionIdentity | undefined;
		if (plan.platform !== "linux") {
			existingTarget = buildGjcTmuxExactSessionTarget(plan.attachSessionName, { env });
		} else {
			try {
				existingProof = proveGjcTmuxSessionMutationTarget(plan.attachSessionName, env);
				existingTarget = existingProof.nativeSessionId;
			} catch {
				diagnostic("tmux existing session proof failed; preserving session without mutation.\n");
				return true;
			}
		}
		applyGjcTmuxRootTerminalTitleProfile({
			tmuxCommand: plan.tmuxCommand,
			target:
				plan.platform === "linux" && existingTarget.startsWith("$")
					? `${existingTarget}:`
					: buildGjcTmuxExactOptionTarget(plan.attachSessionName, { env }),
			sessionName: plan.attachSessionName,
			title: rootTerminalTitle,
			spawnSync,
			options: controlOptions,
		});
		if (plan.platform === "linux") {
			try {
				const proof = proveGjcTmuxSessionMutationTarget(plan.attachSessionName, env);
				if (
					!existingProof ||
					proof.nativeSessionId !== existingProof.nativeSessionId ||
					proof.serverPid !== existingProof.serverPid ||
					proof.serverStartTime !== existingProof.serverStartTime
				)
					throw new Error("tmux_session_identity_changed");
			} catch {
				diagnostic("tmux existing session proof failed; preserving session without mutation.\n");
				return true;
			}
		}
		const attached = spawnSync(plan.tmuxCommand, ["attach-session", "-t", existingTarget], attachOptions);
		if (attached.exitCode === 0) return true;
	}
	try {
		prepareManagedOwnerLifecycle(plan, context);
	} catch (error) {
		diagnostic(`tmux owner lifecycle publication failed: ${String(error)}`);
		return true;
	}
	if (!plan.sessionId || !plan.sessionStateFile || !plan.ownerGeneration || !plan.tmuxCommand) {
		diagnostic("tmux required ownership metadata was unavailable");
		return true;
	}
	const created = createIsolatedTmuxSession(plan, rawSpawnSync, newSessionOptions, diagnostic, ownerIsolationProbe);
	if (created.exitCode === 0 && !plan.createdSessionId) {
		// Native tmux must atomically disclose its immutable `$N` identity. Do not
		// downgrade to the reusable session name or mutate the unidentified session.
		diagnostic(
			"gjc --tmux failed after creating tmux session: native session identity was unavailable; preserving session for recovery.\n",
		);
		return true;
	}
	if (created.exitCode === 0) {
		const registrationProbe = probeHasSession();
		if (registrationProbe.exitCode !== 0) {
			diagnostic(formatTmuxLaunchDiagnostic("session registration probe failed", registrationProbe.stderr));
			return true;
		}

		if (!isCreatedTmuxSessionIdentityStable(plan, spawnSync, controlOptions, ownerIsolationProbe)) {
			diagnostic("tmux created session proof failed; preserving session without mutation.\n");
			return true;
		}
		renameTmuxWindow(plan.tmuxCommand, windowTitle, spawnSync, controlOptions, createdSessionExactTarget(plan, env));
		const profile = applyGjcTmuxProfile(buildProfileInputs());
		const ownershipFailure = requiredProfileFailure(profile);
		emitOptionalProfileDiagnostics(profile, diagnostic);
		if (ownershipFailure) {
			// Preserve the native control-plane confirmation before reporting a
			// required ownership-tag failure; it remains read-only.
			void probeHasSession();
			diagnostic(formatTmuxLaunchDiagnostic("profile tagging failed", ownershipFailure.stderr));
			return true;
		}
		ensureCreatedTmuxWindowTracksCallerTerminal(plan, spawnSync, controlOptions);
		applyGjcTmuxRootTerminalTitleProfile({
			tmuxCommand: plan.tmuxCommand,
			target: createdSessionOptionTarget(plan, env),
			sessionName: plan.sessionName,
			title: rootTerminalTitle,
			spawnSync,
			options: controlOptions,
		});
	}
	const probeWarning = detectCorruptedGjcWrapper();
	if (created.exitCode !== 0) {
		const suffix = probeWarning ? ` Wrapper warning: ${probeWarning}` : "";
		diagnostic(formatTmuxLaunchDiagnostic("new-session failed", created.stderr) + suffix);
		return true;
	}
	if (!isCreatedTmuxSessionIdentityStable(plan, spawnSync, controlOptions, ownerIsolationProbe)) {
		diagnostic("tmux created session proof failed; preserving session without attach.\n");
		return true;
	}
	try {
		replaceOwnerGenerationSync(
			path.dirname(plan.sessionStateFile),
			plan.sessionId,
			plan.ownerGeneration,
			plan.ownerGenerationBaseline!,
		);
	} catch (error) {
		const publicationError = error instanceof Error ? error : new Error(String(error));
		cleanupCreatedTmuxSessionAfterFailure(plan, spawnSync, options, ownerIsolationProbe, publicationError);
		diagnostic(`tmux owner lifecycle publication failed: ${String(error)}`);
		return true;
	}
	if (!isCreatedTmuxSessionIdentityStable(plan, spawnSync, controlOptions, ownerIsolationProbe)) {
		diagnostic("tmux created session proof failed after lifecycle publication; preserving session without attach.\n");
		return true;
	}
	const attached = attachCreatedSession();
	if (attached.exitCode === 0) return true;
	if (isTmuxAttachDisconnectError(attached)) {
		diagnostic(formatTmuxLaunchDiagnostic("attach disconnected", attached.stderr));
		return true;
	}
	// Closing an SSH/Windows Terminal tab can make `tmux attach-session` exit
	// with code 1 and no captured stderr while the tmux server correctly keeps
	// the just-created session alive. Preserve that live session so the user can
	// reattach instead of treating the parent client teardown as a launch failure.
	const attachFailureStderr = attached.stderr?.trim() ?? "";
	if (attachFailureStderr.length === 0) {
		const probeAfterAttachFailure = probeHasSession();
		if (probeAfterAttachFailure.exitCode === 0) {
			diagnostic(formatTmuxLaunchDiagnostic("attach disconnected", attached.stderr));
			return true;
		}
	}
	cleanupCreatedTmuxSessionAfterFailure(plan, spawnSync, options, ownerIsolationProbe, new Error("attach failed"));
	diagnostic(formatTmuxLaunchDiagnostic("attach failed", attached.stderr));
	return true;
}
