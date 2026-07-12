import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createNotificationsExtension } from "../src/notifications/index";
import { readEndpoint } from "../src/notifications/telegram-reference";

/**
 * Regression for "notifications SDK spawns a new session instead of renaming":
 * an in-process session id change (`/new`, plan "approve and execute", fork,
 * resume) emits `session_switch` with a new session id. Previously the
 * notifications runtime was keyed only on `session_start`, so the new id had no
 * runtime and a fresh NotificationServer + endpoint discovery file + Telegram
 * topic would spawn instead of the existing thread being reused/renamed.
 */

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
async function waitFor(pred: () => boolean, ms = 4000, label = "condition"): Promise<void> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (pred()) return;
		await sleep(25);
	}
	throw new Error(`timed out waiting for ${label}`);
}

type Handler = (event: unknown, ctx: unknown) => unknown;
type Frame = {
	type: string;
	title?: string;
	sessionId?: string;
	state?: string;
	requestId?: string;
	status?: string;
	message?: string;
	redact?: boolean;
	verbosity?: "lean" | "verbose";
};

const tempDirs: string[] = [];
const openSockets: WebSocket[] = [];
afterEach(() => {
	for (const ws of openSockets.splice(0)) ws.close();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function withNotifications<T>(fn: () => Promise<T>): Promise<T> {
	const prevEnv = process.env.GJC_NOTIFICATIONS;
	process.env.GJC_NOTIFICATIONS = "1";
	try {
		return await fn();
	} finally {
		if (prevEnv === undefined) delete process.env.GJC_NOTIFICATIONS;
		else process.env.GJC_NOTIFICATIONS = prevEnv;
	}
}

function createHarness(
	prefix: string,
	initialName: string | undefined = "Original",
	apiOverrides: Record<string, unknown> = {},
) {
	const handlers = new Map<string, Handler>();
	const api = {
		on: (event: string, handler: Handler) => {
			handlers.set(event, handler);
		},
		registerCommand: () => {},
		sendUserMessage: () => {},
		...apiOverrides,
	} as never;
	createNotificationsExtension(api);

	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(cwd);

	const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	let sid = `${prefix}${suffix}`;
	let name: string | undefined = initialName;
	const ctx = {
		cwd,
		sessionManager: {
			getSessionId: () => sid,
			getSessionName: () => name,
			getArtifactsDir: () => cwd,
			getCwd: () => cwd,
			getSessionFile: () => path.join(cwd, ".gjc", "agent", "sessions", `ts_${sid}.jsonl`),
		},
	} as never;

	const notifDir = path.join(cwd, ".gjc", "state", "notifications");
	return {
		handlers,
		ctx,
		cwd,
		notifDir,
		get sid() {
			return sid;
		},
		set sid(value: string) {
			sid = value;
		},
		get name() {
			return name;
		},
		set name(value: string | undefined) {
			name = value;
		},
		endpoint(id = sid) {
			return path.join(notifDir, `${id}.json`);
		},
		previousSessionFile(id: string) {
			return path.join(cwd, ".gjc", "agent", "sessions", `ts_${id}.jsonl`);
		},
	};
}

async function connectFrames(endpoint: string): Promise<Frame[]> {
	const { url, token } = readEndpoint(endpoint);
	const frames: Frame[] = [];
	const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
	openSockets.push(ws);
	ws.addEventListener("message", ev => frames.push(JSON.parse(String((ev as MessageEvent).data))));
	await new Promise<void>((resolve, reject) => {
		ws.addEventListener("open", () => resolve());
		ws.addEventListener("error", () => reject(new Error("ws error")));
	});
	await sleep(250);
	return frames;
}

async function connectFramesWithSocket(endpoint: string): Promise<{ frames: Frame[]; ws: WebSocket }> {
	const { url, token } = readEndpoint(endpoint);
	const frames: Frame[] = [];
	const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
	openSockets.push(ws);
	ws.addEventListener("message", ev => frames.push(JSON.parse(String((ev as MessageEvent).data))));
	await new Promise<void>((resolve, reject) => {
		ws.addEventListener("open", () => resolve());
		ws.addEventListener("error", () => reject(new Error("ws error")));
	});
	await sleep(250);
	return { frames, ws };
}

async function startAndConnect(harness: ReturnType<typeof createHarness>): Promise<Frame[]> {
	await harness.handlers.get("session_start")!({ type: "session_start" }, harness.ctx);
	await waitFor(() => fs.existsSync(harness.endpoint()), 4000, "original endpoint file");
	return connectFrames(harness.endpoint());
}

async function startAndConnectWithSocket(harness: ReturnType<typeof createHarness>) {
	await harness.handlers.get("session_start")!({ type: "session_start" }, harness.ctx);
	await waitFor(() => fs.existsSync(harness.endpoint()), 4000, "original endpoint file");
	const connection = await connectFramesWithSocket(harness.endpoint());
	return { ...connection, token: readEndpoint(harness.endpoint()).token };
}

function sendReasoningVisibilityControl(ws: WebSocket, sessionId: string, token: string, requestId: string): void {
	ws.send(
		JSON.stringify({
			type: "control_command",
			sessionId,
			token,
			requestId,
			command: { name: "reasoning", action: "show" },
		}),
	);
}

test("session_switch reuses the existing topic when /new's previous path is noncanonical", async () => {
	const prevEnv = process.env.GJC_NOTIFICATIONS;
	process.env.GJC_NOTIFICATIONS = "1";
	try {
		const handlers = new Map<string, Handler>();
		const api = {
			on: (event: string, handler: Handler) => {
				handlers.set(event, handler);
			},
			registerCommand: () => {},
			sendUserMessage: () => {},
		} as never;
		createNotificationsExtension(api);

		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "gjc-notif-switch-"));
		tempDirs.push(cwd);

		const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
		let sid = `switch-a-${suffix}`;
		let name = "Original";
		const ctx = {
			cwd,
			sessionManager: {
				getSessionId: () => sid,
				getSessionName: () => name,
				getArtifactsDir: () => cwd,
				getCwd: () => cwd,
			},
		} as never;

		await handlers.get("session_start")!({ type: "session_start" }, ctx);

		const notifDir = path.join(cwd, ".gjc", "state", "notifications");
		const originalEndpoint = path.join(notifDir, `${sid}.json`);
		await waitFor(() => fs.existsSync(originalEndpoint), 4000, "original endpoint file");

		const { url, token } = readEndpoint(originalEndpoint);
		const frames: Frame[] = [];
		const ws = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
		openSockets.push(ws);
		ws.addEventListener("message", ev => frames.push(JSON.parse(String((ev as MessageEvent).data))));
		await new Promise<void>((resolve, reject) => {
			ws.addEventListener("open", () => resolve());
			ws.addEventListener("error", () => reject(new Error("ws error")));
		});
		await sleep(250);

		// In-process session change: a fresh session id with a new (already-set) title.
		const previousSessionId = sid;
		sid = `switch-b-${suffix}`;
		name = "Renamed Plan";
		// The event's explicit previousSessionId, not this audit path, identifies the runtime to re-key.
		const previousSessionFile = path.join(cwd, "audit", "not-a-session-file.jsonl");
		await handlers.get("session_switch")!(
			{ type: "session_switch", reason: "new", previousSessionFile, previousSessionId },
			ctx,
		);

		// No new "session": the new id does NOT get its own endpoint discovery file,
		// and the original server keeps serving.
		const newEndpoint = path.join(notifDir, `${sid}.json`);
		expect(fs.existsSync(newEndpoint)).toBe(false);
		expect(fs.existsSync(originalEndpoint)).toBe(true);
		await waitFor(
			() => frames.some(f => f.type === "config_update" && f.sessionId === sid),
			4000,
			"silent logical-session rekey frame",
		);

		// The existing topic is renamed: an identity_header with the new title is
		// re-asserted over the SAME socket (the daemon edits the topic in place).
		await waitFor(
			() => frames.some(f => f.type === "identity_header" && f.title === "Renamed Plan"),
			4000,
			"identity_header rename frame",
		);

		// The runtime was re-keyed: events for the NEW id keep flowing over the same
		// socket. Without the re-key, agent_start would find no runtime and emit nothing.
		await handlers.get("agent_start")!({ type: "agent_start" }, ctx);
		await waitFor(
			() => frames.some(f => f.type === "activity" && f.state === "busy" && f.sessionId === sid),
			4000,
			"busy activity for new session id",
		);
	} finally {
		if (prevEnv === undefined) delete process.env.GJC_NOTIFICATIONS;
		else process.env.GJC_NOTIFICATIONS = prevEnv;
	}
}, 30000);

