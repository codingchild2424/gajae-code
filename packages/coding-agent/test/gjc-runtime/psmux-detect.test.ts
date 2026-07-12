import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	__setBinaryResolverForTests,
	__setExecutableIdentityResolverForTests,
	clearPsmuxDetectionCache,
	detectPsmux,
	GJC_PSMUX_COMMAND_ENV,
	GJC_PSMUX_DETECTION_ENV,
	GJC_PSMUX_FORCE_DETECT_ENV,
	PSMUX_BINARY_NAMES,
	probePsmux,
	resolveGjcTmuxBinary,
	resolveGjcTmuxProvider,
} from "@gajae-code/coding-agent/gjc-runtime/psmux-detect";
import { resolveGjcTmuxCommand } from "@gajae-code/coding-agent/gjc-runtime/tmux-common";

type BinaryFixture = Record<string, string | null | "error">;
type IdentityFixture = Record<string, string | null | "error">;

function genericTmuxBanner(): string {
	return "tmux 3.3.6\n";
}

function psmuxVersionBanner(): string {
	return "psmux 3.3.6\n";
}

function runnerFor(outputByCommand: Record<string, string | null>) {
	return (command: string, _args: string[]) => {
		const output = outputByCommand[command];
		return output === null || output === undefined
			? { exitCode: 1, stdout: "", stderr: "missing" }
			: { exitCode: 0, stdout: output, stderr: "" };
	};
}

function installFixture(binaries: BinaryFixture, identities: IdentityFixture = {}): void {
	__setBinaryResolverForTests(candidate => {
		const result = binaries[candidate];
		if (result === "error") throw new Error("fixture resolution error");
		return result ?? null;
	});
	__setExecutableIdentityResolverForTests(resolvedPath => {
		const result = identities[resolvedPath];
		if (result === "error") throw new Error("fixture identity error");
		return result ?? null;
	});
}

beforeEach(() => {
	clearPsmuxDetectionCache();
	installFixture(
		{
			psmux: "C:\\fake\\psmux.exe",
			pmux: "C:\\fake\\pmux.exe",
			tmux: "C:\\fake\\tmux.exe",
		},
		{
			"C:\\fake\\psmux.exe": "psmux-id",
			"C:\\fake\\pmux.exe": "pmux-id",
			"C:\\fake\\tmux.exe": "tmux-id",
		},
	);
});

afterEach(() => {
	clearPsmuxDetectionCache();
	__setBinaryResolverForTests(null);
	__setExecutableIdentityResolverForTests(null);
});

describe("PSMUX_BINARY_NAMES", () => {
	it("includes psmux, pmux, and tmux so any psmux install resolves", () => {
		expect(PSMUX_BINARY_NAMES).toEqual(["psmux", "pmux", "tmux"]);
	});
});

