import { describe, expect, it } from "bun:test";
import { SessionManager, type ThinkingLevelChangeEntry } from "@gajae-code/coding-agent/session/session-manager";
import {
	MemorySessionStorage,
	type SessionStorageWriter,
	type SessionStorageWriterCloseState,
	type SessionStorageWriterOpenOptions,
} from "@gajae-code/coding-agent/session/session-storage";

function userMessage(content: string) {
	return { role: "user" as const, content, timestamp: 1 };
}

function reasoningEntries(session: SessionManager): ThinkingLevelChangeEntry[] {
	return session
		.getEntries()
		.filter((entry): entry is ThinkingLevelChangeEntry => entry.type === "thinking_level_change");
}

class PauseCloseStorage extends MemorySessionStorage {
	#pauseClose = false;
	#closeStarted = Promise.withResolvers<void>();
	#closeGate = Promise.withResolvers<void>();

	pauseNextAppendClose(): Promise<void> {
		this.#pauseClose = true;
		this.#closeStarted = Promise.withResolvers<void>();
		this.#closeGate = Promise.withResolvers<void>();
		return this.#closeStarted.promise;
	}

	releaseClose(): void {
		this.#pauseClose = false;
		this.#closeGate.resolve();
	}

	override openWriter(path: string, options?: SessionStorageWriterOpenOptions): SessionStorageWriter {
		const writer = super.openWriter(path, options);
		const isAppendWriter = (options?.flags ?? "a") === "a";
		return {
			writeLine: line => writer.writeLine(line),
			writeLineSync: line => writer.writeLineSync(line),
			flush: () => writer.flush(),
			fsync: () => writer.fsync(),
			close: async () => {
				if (isAppendWriter && this.#pauseClose) {
					this.#closeStarted.resolve();
					await this.#closeGate.promise;
				}
				await writer.close();
			},
			closeSync: () => writer.closeSync(),
			getError: () => writer.getError(),
			getCloseState: () => writer.getCloseState(),
			getCloseError: () => writer.getCloseError(),
		};
	}
}

class PauseFlushStorage extends MemorySessionStorage {
	#pauseFlush = false;
	#flushStarted = Promise.withResolvers<void>();
	#flushGate = Promise.withResolvers<void>();

	pauseNextFlush(): Promise<void> {
		this.#pauseFlush = true;
		this.#flushStarted = Promise.withResolvers<void>();
		this.#flushGate = Promise.withResolvers<void>();
		return this.#flushStarted.promise;
	}

	releaseFlush(): void {
		this.#pauseFlush = false;
		this.#flushGate.resolve();
	}

	override openWriter(path: string, options?: SessionStorageWriterOpenOptions): SessionStorageWriter {
		const writer = super.openWriter(path, options);
		return {
			writeLine: line => writer.writeLine(line),
			writeLineSync: line => writer.writeLineSync(line),
			flush: async () => {
				if (this.#pauseFlush) {
					this.#flushStarted.resolve();
					await this.#flushGate.promise;
				}
				await writer.flush();
			},
			fsync: () => writer.fsync(),
			close: () => writer.close(),
			closeSync: () => writer.closeSync(),
			getError: () => writer.getError(),
			getCloseState: () => writer.getCloseState(),
			getCloseError: () => writer.getCloseError(),
		};
	}
}

class CloseFaultStorage extends MemorySessionStorage {
	mode: "none" | "retryable" | "unknown" = "none";

	override openWriter(path: string, options?: SessionStorageWriterOpenOptions): SessionStorageWriter {
		const writer = super.openWriter(path, options);
		const isAppendWriter = (options?.flags ?? "a") === "a";
		let forcedState: SessionStorageWriterCloseState | undefined;
		let forcedError: Error | undefined;
		return {
			writeLine: line => writer.writeLine(line),
			writeLineSync: line => writer.writeLineSync(line),
			flush: () => writer.flush(),
			fsync: () => writer.fsync(),
			close: async () => {
				if (isAppendWriter && this.mode === "retryable") {
					forcedState = "close_failed_retryable";
					forcedError = new Error("certified retryable close failure");
					throw forcedError;
				}
				if (isAppendWriter && this.mode === "unknown") {
					forcedState = "close_unknown";
					forcedError = new Error("dispatched close outcome unknown");
					throw forcedError;
				}
				forcedState = undefined;
				forcedError = undefined;
				await writer.close();
			},
			closeSync: () => writer.closeSync(),
			getError: () => forcedError ?? writer.getError(),
			getCloseState: () => forcedState ?? writer.getCloseState(),
			getCloseError: () => forcedError ?? writer.getCloseError(),
		};
	}
}

