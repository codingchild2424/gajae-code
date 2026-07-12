import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@gajae-code/agent-core";
import { Effort, getBundledModel, type Model } from "@gajae-code/ai";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { TempDir } from "@gajae-code/utils";

interface SessionResource {
	authStorage: AuthStorage;
	manager: SessionManager;
	session: AgentSession;
	tempDir: TempDir;
}

function bundledModel(id: string): Model {
	const model = getBundledModel("anthropic", id);
	if (!model) throw new Error(`Missing bundled test model: ${id}`);
	return model;
}

async function createSession(options: {
	model?: Model;
	settings?: Settings;
	requestedThinkingLevel?: ThinkingLevel;
	thinkingLevel?: ThinkingLevel;
}): Promise<SessionResource> {
	const tempDir = TempDir.createSync("@gjc-requested-reasoning-");
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorage.setRuntimeApiKey("anthropic", "test-key");
	const model = options.model ?? bundledModel("claude-sonnet-4-5");
	const settings = options.settings ?? Settings.isolated({ defaultThinkingLevel: Effort.Low });
	const manager = SessionManager.inMemory();
	const registry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const agent = new Agent({
		initialState: {
			model,
			systemPrompt: ["Test"],
			thinkingLevel:
				options.thinkingLevel === ThinkingLevel.Inherit || options.thinkingLevel === ThinkingLevel.Off
					? undefined
					: (options.thinkingLevel ?? Effort.Low),
			tools: [],
			messages: [],
		},
	});
	const session = new AgentSession({
		agent,
		sessionManager: manager,
		settings,
		modelRegistry: registry,
		thinkingLevel: options.thinkingLevel ?? Effort.Low,
		requestedThinkingLevel: options.requestedThinkingLevel ?? ThinkingLevel.Inherit,
	});
	return { authStorage, manager, session, tempDir };
}

async function disposeSession(resource: SessionResource): Promise<void> {
	await resource.session.dispose();
	resource.authStorage.close();
	resource.tempDir.removeSync();
}

