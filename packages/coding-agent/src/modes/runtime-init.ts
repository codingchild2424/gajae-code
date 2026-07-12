/**
 * Shared extension runtime wiring for print and RPC modes.
 *
 * Both modes initialize the extension runner with the same action handlers
 * that delegate to the {@link AgentSession}. Only error reporting, shutdown
 * behavior, and UI context differ between callers — those stay as
 * caller-supplied hooks.
 */
import { runExtensionCompact, runExtensionSetModel } from "../extensibility/extensions/compact-handler";
import { getSessionSlashCommands } from "../extensibility/extensions/get-commands-handler";
import type { ExtensionError, ExtensionUIContext } from "../extensibility/extensions/types";
import type { AgentSession } from "../session/agent-session";

/** Action name for an extension-originated send failure. */
export type ExtensionSendAction = "extension_send" | "extension_send_user";

export interface InitializeExtensionsOptions {
	/** Reports an error thrown by an extension-initiated send. */
	reportSendError: (action: ExtensionSendAction, error: Error) => void;
	/** Reports a runtime error surfaced through {@link ExtensionRunner.onError}. */
	reportRuntimeError: (error: ExtensionError) => void;
	/** Optional shutdown hook (rpc mode signals its loop; print mode is a no-op). */
	onShutdown?: () => void;
	/** Optional UI context (rpc supplies one; print runs headless). */
	uiContext?: ExtensionUIContext;
}

/**
 * Initialize the session's extension runner with the standard action set
 * shared by non-interactive modes, then emit `session_start`.
 *
 * No-op when the session was constructed without an extension runner.
 */
export async function initializeExtensions(session: AgentSession, options: InitializeExtensionsOptions): Promise<void> {
	const runner = session.extensionRunner;
	if (!runner) return;

	const { reportSendError, reportRuntimeError, onShutdown, uiContext } = options;
	const shutdown = onShutdown ?? (() => {});

	runner.initialize(
		// ExtensionActions
		{
			sendMessage: (message, sendOptions) => {
				session.runExtensionRuntimeAction(() =>
					session.sendCustomMessage(message, sendOptions).catch(e => {
						reportSendError("extension_send", e instanceof Error ? e : new Error(String(e)));
					}),
				);
			},
			sendUserMessage: (content, sendOptions) => {
				session.runExtensionRuntimeAction(() =>
					session.sendUserMessage(content, sendOptions).catch(e => {
						reportSendError("extension_send_user", e instanceof Error ? e : new Error(String(e)));
					}),
				);
			},
			appendEntry: (customType, data) => {
				session.runExtensionRuntimeAction(() => session.sessionManager.appendCustomEntry(customType, data));
			},
			setLabel: (targetId, label) => {
				session.runExtensionRuntimeAction(() => session.sessionManager.appendLabelChange(targetId, label));
			},
			getActiveTools: () => session.getActiveToolNames(),
			getAllTools: () => session.getAllToolNames(),
			setActiveTools: toolNames => session.runExtensionRuntimeAction(() => session.setActiveToolsByName(toolNames)),
			getCommands: () => getSessionSlashCommands(session),
			setModel: model => session.runExtensionRuntimeAction(() => runExtensionSetModel(session, model)),
			getThinkingLevel: () => session.thinkingLevel,
			setThinkingLevel: (level, persist) => {
				session.runExtensionRuntimeAction(() => session.setThinkingLevel(level, persist));
			},
			getThinkingVisibility: () => session.getThinkingVisibility(),
			setThinkingVisibility: (visibility, persist) => {
				session.runExtensionRuntimeAction(() => session.setThinkingVisibility(visibility, persist));
			},
			cycleThinkingLevel: () => session.runExtensionRuntimeAction(() => session.cycleThinkingLevel()),
			cycleThinkingLevelForControl: () =>
				session.runExtensionRuntimeAction(() => session.cycleThinkingLevelForControl()),
			setThinkingLevelForControl: (level, persist) =>
				session.runExtensionRuntimeAction(() => session.setThinkingLevelForControl(level, persist)),
			setThinkingVisibilityForControl: (visibility, persist) =>
				session.runExtensionRuntimeAction(() => session.setThinkingVisibilityForControl(visibility, persist)),
			setModelTemporaryForControl: (model, expectedSessionId) =>
				session.runExtensionRuntimeAction(() => session.setModelTemporaryForControl(model, expectedSessionId)),
			fetchUsageReportsForControl: () => session.fetchUsageReportsForControl(),
			getThinkingScopeForControl: () => session.getThinkingScopeForControl(),
			getSessionName: () => session.sessionManager.getSessionName(),
			setSessionName: async name => {
				await session.runExtensionRuntimeAction(() => session.sessionManager.setSessionName(name, "user"));
			},
		},
		// ExtensionContextActions
		{
			getModel: () => session.model,
			isIdle: () => !session.isStreaming,
			abort: () => session.runExtensionRuntimeAction(() => session.abort()),
			hasPendingMessages: () => session.queuedMessageCount > 0,
			shutdown: () => {
				session.runExtensionRuntimeAction(shutdown);
			},
			getContextUsage: () => session.getContextUsage(),
			getSystemPrompt: () => session.systemPrompt,
			getWorkflowGate: () => session.getWorkflowGateEmitter(),
			compact: instructionsOrOptions =>
				session.runExtensionRuntimeAction(() => runExtensionCompact(session, instructionsOrOptions)),
		},
		// ExtensionCommandContextActions — commands invokable via prompt("/command")
		{
			getContextUsage: () => session.getContextUsage(),
			waitForIdle: () => session.agent.waitForIdle(),
			newSession: newOptions =>
				session.runExtensionRuntimeAction(async () => {
					const success = await session.newSession({ parentSession: newOptions?.parentSession });
					if (success && newOptions?.setup) {
						await newOptions.setup(session.sessionManager);
					}
					return { cancelled: !success };
				}),
			branch: entryId =>
				session.runExtensionRuntimeAction(async () => {
					const result = await session.branch(entryId);
					return { cancelled: result.cancelled };
				}),
			navigateTree: (targetId, navOptions) =>
				session.runExtensionRuntimeAction(async () => {
					const result = await session.navigateTree(targetId, { summarize: navOptions?.summarize });
					return { cancelled: result.cancelled };
				}),
			switchSession: sessionPath =>
				session.runExtensionRuntimeAction(async () => {
					const success = await session.switchSession(sessionPath);
					return { cancelled: !success };
				}),
			reload: () => session.runExtensionRuntimeAction(() => session.reload()),
			compact: instructionsOrOptions =>
				session.runExtensionRuntimeAction(() => runExtensionCompact(session, instructionsOrOptions)),
		},
		uiContext,
	);

	runner.onError(reportRuntimeError);
	await session.emitExtensionLifecycleEvent(() => runner.emit({ type: "session_start" }));
}