class ReplaceFailureStorage extends MemorySessionStorage {
	failReplace = false;

	override renameSync(source: string, target: string): void {
		if (this.failReplace && source.includes(".tmp") && target.endsWith(".jsonl")) {
			throw new Error("replace failed");
		}
		super.renameSync(source, target);
	}
}

class TempRewriteFailureStorage extends MemorySessionStorage {
	mode: "none" | "open" | "write" | "close" = "none";

	override openWriter(path: string, options?: SessionStorageWriterOpenOptions): SessionStorageWriter {
		if ((options?.flags ?? "a") === "w" && this.mode === "open") {
			throw new Error("temp open failed");
		}
		const writer = super.openWriter(path, options);
		const isTempWriter = (options?.flags ?? "a") === "w";
		return {
			writeLine: line => writer.writeLine(line),
			writeLineSync: line => {
				if (isTempWriter && this.mode === "write") throw new Error("temp write failed");
				writer.writeLineSync(line);
			},
			flush: () => writer.flush(),
			fsync: () => writer.fsync(),
			close: () => writer.close(),
			closeSync: () => {
				if (isTempWriter && this.mode === "close") throw new Error("temp close failed");
				writer.closeSync();
			},
			getError: () => writer.getError(),
			getCloseState: () => writer.getCloseState(),
			getCloseError: () => writer.getCloseError(),
		};
	}
}

class FsCodeError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

class EpermReplaceStorage extends MemorySessionStorage {
	useEpermFallback = false;
	backupRemoved = false;

	override renameSync(source: string, target: string): void {
		if (this.useEpermFallback && source.includes(".tmp") && target.endsWith(".jsonl")) {
			this.useEpermFallback = false;
			throw new FsCodeError("EPERM", "replace needs backup fallback");
		}
		super.renameSync(source, target);
	}

	override unlinkSync(path: string): void {
		if (path.endsWith(".bak")) this.backupRemoved = true;
		super.unlinkSync(path);
	}
}

class RestoreUnknownStorage extends MemorySessionStorage {
	failReplacement = false;

	override renameSync(source: string, target: string): void {
		if (!this.failReplacement) {
			super.renameSync(source, target);
			return;
		}
		if (source.includes(".tmp") && target.endsWith(".jsonl")) {
			throw new FsCodeError("EPERM", "replacement failed");
		}
		if (source.endsWith(".bak") && target.endsWith(".jsonl")) {
			throw new Error("backup restore failed");
		}
		super.renameSync(source, target);
	}
}

