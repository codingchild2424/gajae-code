/**
 * Tests for AgentSession concurrent prompt guard.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, AgentBusyError, type AgentTool, ThinkingLevel } from "@gajae-code/agent-core";
import { type AssistantMessage, getBundledModel, type Message, type ToolCall } from "@gajae-code/ai";
import { createMockModel } from "@gajae-code/ai/providers/mock";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import { AsyncJobManager } from "@gajae-code/coding-agent/async";
import type { Rule } from "@gajae-code/coding-agent/capability/rule";
import { ModelRegistry } from "@gajae-code/coding-agent/config/model-registry";
import { Settings } from "@gajae-code/coding-agent/config/settings";
import { TtsrManager } from "@gajae-code/coding-agent/export/ttsr";
import { ExtensionRuntime } from "@gajae-code/coding-agent/extensibility/extensions/loader";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	ExtensionRunner,
	testSetExtensionHandlerTimeoutMs,
} from "@gajae-code/coding-agent/extensibility/extensions/runner";
import type {
	Extension,
	ExtensionActions,
	ExtensionCommandContextActions,
	ExtensionContextActions,
} from "@gajae-code/coding-agent/extensibility/extensions/types";
import { AgentSession } from "@gajae-code/coding-agent/session/agent-session";
import { AuthStorage } from "@gajae-code/coding-agent/session/auth-storage";
import { convertToLlm } from "@gajae-code/coding-agent/session/messages";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { Snowflake } from "@gajae-code/utils";
import * as z from "zod/v4";
import { initializeExtensions } from "../src/modes/runtime-init";
import { createAssistantMessage } from "./helpers/agent-session-setup";

// Mock stream that mimics AssistantMessageEventStream

describe("AgentSession concurrent prompt guard", () => {
	let session: AgentSession;
	let tempDir: string;
	const authStorages: AuthStorage[] = [];

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-concurrent-test-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
		}
		for (const authStorage of authStorages.splice(0)) {
			authStorage.close();
		}
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true });
		}
		vi.restoreAllMocks();
		AsyncJobManager.resetForTests();
		testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
	});

	async function createSession() {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		let abortSignal: AbortSignal | undefined;

		// Use a stream function that responds to abort
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
			},
			streamFn: (_model, _context, options) => {
				abortSignal = options?.signal;
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: createAssistantMessage("") });
					if (abortSignal) {
						abortSignal.addEventListener(
							"abort",
							() => {
								stream.push({ type: "error", reason: "aborted", error: createAssistantMessage("Aborted") });
							},
							{ once: true },
						);
					}
				});
				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});

		return session;
	}

	async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await Bun.sleep(10);
		}

		throw new Error("Timed out waiting for condition");
	}

	async function createPersistedTransitionSession(extensionRunner: ExtensionRunner): Promise<SessionManager> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
		});
		const sessionManager = SessionManager.create(tempDir, tempDir);
		const authStorage = await AuthStorage.create(path.join(tempDir, `testauth-transition-${Snowflake.next()}.db`));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, `models-transition-${Snowflake.next()}.yml`)),
			extensionRunner,
		});
		return sessionManager;
	}

	async function createTransitionTargetSession(content: string): Promise<{ sessionFile: string; sessionId: string }> {
		const targetSessionManager = SessionManager.create(tempDir, tempDir);
		await targetSessionManager.ensureOnDisk();
		targetSessionManager.appendMessage({ role: "user", content, timestamp: Date.now() });
		await targetSessionManager.flush();
		const sessionId = targetSessionManager.getSessionId();
		const sessionFile = targetSessionManager.getSessionFile();
		await targetSessionManager.close();
		if (!sessionFile) throw new Error("Expected target session file");
		return { sessionFile, sessionId };
	}

	it("should throw when prompt() called while streaming", async () => {
		await createSession();

		// Start first prompt (don't await, it will block until abort)
		const firstPrompt = session.prompt("First message");

		await waitFor(() => session.isStreaming);

		// Second prompt should reject
		await expect(session.prompt("Second message")).rejects.toBeInstanceOf(AgentBusyError);

		// Cleanup
		await session.abort();
		await firstPrompt.catch(() => {}); // Ignore abort error
	});

	it("should allow steer() while streaming", async () => {
		await createSession();

		// Start first prompt
		const firstPrompt = session.prompt("First message");
		await waitFor(() => session.isStreaming);

		// steer should work while streaming. Capture the queued state before
		// awaiting steer(): async steering may immediately resume/consume the
		// queued message on fast runners once the promise settles.
		const steering = session.steer("Steering message");
		expect(session.queuedMessageCount).toBe(1);
		await expect(steering).resolves.toBeUndefined();

		// Cleanup
		await session.abort();
		await firstPrompt.catch(() => {});
	});

	it("should allow followUp() while streaming", async () => {
		await createSession();

		// Start first prompt
		const firstPrompt = session.prompt("First message");
		await waitFor(() => session.isStreaming);

		// followUp should work while streaming
		expect(() => session.followUp("Follow-up message")).not.toThrow();
		expect(session.queuedMessageCount).toBe(1);

		// Cleanup
		await session.abort();
		await firstPrompt.catch(() => {});
	});

	it("sendUserMessage with no deliverAs steers while streaming instead of throwing", async () => {
		await createSession();

		// Start first prompt (blocks until abort)
		const firstPrompt = session.prompt("First message");
		await waitFor(() => session.isStreaming);

		// With no explicit deliverAs, a busy session should queue as steering
		// rather than throw AgentBusyError.
		const send = session.sendUserMessage("Busy message");
		expect(session.getQueuedMessages()).toEqual({ steering: ["Busy message"], followUp: [] });
		await expect(send).resolves.toBeUndefined();

		// Cleanup
		await session.abort();
		await firstPrompt.catch(() => {});
	});

	it("sendUserMessage with no deliverAs starts a fresh turn when idle", async () => {
		await createSession();

		expect(session.isStreaming).toBe(false);
		const send = session.sendUserMessage("Idle message");
		await waitFor(() => session.isStreaming);
		expect(session.queuedMessageCount).toBe(0);

		// Cleanup
		await session.abort();
		await send.catch(() => {});
	});

	it("delivers hidden nextTurn stop reactions through the next LLM call without exposing them in the visible queue", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		let firstStream: AssistantMessageEventStream | undefined;
		const callMessages: Message[][] = [];

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
			},
			convertToLlm,
			streamFn: (_model, context) => {
				callMessages.push([...context.messages]);
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: createAssistantMessage("") });
					if (callMessages.length > 1) {
						stream.push({ type: "done", reason: "stop", message: createAssistantMessage("Resumed") });
						return;
					}
				});
				firstStream = stream;
				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});

		const firstPrompt = session.prompt("First message");
		await waitFor(() => session.isStreaming && firstStream !== undefined && callMessages.length === 1);

		await session.sendCustomMessage(
			{
				customType: "autoresearch-resume",
				content: "Hidden stop reaction",
				display: false,
				attribution: "agent",
			},
			{ deliverAs: "nextTurn", triggerTurn: true },
		);

		expect(session.queuedMessageCount).toBe(0);
		expect(session.getQueuedMessages()).toEqual({ steering: [], followUp: [] });

		firstStream?.push({ type: "done", reason: "stop", message: createAssistantMessage("Done") });
		await firstPrompt;
		await session.waitForIdle();

		expect(callMessages).toHaveLength(2);
		expect(
			callMessages[1]?.some(message => {
				if (typeof message.content === "string") {
					return message.content.includes("Hidden stop reaction");
				}

				return message.content.some(
					content => content.type === "text" && content.text.includes("Hidden stop reaction"),
				);
			}),
		).toBe(true);
	});

	it("should allow prompt() after previous completes", async () => {
		// Create session with a stream that completes immediately
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
			},
			streamFn: mock.stream,
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});

		// First prompt completes
		await session.prompt("First message");

		// Should not be streaming anymore
		expect(session.isStreaming).toBe(false);

		// Second prompt should work
		await expect(session.prompt("Second message")).resolves.toBeUndefined();
	});
	it("queues extension follow-up user messages on an idle session without starting a turn", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
			},
			streamFn: mock.stream,
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-idle-followup.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models-idle-followup.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});

		await session.sendUserMessage("hello from session_start", { deliverAs: "followUp" });

		expect(mock.calls).toHaveLength(0);
		expect(session.queuedMessageCount).toBe(1);
	});

	it("keeps session_switch hook-queued steering deliverable after clearing pre-switch queues", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
		});
		const currentSessionManager = SessionManager.create(tempDir, tempDir);
		const targetSessionManager = SessionManager.create(tempDir, tempDir);
		targetSessionManager.appendMessage({ role: "user", content: "target session", timestamp: Date.now() });
		await targetSessionManager.flush();
		const targetSessionFile = targetSessionManager.getSessionFile();
		await targetSessionManager.close();
		if (!targetSessionFile) throw new Error("Expected target session file");
		const previousSessionFile = currentSessionManager.getSessionFile();
		const previousSessionId = currentSessionManager.getSessionId();
		if (!previousSessionFile) throw new Error("Expected current session file");

		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-switch-hook.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models-switch-hook.yml"));
		const extensionRunner = {
			hasHandlers: vi.fn(() => false),
			emit: vi.fn(async (event: { type: string }) => {
				if (event.type === "session_switch") {
					await session.sendUserMessage("queued by switch hook", { deliverAs: "steer" });
				}
			}),
		} as unknown as ExtensionRunner;

		session = new AgentSession({
			agent,
			sessionManager: currentSessionManager,
			settings,
			modelRegistry,
			extensionRunner,
		});
		await session.steer("pre-switch steering");
		expect(session.getQueuedMessages().steering).toEqual(["pre-switch steering"]);
		expect(agent.snapshotSteering()).toHaveLength(1);

		expect(await session.switchSession(targetSessionFile)).toBe(true);

		expect(session.getQueuedMessages().steering).toEqual(["queued by switch hook"]);
		expect(agent.snapshotSteering()).toHaveLength(1);
		expect(extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(extensionRunner.emit).toHaveBeenCalledWith({
			type: "session_switch",
			reason: "resume",
			previousSessionFile,
			previousSessionId,
		});
	});

	it("drains unawaited model, tool, and message mutations before switching sessions", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const heldActions = Promise.withResolvers<void>();
		const actionsStarted = Promise.withResolvers<void>();
		const mutationSessionIds: string[] = [];
		let startedActionCount = 0;
		let actions: ExtensionActions | undefined;
		const holdAction = (): Promise<void> => {
			mutationSessionIds.push(session.sessionId);
			startedActionCount++;
			if (startedActionCount === 3) actionsStarted.resolve();
			return heldActions.promise;
		};
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session_before_switch"),
			emit: vi.fn(async (event: { type: string }) => {
				if (event.type !== "session_before_switch") return;
				if (!actions) throw new Error("Extension actions were not initialized");
				actions.setActiveTools(["held-tool"]);
				actions.setModel(model);
				actions.sendUserMessage("held message", { deliverAs: "steer" });
			}),
			initialize: vi.fn((capturedActions: ExtensionActions) => {
				actions = capturedActions;
			}),
			onError: vi.fn(),
		} as unknown as ExtensionRunner;
		const currentSessionManager = await createPersistedTransitionSession(extensionRunner);
		const originalSessionId = currentSessionManager.getSessionId();
		const target = await createTransitionTargetSession("target session B");
		vi.spyOn(session, "setActiveToolsByName").mockImplementation(holdAction);
		vi.spyOn(session, "setModel").mockImplementation(holdAction);
		vi.spyOn(session, "sendUserMessage").mockImplementation(holdAction);

		await initializeExtensions(session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
		});
		const switching = session.switchSession(target.sessionFile);
		await actionsStarted.promise;
		let didCommit = false;
		void switching.then(() => {
			didCommit = true;
		});
		await Bun.sleep(0);

		expect(didCommit).toBe(false);
		expect(session.sessionId).toBe(originalSessionId);
		expect(mutationSessionIds).toEqual([originalSessionId, originalSessionId, originalSessionId]);

		heldActions.resolve();
		expect(await switching).toBe(true);
		expect(session.sessionId).toBe(target.sessionId);
	});

	it("drains pre-return actions and expires authority for direct runner credential events", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const staleModel = { ...model, id: "stale-direct-runner-model" };
		const releaseUnawaitedAction = Promise.withResolvers<void>();
		const releaseTimedOutHandler = Promise.withResolvers<void>();
		const unawaitedActionStarted = Promise.withResolvers<void>();
		const handlerTimedOut = Promise.withResolvers<void>();
		let lateMutationResults: Promise<PromiseSettledResult<unknown>[]> | undefined;
		const runtime = new ExtensionRuntime();
		const runtimeActions = runtime as unknown as {
			setModel(nextModel: typeof model): void | Promise<void>;
			setLabel(entryId: string, label: string | undefined): void;
			sendMessage(message: { customType: string; content: string; display: boolean }): void | Promise<void>;
		};
		const extension: Extension = {
			path: "test://direct-runner-authority",
			resolvedPath: "test://direct-runner-authority",
			handlers: new Map([
				[
					"credential_disabled",
					[
						async () => {
							void runtimeActions.setModel(model);
							await unawaitedActionStarted.promise;
							await releaseTimedOutHandler.promise;
							lateMutationResults = Promise.allSettled([
								Promise.resolve().then(() => runtimeActions.setLabel("late-entry", "late")),
								Promise.resolve().then(() =>
									runtimeActions.sendMessage({ customType: "late-message", content: "late", display: true }),
								),
								Promise.resolve().then(() => runtimeActions.setModel(staleModel)),
							]);
						},
					],
				],
			]),
			tools: new Map(),
			messageRenderers: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
		};
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir, {} as never, {} as never);
		const currentSessionManager = await createPersistedTransitionSession(extensionRunner);
		const originalSessionId = currentSessionManager.getSessionId();
		const target = await createTransitionTargetSession("target session B");
		const originalSetModel = session.setModel.bind(session);
		vi.spyOn(session, "setModel").mockImplementation(async (nextModel, role, options) => {
			if (nextModel.id !== model.id) return originalSetModel(nextModel, role, options);
			unawaitedActionStarted.resolve();
			await releaseUnawaitedAction.promise;
		});
		await initializeExtensions(session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
		});
		extensionRunner.onError(error => {
			if (error.event === "credential_disabled" && error.error.includes("timed out")) {
				handlerTimedOut.resolve();
			}
		});
		testSetExtensionHandlerTimeoutMs(20);

		const emission = extensionRunner.emit({
			type: "credential_disabled",
			provider: "anthropic",
			disabledCause: "test",
		});
		await handlerTimedOut.promise;
		let emissionReturned = false;
		void emission.then(() => {
			emissionReturned = true;
		});
		await Bun.sleep(0);
		expect(emissionReturned).toBe(false);

		releaseUnawaitedAction.resolve();
		await emission;
		expect(emissionReturned).toBe(true);
		expect(await session.switchSession(target.sessionFile)).toBe(true);
		expect(session.sessionId).toBe(target.sessionId);
		const targetEntries = session.sessionManager.getEntries();
		const targetMessages = [...session.messages];
		const targetModelId = session.model?.id;

		releaseTimedOutHandler.resolve();
		await waitFor(() => lateMutationResults !== undefined);
		const lateResults = await lateMutationResults!;
		expect(lateResults.every(result => result.status === "rejected")).toBe(true);
		expect(session.sessionId).toBe(target.sessionId);
		expect(session.sessionManager.getEntries()).toEqual(targetEntries);
		expect(session.messages).toEqual(targetMessages);
		expect(session.model?.id).toBe(targetModelId);
		expect(currentSessionManager.getSessionId()).not.toBe(originalSessionId);
	});

	it("rejects delayed session_start mutations after a successor session commits", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const releaseStaleMutations = Promise.withResolvers<void>();
		let actions: ExtensionActions | undefined;
		let contextActions: ExtensionContextActions | undefined;
		let commandActions: ExtensionCommandContextActions | undefined;
		let staleMutations: Promise<PromiseSettledResult<unknown>[]> | undefined;
		let shutdownCalls = 0;
		const extensionRunner = {
			hasHandlers: vi.fn(() => false),
			emit: vi.fn(async (event: { type: string }) => {
				if (event.type !== "session_start") return;
				if (!actions || !contextActions || !commandActions) {
					throw new Error("Extension actions were not initialized");
				}
				staleMutations = (async () => {
					await releaseStaleMutations.promise;
					return Promise.allSettled([
						Promise.resolve().then(() =>
							actions!.sendMessage({ customType: "stale", content: "stale", display: true }),
						),
						Promise.resolve().then(() => actions!.sendUserMessage("stale", { deliverAs: "steer" })),
						Promise.resolve().then(() => actions!.appendEntry("stale-entry", { session: "A" })),
						Promise.resolve().then(() => actions!.setLabel("stale-entry", "stale")),
						Promise.resolve().then(() => actions!.setActiveTools(["stale-tool"])),
						Promise.resolve().then(() => actions!.setModel(model)),
						Promise.resolve().then(() => actions!.setThinkingLevel(ThinkingLevel.High)),
						Promise.resolve().then(() => actions!.setThinkingVisibility!("hidden")),
						Promise.resolve().then(() => actions!.cycleThinkingLevel!()),
						Promise.resolve().then(() => actions!.cycleThinkingLevelForControl!()),
						Promise.resolve().then(() => actions!.setThinkingLevelForControl!(ThinkingLevel.High, true)),
						Promise.resolve().then(() => actions!.setThinkingVisibilityForControl!("hidden", true)),
						Promise.resolve().then(() => actions!.setModelTemporaryForControl!(model)),
						Promise.resolve().then(() => actions!.setSessionName("stale session")),
						Promise.resolve().then(() => contextActions!.abort()),
						Promise.resolve().then(() => contextActions!.shutdown()),
						Promise.resolve().then(() => contextActions!.compact()),
						Promise.resolve().then(() => commandActions!.newSession()),
						Promise.resolve().then(() => commandActions!.branch("stale-entry")),
						Promise.resolve().then(() => commandActions!.navigateTree("stale-entry")),
						Promise.resolve().then(() => commandActions!.switchSession("stale-session.jsonl")),
						Promise.resolve().then(() => commandActions!.reload()),
						Promise.resolve().then(() => commandActions!.compact()),
					]);
				})();
			}),
			initialize: vi.fn(
				(
					capturedActions: ExtensionActions,
					capturedContextActions: ExtensionContextActions,
					capturedCommandActions: ExtensionCommandContextActions,
				) => {
					actions = capturedActions;
					contextActions = capturedContextActions;
					commandActions = capturedCommandActions;
				},
			),
			onError: vi.fn(),
		} as unknown as ExtensionRunner;
		await createPersistedTransitionSession(extensionRunner);
		const target = await createTransitionTargetSession("target session B");

		await initializeExtensions(session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
			onShutdown: () => {
				shutdownCalls++;
			},
		});
		expect(await session.switchSession(target.sessionFile)).toBe(true);
		const targetEntries = session.sessionManager.getEntries();
		const targetMessages = [...session.messages];
		const targetModelId = session.model?.id;
		const targetThinkingLevel = session.thinkingLevel;
		const targetQueuedMessages = session.getQueuedMessages();
		const targetSessionName = session.sessionManager.getSessionName();

		releaseStaleMutations.resolve();
		const results = await staleMutations!;
		expect(results).toHaveLength(23);
		expect(results.every(result => result.status === "rejected")).toBe(true);
		expect(shutdownCalls).toBe(0);
		expect(session.sessionId).toBe(target.sessionId);
		expect(session.sessionManager.getEntries()).toEqual(targetEntries);
		expect(session.messages).toEqual(targetMessages);
		expect(session.model?.id).toBe(targetModelId);
		expect(session.thinkingLevel).toBe(targetThinkingLevel);
		expect(session.getQueuedMessages()).toEqual(targetQueuedMessages);
		expect(session.sessionManager.getSessionName()).toBe(targetSessionName);
	});
	it("expires timed-out before-switch runtime authority before stale handlers reach the successor", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const staleModel = { ...model, id: "stale-extension-model" };
		const releaseStaleMutations = Promise.withResolvers<void>();
		let actions: ExtensionActions | undefined;
		let contextActions: ExtensionContextActions | undefined;
		let lifecycleTransitionError: unknown;
		let normalMutationSessionId: string | undefined;
		let staleMutations: Promise<PromiseSettledResult<unknown>[]> | undefined;
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session_before_switch"),
			emit: vi.fn(async (event: { type: string }) => {
				if (event.type !== "session_before_switch") return;
				if (!actions || !contextActions) throw new Error("Extension actions were not initialized");

				normalMutationSessionId = session.sessionId;
				actions.appendEntry("before-switch-entry", { session: "A" });
				try {
					await session.newSession();
				} catch (error) {
					lifecycleTransitionError = error;
				}
				staleMutations = (async () => {
					await releaseStaleMutations.promise;
					return Promise.allSettled([
						Promise.resolve().then(() => actions!.setModel(staleModel)),
						Promise.resolve().then(() => actions!.setThinkingLevel(ThinkingLevel.High)),
						Promise.resolve().then(() => contextActions!.compact()),
						Promise.resolve().then(() => actions!.sendUserMessage("stale message", { deliverAs: "steer" })),
						Promise.resolve().then(() => actions!.appendEntry("stale-entry", { session: "B" })),
					]);
				})();
			}),
			initialize: vi.fn((capturedActions: ExtensionActions, capturedContextActions: ExtensionContextActions) => {
				actions = capturedActions;
				contextActions = capturedContextActions;
			}),
			onError: vi.fn(),
		} as unknown as ExtensionRunner;
		const currentSessionManager = await createPersistedTransitionSession(extensionRunner);
		const originalSessionId = currentSessionManager.getSessionId();
		const appendCustomEntry = vi.spyOn(currentSessionManager, "appendCustomEntry");
		const target = await createTransitionTargetSession("target session B");

		await initializeExtensions(session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
		});
		expect(await session.switchSession(target.sessionFile)).toBe(true);
		expect(session.sessionId).toBe(target.sessionId);
		expect(normalMutationSessionId).toBe(originalSessionId);
		expect(appendCustomEntry).toHaveBeenCalledTimes(1);
		expect((lifecycleTransitionError as Error).message).toBe(
			"Cannot start a session transition from a session transition lifecycle handler",
		);

		const targetEntries = session.sessionManager.getEntries();
		const targetMessages = [...session.messages];
		const targetModelId = session.model?.id;
		const targetThinkingLevel = session.thinkingLevel;
		const targetQueuedMessages = session.getQueuedMessages();
		releaseStaleMutations.resolve();

		const results = await staleMutations!;
		expect(results.map(result => result.status)).toEqual([
			"rejected",
			"rejected",
			"rejected",
			"rejected",
			"rejected",
		]);
		expect(appendCustomEntry).toHaveBeenCalledTimes(1);
		expect(session.sessionManager.getEntries()).toEqual(targetEntries);
		expect(session.messages).toEqual(targetMessages);
		expect(session.model?.id).toBe(targetModelId);
		expect(session.thinkingLevel).toBe(targetThinkingLevel);
		expect(session.getQueuedMessages()).toEqual(targetQueuedMessages);
	});

	it("rejects delayed message_end mutations after a successor session commits", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const staleModel = { ...model, id: "stale-message-end-model" };
		const messageEndEmitted = Promise.withResolvers<void>();
		const releaseStaleMutation = Promise.withResolvers<void>();
		let actions: ExtensionActions | undefined;
		let staleMutation: Promise<boolean> | undefined;
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "message_end"),
			emit: vi.fn(async (event: { type: string }) => {
				if (event.type !== "message_end") return;
				if (!actions) throw new Error("Extension actions were not initialized");
				staleMutation = (async () => {
					await releaseStaleMutation.promise;
					return actions!.setModel(staleModel);
				})();
				messageEndEmitted.resolve();
			}),
			initialize: vi.fn((capturedActions: ExtensionActions) => {
				actions = capturedActions;
			}),
			onError: vi.fn(),
		} as unknown as ExtensionRunner;
		await createPersistedTransitionSession(extensionRunner);
		const target = await createTransitionTargetSession("target session B");
		await initializeExtensions(session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
		});

		session.agent.emitExternalEvent({ type: "message_end", message: createAssistantMessage("message from A") });
		await messageEndEmitted.promise;
		expect(await session.switchSession(target.sessionFile)).toBe(true);
		const targetModelId = session.model?.id;

		releaseStaleMutation.resolve();
		await expect(staleMutation!).rejects.toThrow(
			"Extension runtime action is no longer authorized after its lifecycle event returned",
		);
		expect(session.sessionId).toBe(target.sessionId);
		expect(session.model?.id).toBe(targetModelId);
	});

	it("rejects branch() from session_before_switch without mutating the branch", async () => {
		let branchError: unknown;
		let branchEntryId = "";
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session_before_switch"),
			emit: vi.fn(async (event: { type: string }) => {
				if (event.type !== "session_before_switch") return;
				try {
					await session.branch(branchEntryId);
				} catch (error) {
					branchError = error;
				}
			}),
		} as unknown as ExtensionRunner;
		const currentSessionManager = await createPersistedTransitionSession(extensionRunner);
		currentSessionManager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
		branchEntryId = currentSessionManager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
		const createBranchedSession = vi.spyOn(currentSessionManager, "createBranchedSession");

		expect(await session.newSession()).toBe(true);
		expect((branchError as Error).message).toBe(
			"Cannot start a session transition from a session transition lifecycle handler",
		);
		expect(createBranchedSession).not.toHaveBeenCalled();
	});

	it("linearizes concurrent branch and switch transitions", async () => {
		const branchEntered = Promise.withResolvers<void>();
		const releaseBranch = Promise.withResolvers<void>();
		const emittedEvents: Array<{ type: string; sessionId: string; event: Record<string, unknown> }> = [];
		const extensionRunner = {
			hasHandlers: vi.fn(
				(eventType: string) => eventType === "session_before_branch" || eventType === "session_before_switch",
			),
			emit: vi.fn(async (event: { type: string }) => {
				emittedEvents.push({
					type: event.type,
					sessionId: session.sessionId,
					event: event as Record<string, unknown>,
				});
				if (event.type === "session_before_branch") {
					branchEntered.resolve();
					await releaseBranch.promise;
				}
			}),
		} as unknown as ExtensionRunner;
		const currentSessionManager = await createPersistedTransitionSession(extensionRunner);
		const originalSessionId = currentSessionManager.getSessionId();
		const branchEntryId = currentSessionManager.appendMessage({
			role: "user",
			content: "branch from A",
			timestamp: Date.now(),
		});
		const target = await createTransitionTargetSession("target session B");

		const branch = session.branch(branchEntryId);
		await branchEntered.promise;
		const switching = session.switchSession(target.sessionFile);
		releaseBranch.resolve();

		await expect(branch).resolves.toEqual({ selectedText: "branch from A", cancelled: false });
		expect(await switching).toBe(true);
		expect(session.sessionId).toBe(target.sessionId);
		expect(emittedEvents.map(event => event.type)).toEqual([
			"session_before_branch",
			"session_branch",
			"session_before_switch",
			"session_switch",
		]);
		const branchSessionId = emittedEvents[1]!.sessionId;
		expect(branchSessionId).not.toBe(originalSessionId);
		expect(branchSessionId).not.toBe(target.sessionId);
		expect(emittedEvents[2]!.sessionId).toBe(branchSessionId);
		expect(emittedEvents[3]!.event.previousSessionId).toBe(branchSessionId);
	});

	it("emits distinct rollback-correlated IDs for concurrent cancelled resume attempts", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
		});
		const currentSessionManager = SessionManager.create(tempDir, tempDir);
		await currentSessionManager.flush();
		const previousSessionFile = currentSessionManager.getSessionFile();
		const previousSessionId = currentSessionManager.getSessionId();
		if (!previousSessionFile) throw new Error("Expected current session file");
		const targetSessionFile = path.join(tempDir, "cancelled-target.jsonl");
		const emittedEvents: Array<Record<string, unknown>> = [];
		const beforeSwitchEvents: Array<Record<string, unknown>> = [];
		const beforeSwitchGates = [Promise.withResolvers<{ cancel: true }>(), Promise.withResolvers<{ cancel: true }>()];
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session_before_switch"),
			emit: vi.fn(async (event: { type: string }) => {
				const eventRecord = event as Record<string, unknown>;
				emittedEvents.push(eventRecord);
				if (event.type === "session_before_switch") {
					beforeSwitchEvents.push(eventRecord);
					return beforeSwitchGates[beforeSwitchEvents.length - 1]!.promise;
				}
			}),
		} as unknown as ExtensionRunner;
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-switch-cancelled.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		session = new AgentSession({
			agent,
			sessionManager: currentSessionManager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models-switch-cancelled.yml")),
			extensionRunner,
		});

		const firstAttempt = session.switchSession(targetSessionFile);
		const secondAttempt = session.switchSession(targetSessionFile);
		await waitFor(() => beforeSwitchEvents.length === 1);
		beforeSwitchGates[0]!.resolve({ cancel: true });
		expect(await firstAttempt).toBe(false);
		await waitFor(() => beforeSwitchEvents.length === 2);

		const switchAttemptIds = beforeSwitchEvents.map(event => event.switchAttemptId);
		expect(switchAttemptIds.every(id => typeof id === "string")).toBe(true);
		expect(new Set(switchAttemptIds).size).toBe(2);

		beforeSwitchGates[1]!.resolve({ cancel: true });
		expect(await secondAttempt).toBe(false);
		expect(session.sessionFile).toBe(previousSessionFile);

		const rollbackEvents = emittedEvents.filter(event => event.type === "session_switch_rollback");
		expect(rollbackEvents).toHaveLength(2);
		for (const switchAttemptId of switchAttemptIds) {
			expect(rollbackEvents).toContainEqual({
				type: "session_switch_rollback",
				reason: "resume",
				targetSessionFile,
				outcome: "cancelled",
				previousSessionFile,
				previousSessionId,
				switchAttemptId,
			});
		}
	});

	it("emits session_switch_rollback after restoring the current session from a target load error", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const originalTimestamp = Date.now();
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [{ role: "user", content: "current session", timestamp: originalTimestamp }],
			},
		});
		const currentSessionManager = SessionManager.create(tempDir, tempDir);
		currentSessionManager.appendMessage({ role: "user", content: "current session", timestamp: originalTimestamp });
		await currentSessionManager.flush();
		const previousSessionFile = currentSessionManager.getSessionFile();
		const previousSessionId = currentSessionManager.getSessionId();
		if (!previousSessionFile) throw new Error("Expected current session file");
		const targetSessionManager = SessionManager.create(tempDir, tempDir);
		targetSessionManager.appendMessage({ role: "user", content: "target session", timestamp: Date.now() });
		await targetSessionManager.flush();
		const targetSessionFile = targetSessionManager.getSessionFile();
		await targetSessionManager.close();
		if (!targetSessionFile) throw new Error("Expected target session file");
		const emittedEvents: Array<Record<string, unknown>> = [];
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session_before_switch"),
			emit: vi.fn(async (event: { type: string }) => {
				emittedEvents.push(event);
				if (event.type === "session_switch_rollback") throw new Error("rollback event failed");
			}),
		} as unknown as ExtensionRunner;
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-switch-error.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		session = new AgentSession({
			agent,
			sessionManager: currentSessionManager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models-switch-error.yml")),
			extensionRunner,
		});
		const targetLoadError = new Error("target load failed");
		const setSessionFile = currentSessionManager.setSessionFile.bind(currentSessionManager);
		vi.spyOn(currentSessionManager, "setSessionFile").mockImplementation(async sessionFile => {
			await setSessionFile(sessionFile);
			throw targetLoadError;
		});

		let caughtError: unknown;
		try {
			await session.switchSession(targetSessionFile);
		} catch (error) {
			caughtError = error;
		}

		expect(caughtError).toBe(targetLoadError);
		expect(session.sessionFile).toBe(previousSessionFile);
		expect(session.messages).toHaveLength(1);
		expect(session.messages[0]).toMatchObject({ role: "user", content: "current session" });
		expect(emittedEvents).toHaveLength(2);
		const beforeSwitchEvent = emittedEvents[0]!;
		const rollbackEvent = emittedEvents[1]!;
		expect(beforeSwitchEvent).toMatchObject({ type: "session_before_switch", reason: "resume", targetSessionFile });
		expect(beforeSwitchEvent.switchAttemptId).toEqual(expect.any(String));
		expect(rollbackEvent).toMatchObject({
			type: "session_switch_rollback",
			reason: "resume",
			targetSessionFile,
			outcome: "error",
			previousSessionFile,
			previousSessionId,
			switchAttemptId: beforeSwitchEvent.switchAttemptId,
		});
	});

	it("serializes a late failed resume before a queued different target commits", async () => {
		const emittedEvents: Array<Record<string, unknown>> = [];
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session_before_switch"),
			emit: vi.fn(async (event: { type: string }) => {
				emittedEvents.push(event as Record<string, unknown>);
			}),
		} as unknown as ExtensionRunner;
		const currentSessionManager = await createPersistedTransitionSession(extensionRunner);
		const previousSessionFile = currentSessionManager.getSessionFile();
		const previousSessionId = currentSessionManager.getSessionId();
		if (!previousSessionFile) throw new Error("Expected current session file");
		const failedTarget = await createTransitionTargetSession("failed target");
		const committedTarget = await createTransitionTargetSession("committed target");
		const targetLoadStarted = Promise.withResolvers<void>();
		const targetLoadGate = Promise.withResolvers<void>();
		const targetLoadError = new Error("late target load failure");
		const setSessionFile = currentSessionManager.setSessionFile.bind(currentSessionManager);
		vi.spyOn(currentSessionManager, "setSessionFile").mockImplementation(async sessionFile => {
			await setSessionFile(sessionFile);
			if (sessionFile === failedTarget.sessionFile) {
				targetLoadStarted.resolve();
				await targetLoadGate.promise;
				throw targetLoadError;
			}
		});

		const failedResume = session.switchSession(failedTarget.sessionFile);
		await targetLoadStarted.promise;
		const committedResume = session.switchSession(committedTarget.sessionFile);
		targetLoadGate.resolve();

		await expect(failedResume).rejects.toBe(targetLoadError);
		await expect(committedResume).resolves.toBe(true);
		expect(session.sessionFile).toBe(committedTarget.sessionFile);
		expect(session.sessionId).toBe(committedTarget.sessionId);
		expect(session.messages).toHaveLength(1);
		expect(session.messages[0]).toMatchObject({ role: "user", content: "committed target" });
		expect(emittedEvents.map(event => event.type)).toEqual([
			"session_before_switch",
			"session_switch_rollback",
			"session_before_switch",
			"session_switch",
		]);
		expect(emittedEvents[1]).toMatchObject({
			type: "session_switch_rollback",
			reason: "resume",
			targetSessionFile: failedTarget.sessionFile,
			outcome: "error",
			previousSessionFile,
			previousSessionId,
		});
		expect(emittedEvents[3]).toMatchObject({
			type: "session_switch",
			reason: "resume",
			previousSessionFile,
			previousSessionId,
		});
	});

	it("serializes successful resumes so each lifecycle event names its actual predecessor", async () => {
		const emittedEvents: Array<Record<string, unknown>> = [];
		const firstBeforeSwitch = Promise.withResolvers<void>();
		const releaseFirstBeforeSwitch = Promise.withResolvers<void>();
		let firstTargetSessionFile: string | undefined;
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session_before_switch"),
			emit: vi.fn(async (event: { type: string }) => {
				const eventRecord = event as Record<string, unknown>;
				emittedEvents.push(eventRecord);
				if (event.type === "session_before_switch" && eventRecord.targetSessionFile === firstTargetSessionFile) {
					firstBeforeSwitch.resolve();
					await releaseFirstBeforeSwitch.promise;
				}
			}),
		} as unknown as ExtensionRunner;
		const currentSessionManager = await createPersistedTransitionSession(extensionRunner);
		const previousSessionFile = currentSessionManager.getSessionFile();
		const previousSessionId = currentSessionManager.getSessionId();
		if (!previousSessionFile) throw new Error("Expected current session file");
		const firstTarget = await createTransitionTargetSession("first target");
		const secondTarget = await createTransitionTargetSession("second target");
		firstTargetSessionFile = firstTarget.sessionFile;

		const firstResume = session.switchSession(firstTarget.sessionFile);
		await firstBeforeSwitch.promise;
		const secondResume = session.switchSession(secondTarget.sessionFile);
		releaseFirstBeforeSwitch.resolve();

		await expect(firstResume).resolves.toBe(true);
		await expect(secondResume).resolves.toBe(true);
		expect(session.sessionFile).toBe(secondTarget.sessionFile);
		expect(session.sessionId).toBe(secondTarget.sessionId);
		expect(session.messages).toHaveLength(1);
		expect(session.messages[0]).toMatchObject({ role: "user", content: "second target" });
		const switchEvents = emittedEvents.filter(event => event.type === "session_switch");
		expect(switchEvents).toEqual([
			expect.objectContaining({
				type: "session_switch",
				reason: "resume",
				previousSessionFile,
				previousSessionId,
			}),
			expect.objectContaining({
				type: "session_switch",
				reason: "resume",
				previousSessionFile: firstTarget.sessionFile,
				previousSessionId: firstTarget.sessionId,
			}),
		]);
	});

	it("serializes an interleaved resume and new session with authoritative predecessor IDs", async () => {
		const emittedEvents: Array<Record<string, unknown>> = [];
		const resumeBeforeSwitch = Promise.withResolvers<void>();
		const releaseResumeBeforeSwitch = Promise.withResolvers<void>();
		let resumeTargetSessionFile: string | undefined;
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "session_before_switch"),
			emit: vi.fn(async (event: { type: string }) => {
				const eventRecord = event as Record<string, unknown>;
				emittedEvents.push(eventRecord);
				if (event.type === "session_before_switch" && eventRecord.targetSessionFile === resumeTargetSessionFile) {
					resumeBeforeSwitch.resolve();
					await releaseResumeBeforeSwitch.promise;
				}
			}),
		} as unknown as ExtensionRunner;
		const currentSessionManager = await createPersistedTransitionSession(extensionRunner);
		const previousSessionFile = currentSessionManager.getSessionFile();
		const previousSessionId = currentSessionManager.getSessionId();
		if (!previousSessionFile) throw new Error("Expected current session file");
		const resumeTarget = await createTransitionTargetSession("resume target");
		resumeTargetSessionFile = resumeTarget.sessionFile;

		const resume = session.switchSession(resumeTarget.sessionFile);
		await resumeBeforeSwitch.promise;
		const newSession = session.newSession();
		releaseResumeBeforeSwitch.resolve();

		await expect(resume).resolves.toBe(true);
		await expect(newSession).resolves.toBe(true);
		expect(session.sessionId).not.toBe(previousSessionId);
		expect(session.sessionId).not.toBe(resumeTarget.sessionId);
		expect(session.sessionFile).not.toBe(resumeTarget.sessionFile);
		const switchEvents = emittedEvents.filter(event => event.type === "session_switch");
		expect(switchEvents).toEqual([
			expect.objectContaining({
				type: "session_switch",
				reason: "resume",
				previousSessionFile,
				previousSessionId,
			}),
			expect.objectContaining({
				type: "session_switch",
				reason: "new",
				previousSessionFile: resumeTarget.sessionFile,
				previousSessionId: resumeTarget.sessionId,
			}),
		]);
	});

	// Regression: a subscriber that fires the next prompt synchronously from the
	// agent_end listener (the shape every wire transport ends up in — rpc-mode
	// stdout subscriber, ACP bridge, Cursor exec) must not collide with the
	// outgoing turn's still-unwinding in-flight bookkeeping. Before the wire-level
	// agent_end was deferred until #promptInFlightCount drops to 0, the
	// subscriber observed agent_end while Session.isStreaming was still true (the
	// agent's own `isStreaming` had flipped, but #promptWithMessage's finally had
	// not yet decremented the prompt-in-flight counter), and the next prompt
	// threw AgentBusyError. Surfaced as `RpcCommandError: prompt: Agent is
	// already processing` from gjc-rpc clients (robogjc triage reminder path).
	it("subscriber may prompt() synchronously from agent_end without AgentBusyError", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({ agent, sessionManager, settings, modelRegistry });

		const observedIsStreamingAtAgentEnd: boolean[] = [];
		const reentrantPromptResults: Array<"resolved" | { error: string }> = [];
		let reentrantPrompted = false;

		session.subscribe(event => {
			if (event.type !== "agent_end") return;
			observedIsStreamingAtAgentEnd.push(session.isStreaming);
			if (reentrantPrompted) return;
			reentrantPrompted = true;
			void session
				.prompt("Second message")
				.then(() => reentrantPromptResults.push("resolved"))
				.catch((err: Error) => reentrantPromptResults.push({ error: err.message }));
		});

		await session.prompt("First message");
		await waitFor(() => reentrantPromptResults.length > 0, 2000);
		await session.waitForIdle();

		expect(observedIsStreamingAtAgentEnd).not.toContain(true);
		expect(reentrantPromptResults).toEqual(["resolved"]);
	});

	it("queues idle ACP client-triggered custom messages instead of starting an ownerless turn", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
			},
			convertToLlm,
			streamFn: mock.stream,
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-acp-idle.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models-acp-idle.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});
		session.setClientBridge({
			capabilities: {},
			deferAgentInitiatedTurns: true,
		});

		await session.prompt("First message");
		expect(session.isStreaming).toBe(false);
		const callsAfterFirstPrompt = mock.calls.length;

		await session.sendCustomMessage(
			{
				customType: "async-result",
				content: "Background result",
				display: true,
				attribution: "agent",
			},
			{ deliverAs: "followUp", triggerTurn: true },
		);

		expect(mock.calls).toHaveLength(callsAfterFirstPrompt);
		expect(session.isStreaming).toBe(false);

		await session.prompt("Next user prompt");
		await session.dispose();
		session = undefined as unknown as AgentSession;
		expect(mock.calls).toHaveLength(callsAfterFirstPrompt + 1);
		expect(
			mock.calls.at(-1)?.context.messages.some(message => {
				if (typeof message.content === "string") {
					return message.content.includes("Background result");
				}

				return message.content.some(
					content => content.type === "text" && content.text.includes("Background result"),
				);
			}),
		).toBe(true);
	});

	it("runs drained ACP async completions as owned follow-up turns despite deferred client turns", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
			},
			convertToLlm,
			streamFn: mock.stream,
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-acp-async.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models-acp-async.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		const ownerId = "acp-session-a";
		const deliveryGate = Promise.withResolvers<void>();
		let deliveryStarted = false;
		const asyncJobManager = new AsyncJobManager({
			maxRunningJobs: 2,
			retentionMs: 1_000,
			onJobComplete: async () => {
				deliveryStarted = true;
				await deliveryGate.promise;
				await session.sendCustomMessage(
					{
						customType: "async-result",
						content: "Background result",
						display: true,
						attribution: "agent",
					},
					{ deliverAs: "followUp", triggerTurn: true },
				);
			},
		});
		AsyncJobManager.setInstance(asyncJobManager);

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			agentId: ownerId,
			ownedAsyncJobManager: asyncJobManager,
		});
		session.setClientBridge({
			capabilities: {},
			deferAgentInitiatedTurns: true,
		});

		await session.prompt("First message");
		expect(session.isStreaming).toBe(false);
		const callsAfterFirstPrompt = mock.calls.length;

		try {
			asyncJobManager.register("bash", "owned job", async () => "Background result", {
				id: "owned-job",
				ownerId,
			});
			await waitFor(() => deliveryStarted);

			const drainedPromise = session.drainAsyncJobDeliveriesForAcp({ timeoutMs: 1_000 });
			await waitFor(() => asyncJobManager.getDeliveryState({ ownerId }).delivering);
			deliveryGate.resolve();

			await expect(drainedPromise).resolves.toBe(true);
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(callsAfterFirstPrompt + 1);
			expect(
				mock.calls.at(-1)?.context.messages.some(message => {
					if (typeof message.content === "string") {
						return message.content.includes("Background result");
					}

					return message.content.some(
						content => content.type === "text" && content.text.includes("Background result"),
					);
				}),
			).toBe(true);
		} finally {
			deliveryGate.resolve();
		}
	});

	it("scopes ACP async job snapshots and drains to the owning session id", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-acp-scope.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models-acp-scope.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");
		const settings = Settings.isolated();
		const deliveryGate = Promise.withResolvers<void>();
		const delivered: string[] = [];
		const started = new Set<string>();
		const asyncJobManager = new AsyncJobManager({
			maxRunningJobs: 3,
			retentionMs: 1_000,
			onJobComplete: async jobId => {
				started.add(jobId);
				if (jobId === "job-a") {
					await deliveryGate.promise;
				}
				delivered.push(jobId);
			},
		});
		AsyncJobManager.setInstance(asyncJobManager);

		const agentA = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: createMockModel({ handler: () => ({ content: ["Done"] }) }).stream,
		});
		const agentB = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: createMockModel({ handler: () => ({ content: ["Done"] }) }).stream,
		});
		const sessionB = new AgentSession({
			agent: agentB,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			agentId: "acp-session-b",
		});
		session = new AgentSession({
			agent: agentA,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			agentId: "acp-session-a",
			ownedAsyncJobManager: asyncJobManager,
		});

		try {
			asyncJobManager.register("bash", "A", async () => "A", { id: "job-a", ownerId: "acp-session-a" });
			await waitFor(() => started.has("job-a"));
			asyncJobManager.register("bash", "B", async () => "B", { id: "job-b", ownerId: "acp-session-b" });
			await waitFor(() => asyncJobManager.getDeliveryState({ ownerId: "acp-session-b" }).queued > 0);

			expect(sessionB.getAsyncJobSnapshot()?.delivery.pendingJobIds).not.toContain("job-a");
			await expect(sessionB.drainAsyncJobDeliveriesForAcp({ timeoutMs: 1_000 })).resolves.toBe(true);
			expect(delivered).toEqual(["job-b"]);
		} finally {
			deliveryGate.resolve();
			await sessionB.dispose();
		}
	});
});

describe("AgentSession TTSR resume gate", () => {
	let session: AgentSession;
	let tempDir: string;
	const authStorages: AuthStorage[] = [];

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-ttsr-gate-test-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
		}
		for (const authStorage of authStorages.splice(0)) {
			authStorage.close();
		}
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true });
		}
	});

	async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await Bun.sleep(10);
		}

		throw new Error("Timed out waiting for condition");
	}
	const testRule: Rule = {
		name: "no-unwrap",
		path: "/tmp/no-unwrap.md",
		content: "Do not use .unwrap()",
		condition: ["\\.unwrap\\("],
		_source: { provider: "test", providerName: "test", path: "/tmp/no-unwrap.md", level: "project" },
	};

	function makeMsg(text: string, stopReason: "stop" | "aborted" = "stop"): AssistantMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			timestamp: Date.now(),
		};
	}

	function pushContinuationStream(stream: AssistantMessageEventStream, onComplete: () => void): void {
		queueMicrotask(() => {
			const partial = makeMsg("");
			stream.push({ type: "start", partial });
			onComplete();
			stream.push({
				type: "done",
				reason: "stop",
				message: makeMsg('Fixed: let val = result.expect("msg")'),
			});
		});
	}

	function pushAbortableTtsrStream(stream: AssistantMessageEventStream, signal: AbortSignal | undefined): void {
		queueMicrotask(() => {
			const partial = makeMsg("");
			stream.push({ type: "start", partial });
			stream.push({
				type: "text_delta",
				contentIndex: 0,
				delta: "let val = result.unwrap(",
				partial: makeMsg("let val = result.unwrap("),
			});
			if (signal) {
				signal.addEventListener(
					"abort",
					() => {
						stream.push({
							type: "error",
							reason: "aborted",
							error: makeMsg("let val = result.unwrap(", "aborted"),
						});
					},
					{ once: true },
				);
			}
		});
	}

	it("prompt() blocks until TTSR interrupt continuation completes", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		let streamCallCount = 0;
		let continuationCompleted = false;

		const ttsrManager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "once",
			repeatGap: 10,
		});
		ttsrManager.addRule(testRule);

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: (_model, _context, options) => {
				streamCallCount++;
				const stream = new AssistantMessageEventStream();
				const signal = options?.signal;

				if (streamCallCount === 1) {
					// First stream: emit text that triggers TTSR, then respond to abort
					pushAbortableTtsrStream(stream, signal);
				} else {
					// Continuation stream: complete normally after a delay
					pushContinuationStream(stream, () => {
						continuationCompleted = true;
					});
				}

				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-int.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			ttsrManager,
		});

		// prompt() must block until the TTSR continuation completes
		await session.prompt("Write some Rust code");

		// By the time prompt() returns, the continuation must have finished
		expect(continuationCompleted).toBe(true);
		expect(streamCallCount).toBeGreaterThanOrEqual(2);
		expect(session.isStreaming).toBe(false);
	});

	it("prompt() blocks until TTSR deferred continuation completes", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		let streamCallCount = 0;
		let continuationCompleted = false;

		// interruptMode: "never" -> TTSR match queues deferred injection instead of aborting
		const ttsrManager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "once",
			repeatGap: 10,
		});
		ttsrManager.addRule(testRule);

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: (_model, _context, _options) => {
				streamCallCount++;
				const stream = new AssistantMessageEventStream();

				if (streamCallCount === 1) {
					// First stream: emit matching text and complete normally
					queueMicrotask(() => {
						const partial = makeMsg("");
						stream.push({ type: "start", partial });
						stream.push({
							type: "text_delta",
							contentIndex: 0,
							delta: "let val = result.unwrap(",
							partial: makeMsg("let val = result.unwrap("),
						});
						// Complete normally (no abort) -- deferred path
						stream.push({
							type: "done",
							reason: "stop",
							message: makeMsg("let val = result.unwrap()"),
						});
					});
				} else {
					// Continuation stream after deferred TTSR injection
					pushContinuationStream(stream, () => {
						continuationCompleted = true;
					});
				}

				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-def.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			ttsrManager,
		});

		// prompt() must block until the deferred TTSR continuation completes
		await session.prompt("Write some Rust code");

		// By the time prompt() returns, the deferred continuation must have finished
		expect(continuationCompleted).toBe(true);
		expect(streamCallCount).toBeGreaterThanOrEqual(2);
		expect(session.isStreaming).toBe(false);
	});

	it("prompt() returns immediately when session is aborted during TTSR wait", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;

		const ttsrManager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "once",
			repeatGap: 10,
		});
		ttsrManager.addRule(testRule);

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: (_model, _context, options) => {
				const stream = new AssistantMessageEventStream();
				const signal = options?.signal;

				queueMicrotask(() => {
					const partial = makeMsg("");
					stream.push({ type: "start", partial });
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: "result.unwrap(",
						partial: makeMsg("result.unwrap("),
					});
					if (signal) {
						signal.addEventListener(
							"abort",
							() => {
								stream.push({
									type: "error",
									reason: "aborted",
									error: makeMsg("result.unwrap(", "aborted"),
								});
							},
							{ once: true },
						);
					}
				});

				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-abt.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			ttsrManager,
		});

		// Start prompt (will trigger TTSR and create resume gate)
		const promptPromise = session.prompt("Write some Rust code");
		await waitFor(() => session.isStreaming);

		// Abort session — prompt() should unblock
		await session.abort();
		await promptPromise;

		expect(session.isStreaming).toBe(false);
	});

	it("prompt() waits for TTSR continuation with tool calls to finish", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		let streamCallCount = 0;
		let toolExecutionFinished = false;
		let allTurnsCompleted = false;

		const ttsrManager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "once",
			repeatGap: 10,
		});
		ttsrManager.addRule(testRule);

		const mockTool: AgentTool = {
			name: "mock_edit",
			label: "Mock Edit",
			description: "A mock edit tool",
			parameters: z.object({}),
			execute: async () => {
				toolExecutionFinished = true;
				return { content: [{ type: "text" as const, text: "edit applied" }] };
			},
		};

		const toolCallContent: ToolCall = {
			type: "toolCall",
			id: "call_test_001",
			name: "mock_edit",
			arguments: {},
		};

		function makeToolCallMsg(): AssistantMessage {
			return {
				role: "assistant",
				content: [toolCallContent],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "mock",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.now(),
			};
		}

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [mockTool] },
			streamFn: (_model, _context, options) => {
				streamCallCount++;
				const stream = new AssistantMessageEventStream();
				const signal = options?.signal;

				if (streamCallCount === 1) {
					// First stream: emit text that triggers TTSR, then respond to abort
					pushAbortableTtsrStream(stream, signal);
				} else if (streamCallCount === 2) {
					// Continuation: return assistant message with a tool call
					queueMicrotask(() => {
						const msg = makeToolCallMsg();
						stream.push({ type: "start", partial: msg });
						stream.push({ type: "done", reason: "toolUse", message: msg });
					});
				} else {
					// After tool execution: return final response
					queueMicrotask(() => {
						allTurnsCompleted = true;
						const msg = makeMsg('Fixed: let val = result.expect("msg")');
						stream.push({ type: "start", partial: msg });
						stream.push({ type: "done", reason: "stop", message: msg });
					});
				}

				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-tool.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			ttsrManager,
		});

		// prompt() must block until the TTSR continuation (including tool execution) completes.
		// Before the fix, prompt() returned after the continuation's first assistant message_end,
		// while the agent was still executing tool calls in the background.
		await session.prompt("Write some Rust code");

		// By the time prompt() returns, ALL turns must have completed
		expect(toolExecutionFinished).toBe(true);
		expect(allTurnsCompleted).toBe(true);
		expect(streamCallCount).toBeGreaterThanOrEqual(3);
		expect(session.isStreaming).toBe(false);
	});
	it("interruptMode never folds tool-match reminder into the toolResult instead of driving an extra turn", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		let streamCallCount = 0;
		let toolExecuted = false;

		const ttsrManager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "once",
			repeatGap: 10,
		});
		ttsrManager.addRule(testRule);

		const mockTool: AgentTool = {
			name: "mock_edit",
			label: "Mock Edit",
			description: "A mock edit tool",
			parameters: z.object({ snippet: z.string().optional() }),
			execute: async () => {
				toolExecuted = true;
				return { content: [{ type: "text" as const, text: "edit applied" }] };
			},
		};

		const toolCallContent: ToolCall = {
			type: "toolCall",
			id: "call_never_001",
			name: "mock_edit",
			arguments: { snippet: "let val = result.unwrap()" },
		};

		const makeToolCallMsg = (): AssistantMessage => ({
			role: "assistant",
			content: [toolCallContent],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		});

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [mockTool] },
			streamFn: () => {
				streamCallCount++;
				const stream = new AssistantMessageEventStream();
				if (streamCallCount === 1) {
					// Emit a tool call whose argument delta matches the TTSR rule.
					queueMicrotask(() => {
						const partial = makeToolCallMsg();
						stream.push({ type: "start", partial });
						stream.push({ type: "toolcall_start", contentIndex: 0, partial });
						stream.push({
							type: "toolcall_delta",
							contentIndex: 0,
							delta: 'let val = result.unwrap("oops")',
							partial,
						});
						stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: toolCallContent, partial });
						stream.push({ type: "done", reason: "toolUse", message: partial });
					});
				} else {
					// Continuation after tool result; finish cleanly.
					queueMicrotask(() => {
						const done = makeMsg("ok");
						stream.push({ type: "start", partial: done });
						stream.push({ type: "done", reason: "stop", message: done });
					});
				}
				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-never-tool.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			ttsrManager,
		});

		await session.prompt("Write some Rust code");

		// Tool ran (no interrupt) and the loop didn't spawn an extra follow-up turn for injection.
		expect(toolExecuted).toBe(true);
		expect(streamCallCount).toBe(2);

		// The matched tool's result must carry the in-band reminder.
		const toolResult = agent.state.messages.find(
			(m): m is Extract<typeof m, { role: "toolResult" }> =>
				m.role === "toolResult" && m.toolCallId === toolCallContent.id,
		);
		expect(toolResult).toBeDefined();
		const text = Array.isArray(toolResult?.content)
			? toolResult.content
					.filter((c): c is { type: "text"; text: string } => c.type === "text")
					.map(c => c.text)
					.join("\n")
			: "";
		expect(text).toContain("<system-reminder");
		expect(text).toContain('rule="no-unwrap"');
		expect(text).toContain("Do not use .unwrap()");
		expect(text.indexOf("<system-reminder")).toBeLessThan(text.indexOf("edit applied"));
	});

	it("interruptMode never deduplicates the reminder across sibling tool calls in one batch", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		let streamCallCount = 0;
		let executedCount = 0;

		const ttsrManager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "once",
			repeatGap: 10,
		});
		ttsrManager.addRule(testRule);

		const mockTool: AgentTool = {
			name: "mock_edit",
			label: "Mock Edit",
			description: "A mock edit tool",
			parameters: z.object({ snippet: z.string().optional() }),
			execute: async () => {
				executedCount++;
				return { content: [{ type: "text" as const, text: "edit applied" }] };
			},
		};

		const toolCallA: ToolCall = {
			type: "toolCall",
			id: "call_dup_A",
			name: "mock_edit",
			arguments: { snippet: "a.unwrap()" },
		};
		const toolCallB: ToolCall = {
			type: "toolCall",
			id: "call_dup_B",
			name: "mock_edit",
			arguments: { snippet: "b.unwrap()" },
		};
		const toolCallC: ToolCall = {
			type: "toolCall",
			id: "call_dup_C",
			name: "mock_edit",
			arguments: { snippet: "c.unwrap()" },
		};

		const makeBatchMsg = (): AssistantMessage => ({
			role: "assistant",
			content: [toolCallA, toolCallB, toolCallC],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		});

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [mockTool] },
			streamFn: () => {
				streamCallCount++;
				const stream = new AssistantMessageEventStream();
				if (streamCallCount === 1) {
					queueMicrotask(() => {
						const partial = makeBatchMsg();
						stream.push({ type: "start", partial });
						const calls: ToolCall[] = [toolCallA, toolCallB, toolCallC];
						for (let i = 0; i < calls.length; i++) {
							const call = calls[i]!;
							stream.push({ type: "toolcall_start", contentIndex: i, partial });
							stream.push({
								type: "toolcall_delta",
								contentIndex: i,
								delta: `let val = result.unwrap("oops-${call.id}")`,
								partial,
							});
							stream.push({ type: "toolcall_end", contentIndex: i, toolCall: call, partial });
						}
						stream.push({ type: "done", reason: "toolUse", message: partial });
					});
				} else {
					queueMicrotask(() => {
						const done = makeMsg("ok");
						stream.push({ type: "start", partial: done });
						stream.push({ type: "done", reason: "stop", message: done });
					});
				}
				return stream;
			},
		});

		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated();
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-dup.db"));
		authStorages.push(authStorage);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
		authStorage.setRuntimeApiKey("anthropic", "test-key");

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			ttsrManager,
		});

		await session.prompt("Write some Rust code");

		expect(executedCount).toBe(3);
		const toolResults = agent.state.messages.filter(
			(m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult",
		);
		expect(toolResults).toHaveLength(3);
		const withReminder = toolResults.filter(r =>
			Array.isArray(r.content)
				? r.content.some(c => c.type === "text" && c.text.includes("<system-reminder"))
				: false,
		);
		expect(withReminder).toHaveLength(1);
	});

	it("prompt() waits for context-promotion continuation to finish", async () => {
		const authStorage = await AuthStorage.create(path.join(tempDir, "testauth-promo.db"));
		authStorages.push(authStorage);
		authStorage.setRuntimeApiKey("openai-codex", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));

		const sparkModel = modelRegistry.find("openai-codex", "gpt-5.3-codex-spark");
		const codexModel = modelRegistry.find("openai-codex", "gpt-5.5");
		if (!sparkModel || !codexModel) {
			throw new Error("Expected codex spark and codex models to exist");
		}

		let streamCallCount = 0;
		let continuationCompleted = false;

		const makeOverflowMessage = (): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: sparkModel.api,
			provider: sparkModel.provider,
			model: sparkModel.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "context_length_exceeded: Your input exceeds the context window of this model.",
			timestamp: Date.now(),
		});

		const makeSuccessMessage = (): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text: "Recovered after promotion" }],
			api: codexModel.api,
			provider: codexModel.provider,
			model: codexModel.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});

		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: sparkModel, systemPrompt: ["Test"], tools: [] },
			streamFn: () => {
				streamCallCount++;
				const stream = new AssistantMessageEventStream();
				if (streamCallCount === 1) {
					queueMicrotask(() => {
						const message = makeOverflowMessage();
						stream.push({ type: "start", partial: message });
						stream.push({ type: "error", reason: "error", error: message });
					});
				} else {
					queueMicrotask(() => {
						continuationCompleted = true;
						const message = makeSuccessMessage();
						stream.push({ type: "start", partial: message });
						stream.push({ type: "done", reason: "stop", message });
					});
				}
				return stream;
			},
		});

		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "contextPromotion.enabled": true }),
			modelRegistry,
		});

		await session.prompt("Handle overflow");

		expect(continuationCompleted).toBe(true);
		expect(streamCallCount).toBeGreaterThanOrEqual(2);
		expect(session.model?.id).toBe(codexModel.id);
		expect(session.isStreaming).toBe(false);
	});
});
