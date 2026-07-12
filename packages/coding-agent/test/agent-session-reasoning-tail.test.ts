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

async function createSession(): Promise<SessionResource> {
	const tempDir = TempDir.createSync("@gjc-reasoning-tail-");
	const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	authStorage.setRuntimeApiKey("anthropic", "test-key");
	const model = bundledModel("claude-sonnet-4-5");
	const manager = SessionManager.inMemory();
	const settings = Settings.isolated({ defaultThinkingLevel: Effort.Low });
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				thinkingLevel: Effort.Low,
				tools: [],
				messages: [],
			},
		}),
		sessionManager: manager,
		settings,
		modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
		thinkingLevel: Effort.Low,
		requestedThinkingLevel: ThinkingLevel.Inherit,
	});
	return { authStorage, manager, session, tempDir };
}

async function disposeSession(resource: SessionResource): Promise<void> {
	await resource.session.dispose();
	resource.authStorage.close();
	resource.tempDir.removeSync();
}

describe("AgentSession reasoning mutation tail", () => {
	it("serializes two concurrent cycles into ordered requested selectors", async () => {
		const resource = await createSession();
		try {
			const [first, second] = await Promise.all([
				resource.session.cycleThinkingLevelForControl(),
				resource.session.cycleThinkingLevelForControl(),
			]);
			expect(first).toBe(Effort.Medium);
			expect(second).toBe(Effort.High);
			expect(resource.manager.buildSessionContext().requestedThinkingLevel).toBe(Effort.High);
			expect(resource.session.thinkingLevel).toBe(Effort.High);
		} finally {
			await disposeSession(resource);
		}
	});

	it("serializes effort and visibility overlap without dropping either persisted override", async () => {
		const resource = await createSession();
		try {
			await Promise.all([
				resource.session.setThinkingLevelForControl(Effort.High, false),
				resource.session.setThinkingVisibilityForControl("hidden", false),
			]);
			const context = resource.manager.buildSessionContext();
			expect(context.requestedThinkingLevel).toBe(Effort.High);
			expect(context.hideThinkingBlock).toBe(true);

			await Promise.all([
				resource.session.setThinkingVisibilityForControl("visible", false),
				resource.session.setThinkingLevelForControl(ThinkingLevel.Inherit, false),
			]);
			const resetContext = resource.manager.buildSessionContext();
			expect(resetContext.requestedThinkingLevel).toBe(ThinkingLevel.Inherit);
			expect(resetContext.hideThinkingBlock).toBe(false);
		} finally {
			await disposeSession(resource);
		}
	});

	it("does not apply live state when persistence fails and recovers the tail for the next mutation", async () => {
		const resource = await createSession();
		try {
			const originalAppend = resource.manager.appendReasoningStateAtomic.bind(resource.manager);
			let shouldFail = true;
			resource.manager.appendReasoningStateAtomic = async input => {
				if (shouldFail) {
					shouldFail = false;
					return { kind: "not_committed", reason: "replace" };
				}
				return originalAppend(input);
			};

			await expect(resource.session.setThinkingLevelForControl(Effort.High, false)).rejects.toThrow(
				"Reasoning settings could not be saved.",
			);
			expect(resource.session.thinkingLevel).toBe(Effort.Low);
			expect(resource.manager.buildSessionContext().requestedThinkingLevel).toBeUndefined();

			await resource.session.setThinkingLevelForControl(Effort.High, false);
			expect(resource.session.thinkingLevel).toBe(Effort.High);
			expect(resource.manager.buildSessionContext().requestedThinkingLevel).toBe(Effort.High);
		} finally {
			await disposeSession(resource);
		}
	});

	it("holds a model change behind an in-flight reasoning commit and re-resolves the request afterward", async () => {
		const resource = await createSession();
		try {
			const originalAppend = resource.manager.appendReasoningStateAtomic.bind(resource.manager);
			const appendStarted = Promise.withResolvers<void>();
			const releaseAppend = Promise.withResolvers<void>();
			resource.manager.appendReasoningStateAtomic = async input => {
				appendStarted.resolve();
				await releaseAppend.promise;
				return originalAppend(input);
			};

			const commit = resource.session.setThinkingLevelForControl(Effort.High, false);
			await appendStarted.promise;
			let modelChangeSettled = false;
			const target = bundledModel("claude-opus-4-5");
			const modelChange = resource.session.setModelTemporary(target).then(() => {
				modelChangeSettled = true;
			});
			await Promise.resolve();
			expect(modelChangeSettled).toBe(false);

			releaseAppend.resolve();
			await commit;
			await modelChange;
			expect(resource.session.model?.id).toBe(target.id);
			expect(resource.session.thinkingLevel).toBe(Effort.High);
		} finally {
			await disposeSession(resource);
		}
	});
});