describe("resolveGjcTmuxProvider", () => {
	it("linux-host-fake-win32: classifies psmux.exe and tmux.exe aliases with generic tmux 3.3.6 banners by executable identity", () => {
		const psmuxPath = "C:\\links\\psmux.exe";
		const tmuxPath = "C:\\links\\tmux.exe";
		installFixture(
			{
				psmux: psmuxPath,
				pmux: null,
				[psmuxPath]: psmuxPath,
				[tmuxPath]: tmuxPath,
			},
			{ [psmuxPath]: "same-psmux-executable", [tmuxPath]: "same-psmux-executable" },
		);
		const runner = runnerFor({ [psmuxPath]: genericTmuxBanner(), [tmuxPath]: genericTmuxBanner() });

		for (const command of [psmuxPath, tmuxPath]) {
			const result = resolveGjcTmuxProvider({
				platform: "win32",
				env: { GJC_TMUX_COMMAND: command },
				runner,
			});
			expect(result.kind).toBe("psmux");
			if (result.kind !== "ambiguous") expect(result.evidence.banner).toBe("generic");
		}
	});

	it("linux-host-fake-win32: classifies distinct generic tmux.exe identity as native tmux", () => {
		const tmuxPath = "C:\\native\\tmux.exe";
		const psmuxPath = "C:\\psmux\\psmux.exe";
		const pmuxPath = "C:\\psmux\\pmux.exe";
		installFixture(
			{ [tmuxPath]: tmuxPath, psmux: psmuxPath, pmux: pmuxPath },
			{ [tmuxPath]: "native-tmux", [psmuxPath]: "psmux", [pmuxPath]: "pmux" },
		);

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: tmuxPath },
			runner: runnerFor({ [tmuxPath]: genericTmuxBanner() }),
		});
		expect(result.kind).toBe("native-tmux");
	});

	it("linux-host-fake-win32: treats both cleanly absent canonical companions as native tmux", () => {
		const tmuxPath = "C:\\native\\tmux.exe";
		installFixture({ [tmuxPath]: tmuxPath, psmux: null, pmux: null }, { [tmuxPath]: "native-tmux" });

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: tmuxPath },
			runner: runnerFor({ [tmuxPath]: genericTmuxBanner() }),
		});
		expect(result.kind).toBe("native-tmux");
	});

	it("linux-host-fake-win32: fails closed when a generic tmux banner lacks selected executable identity", () => {
		const tmuxPath = "C:\\native\\tmux.exe";
		installFixture({ [tmuxPath]: tmuxPath, psmux: null, pmux: null }, { [tmuxPath]: null });

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: tmuxPath },
			runner: runnerFor({ [tmuxPath]: genericTmuxBanner() }),
		});
		expect(result).toMatchObject({ kind: "ambiguous", diagnostic: { code: "selected_identity_unresolved" } });
	});

	it("linux-host-fake-win32: fails closed when a resolved canonical companion lacks executable identity", () => {
		const tmuxPath = "C:\\native\\tmux.exe";
		const psmuxPath = "C:\\psmux\\psmux.exe";
		installFixture(
			{ [tmuxPath]: tmuxPath, psmux: psmuxPath, pmux: null },
			{ [tmuxPath]: "native", [psmuxPath]: null },
		);

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: tmuxPath },
			runner: runnerFor({ [tmuxPath]: genericTmuxBanner() }),
		});
		expect(result).toMatchObject({ kind: "ambiguous", diagnostic: { code: "companion_identity_unresolved" } });
	});

	it("linux-host-fake-win32: fails closed when a canonical companion resolution errors", () => {
		const tmuxPath = "C:\\native\\tmux.exe";
		installFixture({ [tmuxPath]: tmuxPath, psmux: "error", pmux: null }, { [tmuxPath]: "native-tmux" });

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: tmuxPath },
			runner: runnerFor({ [tmuxPath]: genericTmuxBanner() }),
		});
		expect(result).toMatchObject({ kind: "ambiguous", diagnostic: { code: "companion_resolution_error" } });
	});

	it("linux-host-fake-win32: fails closed when canonical companions conflict", () => {
		const tmuxPath = "C:\\links\\tmux.exe";
		const psmuxPath = "C:\\links\\psmux.exe";
		const pmuxPath = "C:\\native\\pmux.exe";
		installFixture(
			{ [tmuxPath]: tmuxPath, psmux: psmuxPath, pmux: pmuxPath },
			{ [tmuxPath]: "psmux-alias", [psmuxPath]: "psmux-alias", [pmuxPath]: "other" },
		);

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: tmuxPath },
			runner: runnerFor({ [tmuxPath]: genericTmuxBanner() }),
		});
		expect(result).toMatchObject({ kind: "ambiguous", diagnostic: { code: "companion_identity_conflict" } });
	});

	it("linux-host-fake-win32: gives a unique psmux marker precedence over unresolved companion identity evidence", () => {
		const wrapperPath = "C:\\tools\\wrapper.exe";
		installFixture(
			{ [wrapperPath]: wrapperPath, psmux: "C:\\psmux\\psmux.exe", pmux: null },
			{ [wrapperPath]: null, "C:\\psmux\\psmux.exe": null },
		);

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: wrapperPath },
			runner: runnerFor({ [wrapperPath]: psmuxVersionBanner() }),
		});
		expect(result.kind).toBe("psmux");
	});

	it("linux-host-fake-win32: fails closed for an arbitrary generic-banner wrapper", () => {
		const wrapperPath = "C:\\tools\\launch-gjc-tmux.cmd";
		installFixture({ [wrapperPath]: wrapperPath, psmux: null, pmux: null }, { [wrapperPath]: "wrapper" });

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: wrapperPath },
			runner: runnerFor({ [wrapperPath]: genericTmuxBanner() }),
		});
		expect(result).toMatchObject({ kind: "ambiguous", diagnostic: { code: "arbitrary_wrapper" } });
	});

	it("linux-host-fake-win32: accepts an explicit canonical native tmux path", () => {
		const tmuxPath = "C:\\tools\\tmux.exe";
		installFixture({ [tmuxPath]: tmuxPath, psmux: null, pmux: null }, { [tmuxPath]: "native" });

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: tmuxPath },
			runner: runnerFor({ [tmuxPath]: genericTmuxBanner() }),
		});
		expect(result).toMatchObject({ kind: "native-tmux", command: tmuxPath, viaExplicitOverride: true });
	});

	it("linux-host-fake-win32: accepts a lexical GJC_PSMUX_COMMAND match after both paths resolve", () => {
		const psmuxPath = "C:\\tools\\psmux.exe";
		installFixture({ psmux: psmuxPath, pmux: null }, { [psmuxPath]: null });

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: "psmux", [GJC_PSMUX_COMMAND_ENV]: "psmux" },
			runner: runnerFor({ [psmuxPath]: genericTmuxBanner() }),
		});
		expect(result.kind).toBe("psmux");
	});

	it("linux-host-fake-win32: accepts a resolved-identity GJC_PSMUX_COMMAND match", () => {
		const tmuxPath = "C:\\links\\tmux.exe";
		const psmuxPath = "C:\\links\\psmux.exe";
		installFixture({ tmux: tmuxPath, psmux: psmuxPath, pmux: null }, { [tmuxPath]: "shared", [psmuxPath]: "shared" });

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: "tmux", [GJC_PSMUX_COMMAND_ENV]: "psmux" },
			runner: runnerFor({ [tmuxPath]: genericTmuxBanner() }),
		});
		expect(result.kind).toBe("psmux");
	});

	it("linux-host-fake-win32: fails closed for a conflicting GJC_PSMUX_COMMAND identity", () => {
		const tmuxPath = "C:\\native\\tmux.exe";
		const psmuxPath = "C:\\psmux\\psmux.exe";
		installFixture({ tmux: tmuxPath, psmux: psmuxPath, pmux: null }, { [tmuxPath]: "native", [psmuxPath]: "psmux" });

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: "tmux", [GJC_PSMUX_COMMAND_ENV]: "psmux" },
			runner: runnerFor({ [tmuxPath]: genericTmuxBanner() }),
		});
		expect(result).toMatchObject({ kind: "ambiguous", diagnostic: { code: "psmux_override_conflict" } });
	});

	it("linux-host-fake-win32: fails closed for an unresolved GJC_PSMUX_COMMAND override", () => {
		const tmuxPath = "C:\\native\\tmux.exe";
		installFixture({ tmux: tmuxPath, psmux: null, pmux: null }, { [tmuxPath]: "native" });

		const result = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: "tmux", [GJC_PSMUX_COMMAND_ENV]: "psmux" },
			runner: runnerFor({ [tmuxPath]: genericTmuxBanner() }),
		});
		expect(result).toMatchObject({ kind: "ambiguous", diagnostic: { code: "psmux_override_unresolved" } });
	});

	it("linux-host-fake-win32: detection off skips psmux auto-selection and rejects explicit contradictions", () => {
		const psmuxPath = "C:\\tools\\psmux.exe";
		const tmuxPath = "C:\\tools\\tmux.exe";
		installFixture({ psmux: psmuxPath, tmux: tmuxPath, pmux: null }, { [psmuxPath]: "psmux", [tmuxPath]: "tmux" });
		const runner = runnerFor({ [tmuxPath]: genericTmuxBanner(), [psmuxPath]: genericTmuxBanner() });

		const auto = resolveGjcTmuxProvider({
			platform: "win32",
			env: { [GJC_PSMUX_DETECTION_ENV]: "off" },
			runner,
		});
		expect(auto).toMatchObject({ kind: "native-tmux", command: "tmux" });

		const contradiction = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: "psmux", [GJC_PSMUX_DETECTION_ENV]: "off" },
			runner,
		});
		expect(contradiction).toMatchObject({ kind: "ambiguous", diagnostic: { code: "detection_disabled_conflict" } });

		const markerConflict = resolveGjcTmuxProvider({
			platform: "win32",
			env: { GJC_TMUX_COMMAND: "tmux", [GJC_PSMUX_DETECTION_ENV]: "off" },
			runner: runnerFor({ [tmuxPath]: psmuxVersionBanner() }),
			force: true,
		});
		expect(markerConflict).toMatchObject({ kind: "ambiguous", diagnostic: { code: "detection_disabled_conflict" } });
	});

	it("changes the cached classification when companion identity evidence changes", () => {
		const tmuxPath = "/fake/tmux";
		const psmuxPath = "/fake/psmux";
		let psmuxPresent = false;
		let runnerCalls = 0;
		__setBinaryResolverForTests(candidate => {
			if (candidate === "tmux") return tmuxPath;
			if (candidate === "psmux") return psmuxPresent ? psmuxPath : null;
			return null;
		});
		__setExecutableIdentityResolverForTests(path => (path === tmuxPath || path === psmuxPath ? "shared" : null));
		const runner = (command: string, _args: string[]) => {
			runnerCalls += 1;
			return { exitCode: 0, stdout: command === tmuxPath ? genericTmuxBanner() : "", stderr: "" };
		};

		expect(resolveGjcTmuxProvider({ env: { GJC_TMUX_COMMAND: "tmux" }, runner }).kind).toBe("native-tmux");
		psmuxPresent = true;
		expect(resolveGjcTmuxProvider({ env: { GJC_TMUX_COMMAND: "tmux" }, runner }).kind).toBe("psmux");
		expect(runnerCalls).toBe(1);
	});

	it("force re-probes selected version output and bypasses both caches", () => {
		const tmuxPath = "/fake/tmux";
		let runnerCalls = 0;
		installFixture({ tmux: tmuxPath, psmux: null, pmux: null }, { [tmuxPath]: "native" });
		const runner = (_command: string, _args: string[]) => {
			runnerCalls += 1;
			return { exitCode: 0, stdout: runnerCalls === 1 ? genericTmuxBanner() : psmuxVersionBanner(), stderr: "" };
		};

		expect(resolveGjcTmuxProvider({ env: { GJC_TMUX_COMMAND: "tmux" }, runner }).kind).toBe("native-tmux");
		expect(
			resolveGjcTmuxProvider({
				env: { GJC_TMUX_COMMAND: "tmux", [GJC_PSMUX_FORCE_DETECT_ENV]: "1" },
				runner,
			}).kind,
		).toBe("psmux");
		expect(runnerCalls).toBe(2);
	});

	it("linux-host-fake-win32: returns a bounded sanitized diagnostic for an unresolved selected command", () => {
		const command = "C:\\private\\token\nwrapper.exe";
		installFixture({ [command]: null });

		const result = resolveGjcTmuxProvider({ platform: "win32", env: { GJC_TMUX_COMMAND: command } });
		expect(result).toMatchObject({ kind: "ambiguous", diagnostic: { code: "selected_command_unresolved" } });
		if (result.kind === "ambiguous") {
			expect(result.diagnostic.detail).not.toContain("\n");
			expect(result.diagnostic.detail.length).toBeLessThanOrEqual(160);
		}
	});

	it("preserves the native POSIX literal tmux fallback when no executable resolves", () => {
		installFixture({ tmux: null, psmux: null, pmux: null });

		const result = resolveGjcTmuxBinary({ platform: "linux", env: {}, runner: runnerFor({}) });
		expect(result).toMatchObject({ kind: "native-tmux", command: "tmux", isPsmux: false });
		expect(resolveGjcTmuxCommand({}, "linux")).toBe("tmux");
	});
});

describe("compatibility probes", () => {
	it("returns a positive psmux boolean only after resolved provider classification", () => {
		const psmuxPath = "/fake/psmux";
		installFixture({ psmux: psmuxPath, pmux: null }, { [psmuxPath]: "psmux" });
		const runner = runnerFor({ [psmuxPath]: genericTmuxBanner() });

		expect(detectPsmux("psmux", { env: {}, runner })).toBe(true);
		expect(probePsmux("psmux", { env: {}, runner }).isPsmux).toBe(true);
	});

	it("throws rather than mapping arbitrary wrapper ambiguity to a false psmux boolean", () => {
		const wrapperPath = "/fake/wrapper";
		installFixture({ [wrapperPath]: wrapperPath, psmux: null, pmux: null }, { [wrapperPath]: "wrapper" });

		expect(() =>
			detectPsmux(wrapperPath, { env: {}, runner: runnerFor({ [wrapperPath]: genericTmuxBanner() }) }),
		).toThrow("gjc_tmux_provider_ambiguous:arbitrary_wrapper");
	});
});