describe("SessionManager appendReasoningStateAtomic", () => {
	it("includes an append that arrives while writer close is pending and survives reopen", async () => {
		const storage = new PauseCloseStorage();
		const session = SessionManager.create("/cwd", "/sessions", storage);
		await session.ensureOnDisk();
		session.appendMessage(userMessage("before close"));
		const closeStarted = storage.pauseNextAppendClose();
		const commit = session.appendReasoningStateAtomic({
			requestedThinkingLevel: "high",
			effectiveThinkingLevel: "high",
			hideThinkingBlock: true,
		});
		await closeStarted;
		session.appendMessage(userMessage("during close"));
		storage.releaseClose();

		await expect(commit).resolves.toMatchObject({ kind: "committed" });
		expect(session.getEntries().filter(entry => entry.type === "message")).toHaveLength(2);
		expect(reasoningEntries(session)).toMatchObject([
			{ requestedThinkingLevel: "high", thinkingLevel: "high", hideThinkingBlock: true },
		]);

		const sessionFile = session.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		const reopened = await SessionManager.open(sessionFile, "/sessions", storage);
		expect(reopened.getEntries().filter(entry => entry.type === "message")).toHaveLength(2);
		expect(reasoningEntries(reopened)).toMatchObject([
			{ requestedThinkingLevel: "high", thinkingLevel: "high", hideThinkingBlock: true },
		]);
	});

	it("retries synchronous preparation when a reentrant resident read advances the revision", async () => {
		const storage = new MemorySessionStorage();
		const session = SessionManager.create("/cwd", "/sessions", storage);
		const payload: Record<string, unknown> = {};
		let reads = 0;
		let reentered = false;
		Object.defineProperty(payload, "trigger", {
			enumerable: true,
			get(): string {
				reads++;
				if (reads === 5) {
					reentered = true;
					session.appendMessage(userMessage("reentrant append"));
				}
				return "safe";
			},
		});
		session.appendCustomEntry("revision-fence", payload);

		await expect(
			session.appendReasoningStateAtomic({ requestedThinkingLevel: "inherit", effectiveThinkingLevel: "medium" }),
		).resolves.toMatchObject({ kind: "committed" });

		expect(reentered).toBe(true);
		expect(session.getEntries().filter(entry => entry.type === "message")).toHaveLength(1);
		expect(reasoningEntries(session)).toMatchObject([{ requestedThinkingLevel: "inherit", thinkingLevel: "medium" }]);
	});

	it("retries synchronous preparation when a reentrant read resets the leaf", async () => {
		const storage = new MemorySessionStorage();
		const session = SessionManager.create("/cwd", "/sessions", storage);
		const payload: Record<string, unknown> = {};
		let reads = 0;
		let reset = false;
		Object.defineProperty(payload, "trigger", {
			enumerable: true,
			get(): string {
				reads++;
				if (reads === 5) {
					reset = true;
					session.resetLeaf();
				}
				return "safe";
			},
		});
		session.appendCustomEntry("leaf-fence", payload);

		await expect(
			session.appendReasoningStateAtomic({ requestedThinkingLevel: "inherit", effectiveThinkingLevel: "medium" }),
		).resolves.toMatchObject({ kind: "committed" });

		expect(reset).toBe(true);
		expect(reasoningEntries(session)).toMatchObject([
			{ parentId: null, requestedThinkingLevel: "inherit", thinkingLevel: "medium" },
		]);
	});

	it("waits behind existing queued persistence and preserves later normal persistence", async () => {
		const storage = new PauseFlushStorage();
		const session = SessionManager.create("/cwd", "/sessions", storage);
		await session.ensureOnDisk();
		session.appendMessage(userMessage("before queued flush"));
		const flushStarted = storage.pauseNextFlush();
		const pendingFlush = session.flush();
		await flushStarted;
		const commit = session.appendReasoningStateAtomic({
			requestedThinkingLevel: "low",
			effectiveThinkingLevel: "low",
		});
		let settled = false;
		void commit.then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		storage.releaseFlush();
		await pendingFlush;
		await expect(commit).resolves.toMatchObject({ kind: "committed" });

		session.appendMessage(userMessage("after commit"));
		await session.flush();
		const sessionFile = session.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		const reopened = await SessionManager.open(sessionFile, "/sessions", storage);
		expect(reopened.getEntries().filter(entry => entry.type === "message")).toHaveLength(2);
		expect(reasoningEntries(reopened)).toMatchObject([{ requestedThinkingLevel: "low", thinkingLevel: "low" }]);
	});

	it("maps retryable and unknown writer closes without publishing resident reasoning", async () => {
		const retryStorage = new CloseFaultStorage();
		const retrySession = SessionManager.create("/cwd", "/sessions", retryStorage);
		await retrySession.ensureOnDisk();
		retrySession.appendMessage(userMessage("retryable close"));
		retryStorage.mode = "retryable";
		await expect(
			retrySession.appendReasoningStateAtomic({ requestedThinkingLevel: "high", effectiveThinkingLevel: "high" }),
		).resolves.toEqual({ kind: "not_committed", reason: "close_retryable" });
		expect(reasoningEntries(retrySession)).toHaveLength(0);
		retryStorage.mode = "none";
		await expect(
			retrySession.appendReasoningStateAtomic({ requestedThinkingLevel: "high", effectiveThinkingLevel: "high" }),
		).resolves.toMatchObject({ kind: "committed" });

		const unknownStorage = new CloseFaultStorage();
		const unknownSession = SessionManager.create("/cwd", "/sessions", unknownStorage);
		await unknownSession.ensureOnDisk();
		unknownSession.appendMessage(userMessage("unknown close"));
		unknownStorage.mode = "unknown";
		await expect(
			unknownSession.appendReasoningStateAtomic({ requestedThinkingLevel: "high", effectiveThinkingLevel: "high" }),
		).resolves.toEqual({ kind: "durability_uncertain", reason: "close_unknown" });
		expect(reasoningEntries(unknownSession)).toHaveLength(0);
		await expect(
			unknownSession.appendReasoningStateAtomic({ requestedThinkingLevel: "low", effectiveThinkingLevel: "low" }),
		).resolves.toEqual({ kind: "durability_uncertain", reason: "close_unknown" });
	});

	it("maps synchronous preparation and replacement failures without resident publication", async () => {
		const prepareStorage = new MemorySessionStorage();
		const prepareSession = SessionManager.create("/cwd", "/sessions", prepareStorage);
		const payload: Record<string, unknown> = {};
		let reads = 0;
		Object.defineProperty(payload, "trigger", {
			enumerable: true,
			get(): string {
				reads++;
				if (reads === 3) throw new Error("preparation failure");
				return "safe";
			},
		});
		prepareSession.appendCustomEntry("preparation-failure", payload);
		await expect(
			prepareSession.appendReasoningStateAtomic({
				requestedThinkingLevel: "medium",
				effectiveThinkingLevel: "medium",
			}),
		).resolves.toEqual({ kind: "not_committed", reason: "prepare" });
		expect(reasoningEntries(prepareSession)).toHaveLength(0);

		const replaceStorage = new ReplaceFailureStorage();
		const replaceSession = SessionManager.create("/cwd", "/sessions", replaceStorage);
		await replaceSession.ensureOnDisk();
		replaceStorage.failReplace = true;
		await expect(
			replaceSession.appendReasoningStateAtomic({
				requestedThinkingLevel: "medium",
				effectiveThinkingLevel: "medium",
			}),
		).resolves.toEqual({ kind: "not_committed", reason: "replace" });
		expect(reasoningEntries(replaceSession)).toHaveLength(0);

		for (const mode of ["open", "write", "close"] as const) {
			const tempStorage = new TempRewriteFailureStorage();
			const tempSession = SessionManager.create("/cwd", "/sessions", tempStorage);
			await tempSession.ensureOnDisk();
			tempStorage.mode = mode;
			await expect(
				tempSession.appendReasoningStateAtomic({
					requestedThinkingLevel: "medium",
					effectiveThinkingLevel: "medium",
				}),
			).resolves.toEqual({ kind: "not_committed", reason: "replace" });
			expect(reasoningEntries(tempSession)).toHaveLength(0);
		}
	});

	it("uses the established EPERM backup path and quarantines an uncertified backup restore", async () => {
		const epermStorage = new EpermReplaceStorage();
		const epermSession = SessionManager.create("/cwd", "/sessions", epermStorage);
		await epermSession.ensureOnDisk();
		epermStorage.useEpermFallback = true;
		await expect(
			epermSession.appendReasoningStateAtomic({ requestedThinkingLevel: "xhigh", effectiveThinkingLevel: "xhigh" }),
		).resolves.toMatchObject({ kind: "committed" });
		expect(epermStorage.backupRemoved).toBe(true);

		const restoreStorage = new RestoreUnknownStorage();
		const restoreSession = SessionManager.create("/cwd", "/sessions", restoreStorage);
		await restoreSession.ensureOnDisk();
		restoreStorage.failReplacement = true;
		await expect(
			restoreSession.appendReasoningStateAtomic({
				requestedThinkingLevel: "xhigh",
				effectiveThinkingLevel: "xhigh",
			}),
		).resolves.toEqual({ kind: "durability_uncertain", reason: "replace_restore_unknown" });
		expect(reasoningEntries(restoreSession)).toHaveLength(0);
	});

	it("quarantines after a post-replace publication failure while a fresh reopen sees the committed disk state", async () => {
		const storage = new MemorySessionStorage();
		const session = SessionManager.create("/cwd", "/sessions", storage);
		await session.ensureOnDisk();
		session.setReasoningAtomicTestHooksForTests({
			beforePublication: () => {
				throw new Error("injected publication failure");
			},
		});
		await expect(
			session.appendReasoningStateAtomic({
				requestedThinkingLevel: "off",
				effectiveThinkingLevel: "off",
				hideThinkingBlock: false,
			}),
		).resolves.toEqual({ kind: "durability_uncertain", reason: "resident_publication" });
		expect(reasoningEntries(session)).toHaveLength(0);

		const sessionFile = session.getSessionFile();
		if (!sessionFile) throw new Error("Expected session file");
		const reopened = await SessionManager.open(sessionFile, "/sessions", storage);
		expect(reasoningEntries(reopened)).toMatchObject([
			{ requestedThinkingLevel: "off", thinkingLevel: "off", hideThinkingBlock: false },
		]);
		await expect(
			session.appendReasoningStateAtomic({ requestedThinkingLevel: "low", effectiveThinkingLevel: "low" }),
		).resolves.toEqual({ kind: "durability_uncertain", reason: "resident_publication" });
		const entriesBeforeRejectedAppend = session.getEntries();
		expect(() => session.appendMessage(userMessage("must not mutate quarantined state"))).toThrow();
		expect(session.getEntries()).toEqual(entriesBeforeRejectedAppend);
	});
});