describe("AgentSession requested reasoning intent", () => {
	it("keeps a first-run inherited request distinct from its resolved effort", async () => {
		const model = {
			...bundledModel("claude-sonnet-4-5"),
			thinking: {
				mode: "anthropic-adaptive" as const,
				minLevel: Effort.Low,
				maxLevel: Effort.XHigh,
				defaultLevel: Effort.High,
			},
		};
		const resource = await createSession({
			model,
			settings: Settings.isolated(),
			requestedThinkingLevel: ThinkingLevel.Inherit,
			thinkingLevel: Effort.High,
		});
		try {
			const commit = await resource.manager.appendReasoningStateAtomic({
				requestedThinkingLevel: ThinkingLevel.Inherit,
				effectiveThinkingLevel: Effort.High,
			});
			expect(commit.kind).toBe("committed");
			expect(resource.manager.buildSessionContext().requestedThinkingLevel).toBe(ThinkingLevel.Inherit);
			expect(resource.manager.buildSessionContext().thinkingLevel).toBe(Effort.High);
			expect(resource.session.getThinkingScopeForControl()).toBe("global config");
		} finally {
			await disposeSession(resource);
		}
	});

	it("restores new-format and legacy reasoning entries without treating inherited defaults as overrides", async () => {
		const resource = await createSession({});
		try {
			await resource.manager.appendReasoningStateAtomic({
				requestedThinkingLevel: ThinkingLevel.Inherit,
				effectiveThinkingLevel: Effort.High,
			});
			expect(resource.manager.buildSessionContext().requestedThinkingLevel).toBe(ThinkingLevel.Inherit);

			resource.manager.appendThinkingLevelChange(Effort.Low);
			expect(resource.manager.buildSessionContext().requestedThinkingLevel).toBe(Effort.Low);

			const legacyNull = SessionManager.inMemory();
			legacyNull.appendThinkingLevelChange();
			expect(legacyNull.buildSessionContext().requestedThinkingLevel).toBe(ThinkingLevel.Off);
		} finally {
			await disposeSession(resource);
		}
	});

	it("uses role, merged default, model, and schema fallback only while the request is inherited", async () => {
		const model = bundledModel("claude-sonnet-4-5");
		const settings = Settings.isolated({ defaultThinkingLevel: Effort.Low });
		settings.setModelRole("default", `${model.provider}/${model.id}:high`);
		const resource = await createSession({ model, settings, requestedThinkingLevel: ThinkingLevel.Inherit });
		try {
			await resource.session.setThinkingLevelForControl(ThinkingLevel.Inherit, false);
			expect(resource.session.thinkingLevel).toBe(Effort.High);
			expect(resource.session.getThinkingScopeForControl()).toBe("global config");

			await resource.session.setThinkingLevelForControl(Effort.Minimal, false);
			expect(resource.session.thinkingLevel).toBe(Effort.Minimal);
			expect(resource.session.getThinkingScopeForControl()).toBe("session");
		} finally {
			await disposeSession(resource);
		}
	});

	it("preserves explicit off, reports unavailable effort on unsupported models, and clamps supported models", async () => {
		const cappedModel: Model = {
			...bundledModel("claude-sonnet-4-5"),
			thinking: {
				mode: "anthropic-adaptive",
				minLevel: Effort.High,
				maxLevel: Effort.High,
			},
		};
		const capped = await createSession({ model: cappedModel });
		try {
			await capped.session.setThinkingLevelForControl(Effort.XHigh, false);
			expect(capped.session.thinkingLevel).toBe(Effort.High);
			await capped.session.setThinkingLevelForControl(ThinkingLevel.Off, false);
			expect(capped.session.thinkingLevel).toBe(ThinkingLevel.Off);
		} finally {
			await disposeSession(capped);
		}

		const unsupportedModel: Model = { ...bundledModel("claude-sonnet-4-5"), reasoning: false, thinking: undefined };
		const unsupported = await createSession({ model: unsupportedModel });
		try {
			await unsupported.session.setThinkingLevelForControl(Effort.High, false);
			expect(unsupported.session.thinkingLevel).toBeUndefined();
			expect(unsupported.manager.buildSessionContext()).toMatchObject({
				requestedThinkingLevel: Effort.High,
				thinkingLevel: undefined,
			});
			await unsupported.session.setThinkingLevelForControl(ThinkingLevel.Off, false);
			expect(unsupported.session.thinkingLevel).toBe(ThinkingLevel.Off);
		} finally {
			await disposeSession(unsupported);
		}
	});

	it("persists session display overrides and preserves them when effort is reset", async () => {
		const resource = await createSession({});
		try {
			await resource.session.setThinkingVisibilityForControl("hidden", false);
			await resource.session.setThinkingLevelForControl(Effort.High, false);
			await resource.session.setThinkingLevelForControl(ThinkingLevel.Inherit, false);
			const context = resource.manager.buildSessionContext();
			expect(context.requestedThinkingLevel).toBe(ThinkingLevel.Inherit);
			expect(context.hideThinkingBlock).toBe(true);
			expect(resource.session.getThinkingVisibility()).toBe("hidden");

			await resource.session.setThinkingVisibilityForControl("visible", true);
			expect(resource.session.getThinkingVisibility()).toBe("hidden");
		} finally {
			await disposeSession(resource);
		}
	});
	it("keeps a project visibility override effective after a global mutation", async () => {
		const settings = Settings.isolated({ hideThinkingBlock: true });
		const resource = await createSession({ settings });
		try {
			resource.session.agent.hideThinkingSummary = settings.get("hideThinkingBlock");
			await resource.session.setThinkingVisibilityForControl("visible", true);
			expect(settings.getGlobal("hideThinkingBlock")).toBe(false);
			expect(resource.session.getThinkingVisibility()).toBe("hidden");
		} finally {
			await disposeSession(resource);
		}
	});
});
