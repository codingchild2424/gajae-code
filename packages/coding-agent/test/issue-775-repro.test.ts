import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentTool, ThinkingLevel } from "@gajae-code/agent-core";
import { Effort, getBundledModel, type Model, type UsageReport } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { getDefault } from "@gajae-code/coding-agent/config/settings-schema";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";
import * as z from "zod/v4";

describe("issue #775: per-model defaultLevel", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	const authStorages: AuthStorage[] = [];

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-issue-775-");
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
		}
		for (const authStorage of authStorages.splice(0)) {
			authStorage.close();
		}
		tempDir.removeSync();
	});

	function getOpus() {
		const model = getBundledModel("anthropic", "claude-opus-4-5");
		if (!model) throw new Error("expected claude-opus-4-5");
		return model;
	}

	function getSonnet() {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected claude-sonnet-4-5");
		return model;
	}

	function getCodex() {
		const model = getBundledModel("openai-codex", "gpt-5.5");
		if (!model) throw new Error("expected gpt-5.5");
		return model;
	}

	async function createSession(initialModel: Model, settings: Settings) {
		const agent = new Agent({
			initialState: {
				model: initialModel,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
				thinkingLevel: Effort.Low,
			},
		});
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			thinkingLevel: Effort.Low,
			modelRegistry,
		});
	}

	it("setModel keeps an explicit configured default ahead of model metadata", async () => {
		const sonnet = getSonnet();
		const opus = getOpus();
		const opusWithDefault: Model = {
			...opus,
			thinking: {
				mode: "anthropic-adaptive",
				minLevel: Effort.Low,
				maxLevel: Effort.XHigh,
				defaultLevel: Effort.XHigh,
			},
		};

		const settings = Settings.isolated({ defaultThinkingLevel: Effort.Medium });
		await createSession(sonnet, settings);
		expect(session.thinkingLevel).toBe(Effort.Low);

		await session.setModel(opusWithDefault);

		expect(session.thinkingLevel).toBe(Effort.Medium);
	});

	it("setModel re-resolves inherited effort from configured defaults", async () => {
		const sonnet = getSonnet();
		const opus = getOpus();

		const settings = Settings.isolated({ defaultThinkingLevel: Effort.Medium });
		await createSession(sonnet, settings);
		expect(session.thinkingLevel).toBe(Effort.Low);

		await session.setModel(opus);

		expect(session.thinkingLevel).toBe(Effort.Medium);
	});

	it("persists a default thinking level even when the effective level is unchanged", async () => {
		const sonnet = getSonnet();
		const settings = Settings.isolated();
		settings.set("defaultThinkingLevel", Effort.Medium);
		await createSession(sonnet, settings);

		session.setThinkingLevel(Effort.Low, true);

		expect(settings.get("defaultThinkingLevel")).toBe(Effort.Low);
	});

	it("persists off as the default thinking level", async () => {
		const sonnet = getSonnet();
		const settings = Settings.isolated();
		settings.set("defaultThinkingLevel", Effort.Medium);
		await createSession(sonnet, settings);

		session.setThinkingLevel(ThinkingLevel.Off, true);

		expect(settings.get("defaultThinkingLevel")).toBe(ThinkingLevel.Off);
	});
	it("resets a persisted default when inherit is requested globally", async () => {
		const sonnet = getSonnet();
		const settings = Settings.isolated();
		settings.set("defaultThinkingLevel", Effort.High);
		await createSession(sonnet, settings);

		session.setThinkingLevel(ThinkingLevel.Inherit, true);

		expect(settings.get("defaultThinkingLevel")).toBe(getDefault("defaultThinkingLevel"));
	});
	it("rejects temporary model controls bound to a retired logical session", async () => {
		const sonnet = getSonnet();
		const opus = getOpus();
		await createSession(sonnet, Settings.isolated());

		expect(await session.setModelTemporaryForControl(opus, "retired-session")).toBe(false);
		expect(session.model?.id).toBe(sonnet.id);
	});

	it("fences held model-control prompt rebuilds after the logical session changes", async () => {
		const sonnet = getSonnet();
		const opus = getOpus();
		const createTool = (name: string): AgentTool => ({
			name,
			label: name,
			description: `${name} tool`,
			parameters: z.object({}),
			strict: true,
			async execute() {
				return { content: [{ type: "text", text: `${name} executed` }] };
			},
		});
		const editTool = createTool("edit");
		const readTool = createTool("read");
		const agent = new Agent({
			initialState: {
				model: sonnet,
				systemPrompt: ["initial prompt"],
				tools: [editTool],
				messages: [],
			},
		});
		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		vi.spyOn(settings, "getEditVariantForModel").mockImplementation(model =>
			model?.includes(opus.id) ? "patch" : "hashline",
		);
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth-control-prompt-fence.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const firstPromptRebuildStarted = Promise.withResolvers<void>();
		const releaseFirstPromptRebuild = Promise.withResolvers<void>();
		let rebuildCount = 0;
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models-control-prompt-fence.yml")),
			toolRegistry: new Map([
				[editTool.name, editTool],
				[readTool.name, readTool],
			]),
			rebuildSystemPrompt: async toolNames => {
				rebuildCount++;
				if (rebuildCount === 1) {
					firstPromptRebuildStarted.resolve();
					await releaseFirstPromptRebuild.promise;
					return { systemPrompt: ["stale model-control prompt"] };
				}
				return { systemPrompt: [`new session prompt: ${toolNames.join(",")}`] };
			},
		});

		const expectedSessionId = sessionManager.getSessionId();
		const control = session.setModelTemporaryForControl(opus, expectedSessionId);
		await firstPromptRebuildStarted.promise;

		await sessionManager.newSession();
		expect(sessionManager.getSessionId()).not.toBe(expectedSessionId);
		await session.setActiveToolsByName(["read"]);
		expect(agent.state.systemPrompt).toEqual(["new session prompt: read"]);

		releaseFirstPromptRebuild.resolve();
		expect(await control).toBe(false);
		expect(agent.state.systemPrompt).toEqual(["new session prompt: read"]);
		expect(rebuildCount).toBe(2);

		await session.setActiveToolsByName(["read"]);
		expect(rebuildCount).toBe(2);
	});

	it("projects only canonical secret-safe usage windows for the active provider", async () => {
		const sonnet = getSonnet();
		await createSession(sonnet, Settings.isolated());
		const secret = "credential-sentinel@example.invalid";
		const reports: UsageReport[] = [
			{
				provider: "anthropic",
				fetchedAt: 2,
				metadata: { email: secret, accountId: secret },
				raw: { accessToken: secret },
				limits: [
					{
						id: "anthropic:5h",
						label: secret,
						scope: { provider: "anthropic", accountId: secret, windowId: "5h" },
						window: { id: "5h", label: secret, resetsAt: 200 },
						amount: { unit: "percent", usedFraction: 2 },
					},
					{
						id: "anthropic:7d",
						label: secret,
						scope: { provider: "anthropic", accountId: secret, windowId: "7d" },
						window: { id: "7d", label: secret, resetsAt: 300 },
						amount: { unit: "percent", usedFraction: 0.25 },
					},
					{
						id: "generic:5h",
						label: secret,
						scope: { provider: "anthropic", accountId: secret, windowId: "5h" },
						window: { id: "5h", label: secret, resetsAt: 1 },
						amount: { unit: "percent", usedFraction: 0.99 },
					},
				],
			},
		];
		const authStorage = authStorages.at(-1)!;
		const fetchUsageReports = vi.spyOn(authStorage, "fetchUsageReports").mockResolvedValue(reports);

		const summary = await session.fetchUsageReportsForControl();

		expect(fetchUsageReports.mock.calls[0]?.[0]).toMatchObject({ providers: ["anthropic"], logDetails: false });
		expect(summary).toEqual({
			windows: [
				{ kind: "5h", usedFraction: 1, resetsAt: 200 },
				{ kind: "7d", usedFraction: 0.25, resetsAt: 300 },
			],
		});
		expect(JSON.stringify(summary)).not.toContain(secret);
	});

	it("accepts only canonical Codex primary and secondary windows", async () => {
		await createSession(getCodex(), Settings.isolated());
		const reports: UsageReport[] = [
			{
				provider: "openai-codex",
				fetchedAt: 1,
				limits: [
					{
						id: "openai-codex:primary",
						label: "Primary",
						scope: { provider: "openai-codex" },
						window: { id: "primary", label: "Primary", durationMs: 18_100_000, resetsAt: 10 },
						amount: { unit: "percent", usedFraction: -0.5 },
					},
					{
						id: "openai-codex:secondary",
						label: "Secondary",
						scope: { provider: "openai-codex" },
						window: { id: "7d", label: "Weekly", durationMs: 604_800_000, resetsAt: 20 },
						amount: { unit: "percent", usedFraction: 0.75 },
					},
					{
						id: "openai-codex:primary",
						label: "Contradictory",
						scope: { provider: "openai-codex" },
						window: { id: "5h", label: "Contradictory", durationMs: 604_800_000, resetsAt: 1 },
						amount: { unit: "percent", usedFraction: 1 },
					},
					{
						id: "openai-codex:primary",
						label: "One hour",
						scope: { provider: "openai-codex" },
						window: { id: "5h", label: "One hour", durationMs: 3_600_000, resetsAt: 1 },
						amount: { unit: "percent", usedFraction: 1 },
					},
					{
						id: "openai-codex:secondary",
						label: "Unknown duration",
						scope: { provider: "openai-codex" },
						window: { id: "7d", label: "Unknown duration", durationMs: 86_400_000, resetsAt: 1 },
						amount: { unit: "percent", usedFraction: 1 },
					},
					{
						id: "openai-codex:primary",
						label: "Primary claiming weekly",
						scope: { provider: "openai-codex" },
						window: { id: "primary", label: "Primary claiming weekly", durationMs: 604_800_000, resetsAt: 1 },
						amount: { unit: "percent", usedFraction: 1 },
					},
					{
						id: "openai-codex:secondary",
						label: "Secondary claiming five hour",
						scope: { provider: "openai-codex" },
						window: {
							id: "secondary",
							label: "Secondary claiming five hour",
							durationMs: 18_000_000,
							resetsAt: 1,
						},
						amount: { unit: "percent", usedFraction: 1 },
					},
					{
						id: "openai-codex:extra:primary",
						label: "Extra",
						scope: { provider: "openai-codex" },
						window: { id: "5h", label: "Extra", durationMs: 18_000_000, resetsAt: 1 },
						amount: { unit: "percent", usedFraction: 1 },
					},
				],
			},
		];
		vi.spyOn(authStorages.at(-1)!, "fetchUsageReports").mockResolvedValue(reports);

		expect(await session.fetchUsageReportsForControl()).toEqual({
			windows: [
				{ kind: "5h", usedFraction: 0, resetsAt: 10 },
				{ kind: "7d", usedFraction: 0.75, resetsAt: 20 },
			],
		});
	});

	it("records unchanged session overrides and durable inherit intent", async () => {
		const sonnet = getSonnet();
		const settings = Settings.isolated({ defaultThinkingLevel: Effort.Low });
		await createSession(sonnet, settings);
		expect(session.getThinkingScopeForControl()).toBe("global config");

		await session.setThinkingLevelForControl(Effort.Low, false);
		expect(session.getThinkingScopeForControl()).toBe("session");
		expect(session.sessionManager.buildSessionContext().thinkingLevel).toBe(Effort.Low);

		await session.setThinkingLevelForControl(ThinkingLevel.Inherit, false);
		expect(session.getThinkingScopeForControl()).toBe("global config");
		expect(session.sessionManager.buildSessionContext().requestedThinkingLevel).toBe(ThinkingLevel.Inherit);
		expect(session.thinkingLevel).toBe(Effort.Low);
	});

	it("keeps global effort changes inherited by the current session", async () => {
		const sonnet = getSonnet();
		const settings = Settings.isolated({ defaultThinkingLevel: Effort.Low });
		await createSession(sonnet, settings);

		await session.setThinkingLevelForControl(Effort.High, true);
		expect(settings.getGlobal("defaultThinkingLevel")).toBe(Effort.High);
		expect(session.thinkingLevel).toBe(Effort.Low);
		expect(session.getThinkingScopeForControl()).toBe("global config");
		expect(session.sessionManager.buildSessionContext().requestedThinkingLevel).toBeUndefined();

		await session.setThinkingLevelForControl(ThinkingLevel.Inherit, true);
		expect(settings.getGlobal("defaultThinkingLevel")).toBeUndefined();
		expect(session.thinkingLevel).toBe(settings.get("defaultThinkingLevel"));
		expect(session.getThinkingScopeForControl()).toBe("global config");
		expect(session.sessionManager.buildSessionContext().requestedThinkingLevel).toBeUndefined();
	});
});