test("session_switch rekeys from previousSessionId when previousSessionFile is absent", async () => {
	await withNotifications(async () => {
		const harness = createHarness("gjc-notif-switch-missing-prev-");
		const frames = await startAndConnect(harness);
		const originalId = harness.sid;
		const originalEndpoint = harness.endpoint(originalId);

		harness.sid = `switch-new-${originalId}`;
		await harness.handlers.get("session_switch")!(
			{ type: "session_switch", reason: "new", previousSessionFile: undefined, previousSessionId: originalId },
			harness.ctx,
		);
		await sleep(250);

		expect(fs.existsSync(originalEndpoint)).toBe(true);
		expect(fs.existsSync(harness.endpoint(harness.sid))).toBe(false);

		await harness.handlers.get("agent_start")!({ type: "agent_start" }, harness.ctx);
		await waitFor(
			() => frames.some(f => f.type === "activity" && f.state === "busy" && f.sessionId === harness.sid),
			4000,
			"busy activity for session rekeyed without previous file",
		);
	});
}, 30000);

test("session_switch with matching previous and current ids is a safe no-op", async () => {
	await withNotifications(async () => {
		const harness = createHarness("gjc-notif-switch-same-id-");
		const frames = await startAndConnect(harness);
		const originalId = harness.sid;
		const originalEndpoint = harness.endpoint(originalId);

		await harness.handlers.get("session_switch")!(
			{
				type: "session_switch",
				reason: "new",
				previousSessionFile: harness.previousSessionFile(originalId),
				previousSessionId: originalId,
			},
			harness.ctx,
		);
		await sleep(250);

		expect(fs.existsSync(originalEndpoint)).toBe(true);
		expect(frames.filter(f => f.type === "identity_header" && f.sessionId === originalId)).toHaveLength(0);

		await harness.handlers.get("agent_start")!({ type: "agent_start" }, harness.ctx);
		await waitFor(
			() => frames.some(f => f.type === "activity" && f.state === "busy" && f.sessionId === originalId),
			4000,
			"busy activity for unchanged session id",
		);
	});
}, 30000);

