import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Effort } from "@gajae-code/ai";
import {
	getDefault,
	resetSettingsForTest,
	Settings,
	type SettingsAtomicOutcome,
} from "@gajae-code/coding-agent/config/settings";
import { getProjectAgentDir } from "@gajae-code/utils";
import { YAML } from "bun";

describe("Settings raw global reasoning transactions", () => {
	let root: string;
	let agentDir: string;
	let projectDir: string;
	let configPath: string;

	beforeEach(async () => {
		resetSettingsForTest();
		root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "gjc-settings-reasoning-atomic-"));
		agentDir = path.join(root, "agent");
		projectDir = path.join(root, "project");
		configPath = path.join(agentDir, "config.yml");
		await fs.promises.mkdir(agentDir, { recursive: true });
		await fs.promises.mkdir(getProjectAgentDir(projectDir), { recursive: true });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		await fs.promises.rm(root, { recursive: true, force: true });
	});

	async function writeGlobal(value: Record<string, unknown>): Promise<void> {
		await Bun.write(configPath, YAML.stringify(value, null, 2));
	}

	async function readGlobal(): Promise<Record<string, unknown>> {
		const parsed = YAML.parse(await Bun.file(configPath).text());
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as Record<string, unknown>;
	}

	async function openSettings(): Promise<Settings> {
		return await Settings.init({ cwd: projectDir, agentDir });
	}

	function committed(outcome: SettingsAtomicOutcome): Extract<SettingsAtomicOutcome, { kind: "committed" }> {
		expect(outcome.kind).toBe("committed");
		if (outcome.kind !== "committed") throw new Error(`Expected committed transaction, got ${outcome.kind}`);
		return outcome;
	}

	it("does not let an ordinary queued save replay a stale same-path patch after a transaction", async () => {
		await writeGlobal({ defaultThinkingLevel: Effort.Low });
		const settings = await openSettings();
		settings.set("defaultThinkingLevel", Effort.Low);
		settings.set("theme.dark", "ordinary-patch");

		const staleSave = settings.flush();
		const transaction = settings.mutateRawGlobalAtomic("defaultThinkingLevel", {
			kind: "set",
			value: Effort.High,
		});
		await staleSave;
		const result = committed(await transaction);

		expect(result.current).toBe(true);
		expect(settings.isRawGlobalGenerationCurrent("defaultThinkingLevel", result.generation)).toBe(true);
		expect(await readGlobal()).toEqual({
			defaultThinkingLevel: Effort.High,
			theme: { dark: "ordinary-patch" },
		});
	});

	it("serializes raw-global transactions across Settings instances", async () => {
		await writeGlobal({});
		const first = await openSettings();
		const second = await openSettings();
		const [level, visibility] = await Promise.all([
			first.mutateRawGlobalAtomic("defaultThinkingLevel", { kind: "set", value: Effort.High }),
			second.mutateRawGlobalAtomic("hideThinkingBlock", { kind: "set", value: true }),
		]);
		expect(level.kind).toBe("committed");
		expect(visibility.kind).toBe("committed");
		expect(await readGlobal()).toEqual({ defaultThinkingLevel: Effort.High, hideThinkingBlock: true });
	});

	it("commits two path transactions while retaining exact earlier ordinary patches", async () => {
		const settings = await openSettings();
		settings.set("theme.dark", "retained-patch");

		const [thinking, visibility] = await Promise.all([
			settings.mutateRawGlobalAtomic("defaultThinkingLevel", { kind: "set", value: Effort.High }),
			settings.mutateRawGlobalAtomic("hideThinkingBlock", { kind: "set", value: true }),
		]);
		const committedThinking = committed(thinking);
		const committedVisibility = committed(visibility);

		expect(committedThinking.current).toBe(true);
		expect(committedVisibility.current).toBe(true);
		expect(await readGlobal()).toEqual({
			defaultThinkingLevel: Effort.High,
			hideThinkingBlock: true,
			theme: { dark: "retained-patch" },
		});
	});

	it("keeps a project override effective while committing the raw global selector", async () => {
		await Bun.write(
			path.join(getProjectAgentDir(projectDir), "settings.json"),
			JSON.stringify({ defaultThinkingLevel: Effort.XHigh }),
		);
		await writeGlobal({ defaultThinkingLevel: Effort.Low });
		const settings = await openSettings();

		const outcome = committed(
			await settings.mutateRawGlobalAtomic("defaultThinkingLevel", { kind: "set", value: Effort.High }),
		);

		expect(outcome).toMatchObject({
			current: true,
			rawGlobalPresent: true,
			rawGlobalValue: Effort.High,
		});
		expect(settings.getGlobal("defaultThinkingLevel")).toBe(Effort.High);
		expect(settings.get("defaultThinkingLevel")).toBe(Effort.XHigh);
	});

	it("deletes the raw global selector and restores inherited fallback without a project override", async () => {
		await writeGlobal({ defaultThinkingLevel: Effort.High });
		const settings = await openSettings();

		const outcome = committed(await settings.mutateRawGlobalAtomic("defaultThinkingLevel", { kind: "delete" }));

		expect(outcome).toMatchObject({ current: true, rawGlobalPresent: false });
		expect(settings.getGlobal("defaultThinkingLevel")).toBeUndefined();
		expect(settings.has("defaultThinkingLevel")).toBe(false);
		expect(settings.get("defaultThinkingLevel")).toBe(getDefault("defaultThinkingLevel"));
		expect(await readGlobal()).not.toHaveProperty("defaultThinkingLevel");
	});

	it("deletes the raw global selector without falsely superseding a project override", async () => {
		await Bun.write(
			path.join(getProjectAgentDir(projectDir), "settings.json"),
			JSON.stringify({ defaultThinkingLevel: Effort.XHigh }),
		);
		await writeGlobal({ defaultThinkingLevel: Effort.Low });
		const settings = await openSettings();

		const outcome = committed(await settings.mutateRawGlobalAtomic("defaultThinkingLevel", { kind: "delete" }));

		expect(outcome).toMatchObject({ current: true, rawGlobalPresent: false });
		expect(settings.getGlobal("defaultThinkingLevel")).toBeUndefined();
		expect(settings.get("defaultThinkingLevel")).toBe(Effort.XHigh);
		expect(await readGlobal()).not.toHaveProperty("defaultThinkingLevel");
	});

	it("marks a transaction stale when a later ordinary set changes the same raw path", async () => {
		const settings = await openSettings();
		const renameReached = Promise.withResolvers<void>();
		const releaseRename = Promise.withResolvers<void>();
		const originalRename = fs.promises.rename;
		vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			renameReached.resolve();
			await releaseRename.promise;
			await originalRename(from, to);
		});

		const transaction = settings.mutateRawGlobalAtomic("defaultThinkingLevel", {
			kind: "set",
			value: Effort.Low,
		});
		await renameReached.promise;
		settings.set("defaultThinkingLevel", Effort.XHigh);
		releaseRename.resolve();

		const outcome = committed(await transaction);
		expect(outcome.current).toBe(false);
		expect(settings.isRawGlobalGenerationCurrent("defaultThinkingLevel", outcome.generation)).toBe(false);
		expect(settings.getGlobal("defaultThinkingLevel")).toBe(Effort.XHigh);
		await settings.flush();
		expect(await readGlobal()).toMatchObject({ defaultThinkingLevel: Effort.XHigh });
	});

	it("marks a delete transaction stale when a later ordinary set changes the same path", async () => {
		await writeGlobal({ defaultThinkingLevel: Effort.High });
		const settings = await openSettings();
		const renameReached = Promise.withResolvers<void>();
		const releaseRename = Promise.withResolvers<void>();
		const originalRename = fs.promises.rename;
		vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			renameReached.resolve();
			await releaseRename.promise;
			await originalRename(from, to);
		});

		const transaction = settings.mutateRawGlobalAtomic("defaultThinkingLevel", { kind: "delete" });
		await renameReached.promise;
		settings.set("defaultThinkingLevel", Effort.Low);
		releaseRename.resolve();

		const outcome = committed(await transaction);
		expect(outcome.current).toBe(false);
		expect(settings.getGlobal("defaultThinkingLevel")).toBe(Effort.Low);
		await settings.flush();
		expect(await readGlobal()).toMatchObject({ defaultThinkingLevel: Effort.Low });
	});

	it("does not mark a transaction stale for a later unrelated path", async () => {
		const settings = await openSettings();
		const renameReached = Promise.withResolvers<void>();
		const releaseRename = Promise.withResolvers<void>();
		const originalRename = fs.promises.rename;
		vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			renameReached.resolve();
			await releaseRename.promise;
			await originalRename(from, to);
		});

		const transaction = settings.mutateRawGlobalAtomic("defaultThinkingLevel", {
			kind: "set",
			value: Effort.High,
		});
		await renameReached.promise;
		settings.set("theme.dark", "unrelated-patch");
		releaseRename.resolve();

		const outcome = committed(await transaction);
		expect(outcome.current).toBe(true);
		expect(settings.isRawGlobalGenerationCurrent("defaultThinkingLevel", outcome.generation)).toBe(true);
		await settings.flush();
		expect(await readGlobal()).toEqual({
			defaultThinkingLevel: Effort.High,
			theme: { dark: "unrelated-patch" },
		});
	});

	it("returns not_committed when temporary-file write fails before rename", async () => {
		const settings = await openSettings();
		const originalOpen = fs.promises.open;
		vi.spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
			const handle = await originalOpen(file, flags, mode);
			if (flags === "wx") {
				vi.spyOn(handle, "writeFile").mockRejectedValueOnce(new Error("injected temporary write failure"));
			}
			return handle;
		});

		const outcome = await settings.mutateRawGlobalAtomic("defaultThinkingLevel", {
			kind: "set",
			value: Effort.High,
		});

		expect(outcome).toMatchObject({ kind: "not_committed" });
		expect(await Bun.file(configPath).exists()).toBe(false);
	});

	it("returns not_committed when temporary-file sync fails before rename", async () => {
		const settings = await openSettings();
		const originalOpen = fs.promises.open;
		vi.spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
			const handle = await originalOpen(file, flags, mode);
			if (flags === "wx") {
				vi.spyOn(handle, "sync").mockRejectedValueOnce(new Error("injected temporary sync failure"));
			}
			return handle;
		});

		const outcome = await settings.mutateRawGlobalAtomic("defaultThinkingLevel", {
			kind: "set",
			value: Effort.High,
		});

		expect(outcome).toMatchObject({ kind: "not_committed" });
		expect(await Bun.file(configPath).exists()).toBe(false);
	});

	it("returns durability_uncertain when replacement throws and retains pending patches", async () => {
		const settings = await openSettings();
		settings.set("theme.dark", "pending-patch");
		vi.spyOn(fs.promises, "rename").mockRejectedValueOnce(new Error("injected rename failure"));

		const outcome = await settings.mutateRawGlobalAtomic("defaultThinkingLevel", {
			kind: "set",
			value: Effort.High,
		});

		expect(outcome).toMatchObject({ kind: "durability_uncertain" });
		expect(settings.getGlobal("defaultThinkingLevel")).toBeUndefined();
		expect(settings.getGlobal("theme.dark")).toBe("pending-patch");
		vi.restoreAllMocks();
		await settings.flush();
		expect(await readGlobal()).toEqual({ theme: { dark: "pending-patch" } });
	});

	it("returns durability_uncertain after directory sync failure and reloads the renamed file", async () => {
		const settings = await openSettings();
		const originalOpen = fs.promises.open;
		vi.spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
			const handle = await originalOpen(file, flags, mode);
			if (file === agentDir && flags === "r") {
				vi.spyOn(handle, "sync").mockRejectedValueOnce(new Error("injected directory sync failure"));
			}
			return handle;
		});

		const outcome = await settings.mutateRawGlobalAtomic("defaultThinkingLevel", {
			kind: "set",
			value: Effort.High,
		});

		expect(outcome).toMatchObject({ kind: "durability_uncertain" });
		expect(settings.getGlobal("defaultThinkingLevel")).toBe(Effort.High);
		vi.restoreAllMocks();
		resetSettingsForTest();
		const reloaded = await openSettings();
		expect(reloaded.getGlobal("defaultThinkingLevel")).toBe(Effort.High);
	});
});