test("session_switch with no runtime for previous id is a safe no-op", async () => {
	await withNotifications(async () => {
		const harness = createHarness("gjc-notif-switch-no-runtime-");
		const missingPrevId = `missing-${harness.sid}`;
		const newId = harness.sid;

		await harness.handlers.get("session_switch")!(
			{
				type: "session_switch",
				reason: "fork",
				previousSessionFile: harness.previousSessionFile(missingPrevId),
				previousSessionId: missingPrevId,
			},
			harness.ctx,
		);
		await sleep(250);

		expect(fs.existsSync(harness.endpoint(newId))).toBe(false);
	});
}, 30000);

test("session_switch to unnamed session reuses socket without switch identity frame", async () => {
	await withNotifications(async () => {
		const harness = createHarness("gjc-notif-switch-unnamed-");
		const frames = await startAndConnect(harness);
		const originalId = harness.sid;
		const originalEndpoint = harness.endpoint(originalId);
		const initialFrameCount = frames.length;

		harness.sid = `switch-b-${originalId}`;
		harness.name = undefined;
		await harness.handlers.get("session_switch")!(
			{
				type: "session_switch",
				reason: "new",
				previousSessionFile: harness.previousSessionFile(originalId),
				previousSessionId: originalId,
			},
			harness.ctx,
		);
		await sleep(250);

		expect(fs.existsSync(originalEndpoint)).toBe(true);
		expect(fs.existsSync(harness.endpoint(harness.sid))).toBe(false);
		expect(frames.slice(initialFrameCount).some(f => f.type === "identity_header")).toBe(false);
		expect(frames.slice(initialFrameCount).some(f => f.type === "config_update" && f.sessionId === harness.sid)).toBe(
			true,
		);

		await harness.handlers.get("agent_end")!({ type: "agent_end" }, harness.ctx);
		await waitFor(
			() => frames.some(f => f.type === "activity" && f.state === "idle" && f.sessionId === harness.sid),
			4000,
			"idle activity for unnamed switched session id",
		);
	});
}, 30000);

test("session_switch can chain A to B to C while keeping only the original endpoint", async () => {
	await withNotifications(async () => {
		const harness = createHarness("gjc-notif-switch-chain-");
		const frames = await startAndConnect(harness);
		const a = harness.sid;
		const originalEndpoint = harness.endpoint(a);
		const b = `switch-b-${a}`;
		const c = `switch-c-${a}`;

		harness.sid = b;
		harness.name = "Session B";
		await harness.handlers.get("session_switch")!(
			{
				type: "session_switch",
				reason: "new",
				previousSessionFile: harness.previousSessionFile(a),
				previousSessionId: a,
			},
			harness.ctx,
		);
		harness.sid = c;
		harness.name = "Session C";
		await harness.handlers.get("session_switch")!(
			{
				type: "session_switch",
				reason: "new",
				previousSessionFile: harness.previousSessionFile(b),
				previousSessionId: b,
			},
			harness.ctx,
		);
		await sleep(250);

		expect(fs.existsSync(originalEndpoint)).toBe(true);
		expect(fs.existsSync(harness.endpoint(b))).toBe(false);
		expect(fs.existsSync(harness.endpoint(c))).toBe(false);

		await harness.handlers.get("agent_start")!({ type: "agent_start" }, harness.ctx);
		await waitFor(
			() => frames.some(f => f.type === "activity" && f.state === "busy" && f.sessionId === c),
			4000,
			"busy activity for twice-switched session id",
		);
	});
}, 30000);
test("session_switch reason=resume starts a fresh runtime for the resumed session's own topic", async () => {
	await withNotifications(async () => {
		const harness = createHarness("gjc-notif-resume-");
		await startAndConnect(harness);
		const idA = harness.sid;
		const endpointA = harness.endpoint(idA);
		expect(fs.existsSync(endpointA)).toBe(true);

		// Resume loads a DIFFERENT already-persisted session (its own id + title),
		// which owns its own forum topic — it must not hijack this terminal's topic.
		const idB = `resumed-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
		harness.sid = idB;
		harness.name = "Resumed Session";
		await harness.handlers.get("session_switch")!(
			{
				type: "session_switch",
				reason: "resume",
				previousSessionFile: harness.previousSessionFile(idA),
				previousSessionId: idA,
			},
			harness.ctx,
		);

		// The previous session's endpoint is torn down and the resumed session gets
		// its OWN endpoint discovery file (its own topic), not the previous one.
		const endpointB = harness.endpoint(idB);
		await waitFor(() => fs.existsSync(endpointB), 4000, "resumed endpoint file");
		await waitFor(() => !fs.existsSync(endpointA), 4000, "previous endpoint removed");

		// The resumed session's fresh runtime serves over its own socket.
		const frames = await connectFrames(endpointB);
		await harness.handlers.get("agent_start")!({ type: "agent_start" }, harness.ctx);
		await waitFor(
			() => frames.some(f => f.type === "activity" && f.state === "busy" && f.sessionId === idB),
			4000,
			"busy activity for resumed session id",
		);
	});
}, 30000);

test("resume fences in-flight controls and rejects stale handoff/close-grace ingress", async () => {
	await withNotifications(async () => {
		const mutationRelease = Promise.withResolvers<void>();
		const mutationSessions: string[] = [];
		const visibilityCalls: string[] = [];
		const userMessageSessions: string[] = [];
		let activeSessionId: string | undefined;
		let controlStarted = false;
		const harness = createHarness("gjc-notif-resume-stale-control-", "Original", {
			getThinkingLevel: () => "off",
			getThinkingVisibility: () => "hidden",
			getThinkingScopeForControl: () => "session",
			setThinkingLevelForControl: async () => {
				controlStarted = true;
				await mutationRelease.promise;
				mutationSessions.push(activeSessionId ?? "missing");
			},
			setThinkingVisibilityForControl: async () => {
				visibilityCalls.push(activeSessionId ?? "missing");
			},
			sendUserMessage: () => {
				userMessageSessions.push(activeSessionId ?? "missing");
			},
		});

		await harness.handlers.get("session_start")!({ type: "session_start" }, harness.ctx);
		const idA = harness.sid;
		const idB = `resumed-${idA}`;
		activeSessionId = idA;
		await waitFor(() => fs.existsSync(harness.endpoint(idA)), 4000, "original endpoint file");
		const { frames, ws } = await connectFramesWithSocket(harness.endpoint(idA));
		const { token } = readEndpoint(harness.endpoint(idA));

		ws.send(
			JSON.stringify({
				type: "control_command",
				sessionId: idA,
				token,
				requestId: "in-flight-reasoning",
				command: { name: "reasoning", action: "set", level: "high", global: true },
			}),
		);
		await waitFor(() => controlStarted, 4000, "in-flight control dispatch");

		// The pre-switch event runs while A is still current. It must not resolve
		// until the held mutator commits against A, before resume can adopt B.
		let beforeSwitchFinished = false;
		const beforeSwitchPromise = Promise.resolve(
			harness.handlers.get("session_before_switch")!(
				{
					type: "session_before_switch",
					reason: "resume",
					targetSessionFile: harness.previousSessionFile(idB),
					switchAttemptId: "resume-stale-control",
				},
				harness.ctx,
			),
		).then(() => {
			beforeSwitchFinished = true;
		});
		await sleep(100);
		expect(beforeSwitchFinished).toBe(false);

		// The fence rejects new A controls even while it waits to deliver the held
		// control's completion result over the still-live A socket.
		ws.send(
			JSON.stringify({
				type: "control_command",
				sessionId: idA,
				token,
				requestId: "handoff-window-visibility",
				command: { name: "reasoning", action: "show" },
			}),
		);
		// Free text and config are silent on rejection, unlike controls. Exercise
		// both while the held A control keeps the resume fence open.
		ws.send(
			JSON.stringify({
				type: "user_message",
				sessionId: idA,
				token,
				updateId: 1001,
				text: "stale during handoff",
			}),
		);
		ws.send(
			JSON.stringify({
				type: "config_command",
				sessionId: idA,
				token,
				verbosity: "lean",
				redact: true,
			}),
		);
		ws.send(
			JSON.stringify({
				type: "control_command",
				sessionId: idA,
				token,
				requestId: "handoff-window-after-text-config",
				command: { name: "reasoning", action: "show" },
			}),
		);

		await waitFor(
			() =>
				frames.some(
					frame =>
						frame.type === "control_command_result" && frame.requestId === "handoff-window-after-text-config",
				),
			4000,
			"handoff-window stale result",
		);
		await sleep(50);
		expect(userMessageSessions).toEqual([]);
		expect(frames.some(frame => frame.type === "config_update" && (frame.redact || frame.verbosity === "lean"))).toBe(
			false,
		);

		mutationRelease.resolve();
		await beforeSwitchPromise;
		expect(mutationSessions).toEqual([idA]);
		await waitFor(
			() =>
				frames.some(frame => frame.type === "control_command_result" && frame.requestId === "in-flight-reasoning"),
			4000,
			"in-flight control result",
		);
		expect(
			frames.find(frame => frame.type === "control_command_result" && frame.requestId === "in-flight-reasoning"),
		).toMatchObject({ status: "ok" });

		harness.sid = idB;
		harness.name = "Resumed Session";
		activeSessionId = idB;
		const switchPromise = Promise.resolve(
			harness.handlers.get("session_switch")!(
				{
					type: "session_switch",
					reason: "resume",
					previousSessionFile: harness.previousSessionFile(idA),
					previousSessionId: idA,
				},
				harness.ctx,
			),
		);
		// stopSession keeps the old socket alive briefly after session_closed so this
		// late A control is explicitly rejected rather than silently dropped.
		ws.send(
			JSON.stringify({
				type: "control_command",
				sessionId: idA,
				token,
				requestId: "close-grace-visibility",
				command: { name: "reasoning", action: "show" },
			}),
		);

		await waitFor(
			() => frames.some(frame => frame.type === "session_closed" && frame.sessionId === idA),
			4000,
			"old session close frame",
		);
		// The close frame is followed by a deliberate 100 ms grace interval. A is
		// no longer current, so these must not steer the newly current B or mutate
		// its notification settings while the old socket is still accepting frames.
		ws.send(
			JSON.stringify({
				type: "user_message",
				sessionId: idA,
				token,
				updateId: 1002,
				text: "stale during close grace",
			}),
		);
		ws.send(
			JSON.stringify({
				type: "config_command",
				sessionId: idA,
				token,
				verbosity: "lean",
				redact: true,
			}),
		);
		ws.send(
			JSON.stringify({
				type: "control_command",
				sessionId: idA,
				token,
				requestId: "close-grace-after-text-config",
				command: { name: "reasoning", action: "show" },
			}),
		);

		await waitFor(
			() =>
				frames.some(
					frame => frame.type === "control_command_result" && frame.requestId === "close-grace-after-text-config",
				),
			4000,
			"close-grace stale result",
		);
		await sleep(25);
		expect(userMessageSessions).toEqual([]);
		expect(frames.some(frame => frame.type === "config_update" && (frame.redact || frame.verbosity === "lean"))).toBe(
			false,
		);
		await switchPromise;

		await waitFor(() => fs.existsSync(harness.endpoint(idB)), 4000, "resumed endpoint file");
		const { frames: framesB, ws: wsB } = await connectFramesWithSocket(harness.endpoint(idB));
		const { token: tokenB } = readEndpoint(harness.endpoint(idB));
		sendReasoningVisibilityControl(wsB, idB, tokenB, "resumed-b-control");
		await waitFor(
			() =>
				framesB.some(frame => frame.type === "control_command_result" && frame.requestId === "resumed-b-control"),
			4000,
			"resumed B control result",
		);

		expect(mutationSessions).toEqual([idA]);
		expect(userMessageSessions).toEqual([]);
		expect(visibilityCalls).toEqual([idB]);
		expect(
			framesB.find(frame => frame.type === "control_command_result" && frame.requestId === "resumed-b-control"),
		).toMatchObject({
			status: "ok",
		});
		for (const requestId of [
			"handoff-window-visibility",
			"handoff-window-after-text-config",
			"close-grace-visibility",
			"close-grace-after-text-config",
		]) {
			expect(
				frames.find(frame => frame.type === "control_command_result" && frame.requestId === requestId),
			).toMatchObject({
				status: "error",
				message: "Button is stale. Run /model again.",
			});
		}
	});
}, 30000);

test("resume fences a target whose filename claims A but whose session header is B", async () => {
	await withNotifications(async () => {
		const mutationRelease = Promise.withResolvers<void>();
		const mutationSessions: string[] = [];
		let activeSessionId: string | undefined;
		let controlStarted = false;
		const harness = createHarness("gjc-notif-resume-disguised-target-", "Original", {
			getThinkingLevel: () => "off",
			getThinkingVisibility: () => "hidden",
			getThinkingScopeForControl: () => "session",
			setThinkingLevelForControl: async () => {
				controlStarted = true;
				await mutationRelease.promise;
				mutationSessions.push(activeSessionId ?? "missing");
			},
		});
		const { ws, token } = await startAndConnectWithSocket(harness);
		const idA = harness.sid;
		const idB = `resumed-${idA}`;
		activeSessionId = idA;

		ws.send(
			JSON.stringify({
				type: "control_command",
				sessionId: idA,
				token,
				requestId: "held-disguised-target-control",
				command: { name: "reasoning", action: "set", level: "high", global: true },
			}),
		);
		await waitFor(() => controlStarted, 4000, "held control dispatch");

		// SessionManager reads the header, not the filename. This target's name
		// parses as A, but its header identifies B and its resolved path differs
		// from A's current file, so it is a real resume and must be fenced.
		const targetSessionFile = path.join(harness.cwd, ".gjc", "agent", "sessions", `disguised_${idA}.jsonl`);
		fs.mkdirSync(path.dirname(targetSessionFile), { recursive: true });
		fs.writeFileSync(targetSessionFile, `${JSON.stringify({ type: "session", id: idB })}\n`);

		let beforeSwitchFinished = false;
		const resumePromise = Promise.resolve(
			harness.handlers.get("session_before_switch")!(
				{
					type: "session_before_switch",
					reason: "resume",
					targetSessionFile,
					switchAttemptId: "resume-disguised-target",
				},
				harness.ctx,
			),
		)
			.then(() => {
				beforeSwitchFinished = true;
				harness.sid = idB;
				harness.name = "Resumed Session";
				activeSessionId = idB;
				return harness.handlers.get("session_switch")!(
					{
						type: "session_switch",
						reason: "resume",
						previousSessionFile: harness.previousSessionFile(idA),
						previousSessionId: idA,
					},
					harness.ctx,
				);
			})
			.then(() => undefined);
		await sleep(100);
		expect(beforeSwitchFinished).toBe(false);
		expect(fs.existsSync(harness.endpoint(idB))).toBe(false);

		mutationRelease.resolve();
		await resumePromise;
		expect(mutationSessions).toEqual([idA]);
		await waitFor(() => fs.existsSync(harness.endpoint(idB)), 4000, "resumed endpoint file");
	});
}, 30000);

test("resume reload of the current file leaves inbound controls admitted", async () => {
	await withNotifications(async () => {
		const visibilityCalls: string[] = [];
		let activeSessionId: string | undefined;
		const harness = createHarness("gjc-notif-resume-same-file-", "Original", {
			getThinkingLevel: () => "off",
			getThinkingVisibility: () => "hidden",
			getThinkingScopeForControl: () => "session",
			setThinkingVisibilityForControl: async () => {
				visibilityCalls.push(activeSessionId ?? "missing");
			},
		});
		const { frames, ws, token } = await startAndConnectWithSocket(harness);
		const id = harness.sid;
		activeSessionId = id;

		await harness.handlers.get("session_before_switch")!(
			{
				type: "session_before_switch",
				reason: "resume",
				targetSessionFile: harness.previousSessionFile(id),
				switchAttemptId: "resume-same-file",
			},
			harness.ctx,
		);
		sendReasoningVisibilityControl(ws, id, token, "same-file-resume-control");
		await waitFor(
			() =>
				frames.some(
					frame => frame.type === "control_command_result" && frame.requestId === "same-file-resume-control",
				),
			4000,
			"same-file resume control result",
		);
		expect(frames.find(frame => frame.requestId === "same-file-resume-control")).toMatchObject({ status: "ok" });
		expect(visibilityCalls).toEqual([id]);
	});
}, 30000);

test("resume rollback after a later handler cancellation restores controls with an undefined previousSessionFile", async () => {
	await withNotifications(async () => {
		const visibilitySessions: string[] = [];
		let activeSessionId: string | undefined;

		const harness = createHarness("gjc-notif-resume-rollback-cancel-", "Original", {
			getThinkingLevel: () => "off",
			getThinkingVisibility: () => "hidden",
			getThinkingScopeForControl: () => "session",
			setThinkingVisibilityForControl: async () => {
				visibilitySessions.push(activeSessionId ?? "missing");
			},
		});
		const { frames, ws, token } = await startAndConnectWithSocket(harness);
		const idA = harness.sid;
		activeSessionId = idA;

		const idB = `resumed-${idA}`;
		const targetSessionFile = harness.previousSessionFile(idB);

		await harness.handlers.get("session_before_switch")!(
			{ type: "session_before_switch", reason: "resume", targetSessionFile, switchAttemptId: "resume-cancelled" },
			harness.ctx,
		);
		sendReasoningVisibilityControl(ws, idA, token, "cancelled-resume-fenced");
		await waitFor(
			() =>
				frames.some(
					frame => frame.type === "control_command_result" && frame.requestId === "cancelled-resume-fenced",
				),
			4000,
			"fenced control result",
		);
		expect(frames.find(frame => frame.requestId === "cancelled-resume-fenced")).toMatchObject({
			status: "error",
			message: "Button is stale. Run /model again.",
		});

		// AgentSession emits this after a later session_before_switch handler cancels.
		await harness.handlers.get("session_switch_rollback")!(
			{
				type: "session_switch_rollback",
				reason: "resume",
				switchAttemptId: "resume-cancelled",
				outcome: "cancelled",
				targetSessionFile,
				previousSessionFile: undefined,
				previousSessionId: idA,
			},
			harness.ctx,
		);
		sendReasoningVisibilityControl(ws, idA, token, "cancelled-resume-restored");
		await waitFor(
			() =>
				frames.some(
					frame => frame.type === "control_command_result" && frame.requestId === "cancelled-resume-restored",
				),
			4000,
			"restored control result",
		);
		expect(frames.find(frame => frame.requestId === "cancelled-resume-restored")).toMatchObject({ status: "ok" });
		expect(visibilitySessions).toEqual([idA]);
	});
}, 30000);

test("resume rollback after target load failure restores controls with a non-canonical previousSessionFile", async () => {
	await withNotifications(async () => {
		const visibilitySessions: string[] = [];
		let activeSessionId: string | undefined;

		const harness = createHarness("gjc-notif-resume-rollback-error-", "Original", {
			getThinkingLevel: () => "off",
			getThinkingVisibility: () => "hidden",
			getThinkingScopeForControl: () => "session",
			setThinkingVisibilityForControl: async () => {
				visibilitySessions.push(activeSessionId ?? "missing");
			},
		});
		const { frames, ws, token } = await startAndConnectWithSocket(harness);
		const idA = harness.sid;
		activeSessionId = idA;

		const idB = `resumed-${idA}`;
		const targetSessionFile = harness.previousSessionFile(idB);

		await harness.handlers.get("session_before_switch")!(
			{ type: "session_before_switch", reason: "resume", targetSessionFile, switchAttemptId: "resume-load-error" },
			harness.ctx,
		);
		// Model target adoption, then AgentSession's catch-path state restoration.
		harness.sid = idB;
		activeSessionId = idB;

		harness.sid = idA;
		activeSessionId = idA;

		await harness.handlers.get("session_switch_rollback")!(
			{
				type: "session_switch_rollback",
				reason: "resume",
				switchAttemptId: "resume-load-error",
				outcome: "error",
				targetSessionFile,
				previousSessionFile: path.join(harness.cwd, "rollback-audit-context.jsonl"),
				previousSessionId: idA,
			},
			harness.ctx,
		);
		sendReasoningVisibilityControl(ws, idA, token, "error-resume-restored");
		await waitFor(
			() =>
				frames.some(
					frame => frame.type === "control_command_result" && frame.requestId === "error-resume-restored",
				),
			4000,
			"rollback-error restored control result",
		);
		expect(frames.find(frame => frame.requestId === "error-resume-restored")).toMatchObject({ status: "ok" });
		expect(visibilitySessions).toEqual([idA]);
	});
}, 30000);

test("superseded same-target resume rollback remains fenced until the current attempt rolls back", async () => {
	await withNotifications(async () => {
		const userMessageSessions: string[] = [];
		const visibilityCalls: Array<{ sessionId: string; global: boolean }> = [];
		const reasoningLevelCalls: Array<{ sessionId: string; global: boolean }> = [];
		let activeSessionId: string | undefined;
		const harness = createHarness("gjc-notif-resume-overlap-", "Original", {
			getThinkingLevel: () => "off",
			getThinkingVisibility: () => "hidden",
			getThinkingScopeForControl: () => "session",
			setThinkingLevelForControl: async (_level: unknown, global: boolean) => {
				reasoningLevelCalls.push({ sessionId: activeSessionId ?? "missing", global });
			},
			setThinkingVisibilityForControl: async (_visibility: unknown, global: boolean) => {
				visibilityCalls.push({ sessionId: activeSessionId ?? "missing", global });
			},
			sendUserMessage: () => {
				userMessageSessions.push(activeSessionId ?? "missing");
			},
		});
		const { frames, ws, token } = await startAndConnectWithSocket(harness);
		const idA = harness.sid;
		const targetSessionFile = harness.previousSessionFile(`resumed-${idA}`);
		const firstAttemptId = "same-target-resume-attempt-1";
		const secondAttemptId = "same-target-resume-attempt-2";
		activeSessionId = idA;

		await harness.handlers.get("session_before_switch")!(
			{
				type: "session_before_switch",
				reason: "resume",
				targetSessionFile,
				switchAttemptId: firstAttemptId,
			},
			harness.ctx,
		);
		await harness.handlers.get("session_before_switch")!(
			{
				type: "session_before_switch",
				reason: "resume",
				targetSessionFile,
				switchAttemptId: secondAttemptId,
			},
			harness.ctx,
		);

		// The first rollback targets the same file but was superseded by attempt two.
		await harness.handlers.get("session_switch_rollback")!(
			{
				type: "session_switch_rollback",
				reason: "resume",
				switchAttemptId: firstAttemptId,
				outcome: "cancelled",
				targetSessionFile,
				previousSessionFile: undefined,
				previousSessionId: idA,
			},
			harness.ctx,
		);

		const staleFrameStart = frames.length;
		ws.send(
			JSON.stringify({
				type: "user_message",
				sessionId: idA,
				token,
				updateId: 2001,
				text: "stale after superseded rollback",
			}),
		);
		ws.send(
			JSON.stringify({
				type: "config_command",
				sessionId: idA,
				token,
				verbosity: "lean",
				redact: true,
			}),
		);
		sendReasoningVisibilityControl(ws, idA, token, "superseded-rollback-control");
		ws.send(
			JSON.stringify({
				type: "control_command",
				sessionId: idA,
				token,
				requestId: "superseded-rollback-global-reasoning",
				command: { name: "reasoning", action: "set", level: "high", global: true },
			}),
		);
		const staleRequestIds = ["superseded-rollback-control", "superseded-rollback-global-reasoning"];
		await waitFor(
			() =>
				staleRequestIds.every(requestId =>
					frames.some(frame => frame.type === "control_command_result" && frame.requestId === requestId),
				),
			4000,
			"superseded rollback stale controls",
		);
		expect(userMessageSessions).toEqual([]);
		expect(visibilityCalls).toEqual([]);
		expect(reasoningLevelCalls).toEqual([]);
		expect(
			frames
				.slice(staleFrameStart)
				.some(frame => frame.type === "config_update" && (frame.verbosity === "lean" || frame.redact === true)),
		).toBe(false);
		for (const requestId of staleRequestIds) {
			expect(
				frames.find(frame => frame.type === "control_command_result" && frame.requestId === requestId),
			).toMatchObject({
				status: "error",
				message: "Button is stale. Run /model again.",
			});
		}

		await harness.handlers.get("session_switch_rollback")!(
			{
				type: "session_switch_rollback",
				reason: "resume",
				switchAttemptId: secondAttemptId,
				outcome: "cancelled",
				targetSessionFile,
				previousSessionFile: undefined,
				previousSessionId: idA,
			},
			harness.ctx,
		);

		ws.send(
			JSON.stringify({
				type: "user_message",
				sessionId: idA,
				token,
				updateId: 2002,
				text: "accepted after current rollback",
			}),
		);
		ws.send(
			JSON.stringify({
				type: "config_command",
				sessionId: idA,
				token,
				verbosity: "lean",
				redact: true,
			}),
		);
		sendReasoningVisibilityControl(ws, idA, token, "current-rollback-control");
		ws.send(
			JSON.stringify({
				type: "control_command",
				sessionId: idA,
				token,
				requestId: "current-rollback-global-reasoning",
				command: { name: "reasoning", action: "set", level: "high", global: true },
			}),
		);
		const restoredRequestIds = ["current-rollback-control", "current-rollback-global-reasoning"];
		await waitFor(
			() =>
				restoredRequestIds.every(requestId =>
					frames.some(frame => frame.type === "control_command_result" && frame.requestId === requestId),
				),
			4000,
			"current rollback restored controls",
		);
		await waitFor(
			() =>
				userMessageSessions.length === 1 &&
				frames.some(frame => frame.type === "config_update" && frame.verbosity === "lean" && frame.redact === true),
			4000,
			"current rollback restored user and config ingress",
		);
		expect(userMessageSessions).toEqual([idA]);
		expect(visibilityCalls).toEqual([{ sessionId: idA, global: false }]);
		expect(reasoningLevelCalls).toEqual([{ sessionId: idA, global: true }]);
		for (const requestId of restoredRequestIds) {
			expect(
				frames.find(frame => frame.type === "control_command_result" && frame.requestId === requestId),
			).toMatchObject({
				status: "ok",
			});
		}
	});
}, 30000);

test("successful resume never re-enables the stopped fenced runtime", async () => {
	await withNotifications(async () => {
		const visibilitySessions: string[] = [];
		let activeSessionId: string | undefined;

		const harness = createHarness("gjc-notif-resume-commit-", "Original", {
			getThinkingLevel: () => "off",
			getThinkingVisibility: () => "hidden",
			getThinkingScopeForControl: () => "session",
			setThinkingVisibilityForControl: async () => {
				visibilitySessions.push(activeSessionId ?? "missing");
			},
		});
		const { frames: framesA, ws: wsA, token: tokenA } = await startAndConnectWithSocket(harness);
		const idA = harness.sid;
		activeSessionId = idA;

		const idB = `resumed-${idA}`;
		const targetSessionFile = harness.previousSessionFile(idB);

		await harness.handlers.get("session_before_switch")!(
			{ type: "session_before_switch", reason: "resume", targetSessionFile, switchAttemptId: "resume-committed" },
			harness.ctx,
		);
		sendReasoningVisibilityControl(wsA, idA, tokenA, "successful-resume-fenced");
		await waitFor(
			() =>
				framesA.some(
					frame => frame.type === "control_command_result" && frame.requestId === "successful-resume-fenced",
				),
			4000,
			"successful-resume fenced control result",
		);
		expect(framesA.find(frame => frame.requestId === "successful-resume-fenced")).toMatchObject({ status: "error" });

		harness.sid = idB;
		activeSessionId = idB;
		harness.name = "Resumed Session";
		await harness.handlers.get("session_switch")!(
			{
				type: "session_switch",
				reason: "resume",
				previousSessionFile: harness.previousSessionFile(idA),
				previousSessionId: idA,
			},
			harness.ctx,
		);
		await waitFor(() => fs.existsSync(harness.endpoint(idB)), 4000, "resumed endpoint file");
		expect(fs.existsSync(harness.endpoint(idA))).toBe(false);

		// A stale rollback after the committed stop/start cannot resurrect A.
		await harness.handlers.get("session_switch_rollback")!(
			{
				type: "session_switch_rollback",
				reason: "resume",
				switchAttemptId: "resume-committed",
				outcome: "error",
				targetSessionFile,
				previousSessionFile: harness.previousSessionFile(idA),
				previousSessionId: idA,
			},
			harness.ctx,
		);
		const { frames: framesB, ws: wsB } = await connectFramesWithSocket(harness.endpoint(idB));
		const { token: tokenB } = readEndpoint(harness.endpoint(idB));
		sendReasoningVisibilityControl(wsB, idB, tokenB, "successful-resume-b-control");
		await waitFor(
			() =>
				framesB.some(
					frame => frame.type === "control_command_result" && frame.requestId === "successful-resume-b-control",
				),
			4000,
			"resumed session control result",
		);
		expect(framesB.find(frame => frame.requestId === "successful-resume-b-control")).toMatchObject({ status: "ok" });
		expect(visibilitySessions).toEqual([idB]);
	});
}, 30000);
