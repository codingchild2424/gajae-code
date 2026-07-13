import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as z from "zod/v4";
import { buildDashboard } from "../src/defaults/gjc/extensions/oh-my-brain/core/dashboard";
import { OmbDb } from "../src/defaults/gjc/extensions/oh-my-brain/core/db";
import { computeStatus, renderBar } from "../src/defaults/gjc/extensions/oh-my-brain/core/debt-status";
import {
	learningCheckDirective,
	MIDSESSION_TOOL_THRESHOLD,
	POLICY,
} from "../src/defaults/gjc/extensions/oh-my-brain/core/directives";
import { CATALOG } from "../src/defaults/gjc/extensions/oh-my-brain/core/kc-catalog";
import { appendPrompt, readJsonl } from "../src/defaults/gjc/extensions/oh-my-brain/core/logs";
import {
	estimateMastery,
	latestUserHistory,
	recentAccuracy,
} from "../src/defaults/gjc/extensions/oh-my-brain/core/mastery";
import { buildMaterialPage, slugify } from "../src/defaults/gjc/extensions/oh-my-brain/core/material-page";
import { type OmbPaths, resolveOmbPaths } from "../src/defaults/gjc/extensions/oh-my-brain/core/paths";
import { llmJudge, scorePrompt, TRIGGER_THRESHOLD } from "../src/defaults/gjc/extensions/oh-my-brain/core/rubric";
import { startStudyServer } from "../src/defaults/gjc/extensions/oh-my-brain/core/study-server";
import ohMyBrain from "../src/defaults/gjc/extensions/oh-my-brain/index";

let tmpDir: string;
let paths: OmbPaths;
let db: OmbDb;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-test-"));
	paths = resolveOmbPaths(tmpDir);
	db = new OmbDb(paths.dbFile);
});

afterEach(() => {
	db.close();
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

function fakeAssessment(trigger: boolean) {
	return {
		score: trigger ? 1 : 0,
		trigger,
		dimensions: {
			states_intent: false,
			states_constraints: false,
			states_verification: false,
			specific_target: false,
			understanding_seeking: false,
			answer_seeking: false,
		},
	};
}

describe("rubric (port of harness/debt_rubric.py)", () => {
	it("triggers on blind delegation", () => {
		const r = scorePrompt("just do it");
		expect(r.score).toBeGreaterThan(TRIGGER_THRESHOLD);
		expect(r.trigger).toBe(true);
	});

	it("does not trigger on an informed request", () => {
		const r = scorePrompt(
			"Fix the memory leak in rate_limiter.py because the request list grows forever; " +
				"verify with pytest tests/test_rate_limiter.py",
		);
		expect(r.trigger).toBe(false);
		expect(r.dimensions.states_intent).toBe(true);
		expect(r.dimensions.states_verification).toBe(true);
		expect(r.dimensions.specific_target).toBe(true);
	});

	it("never triggers on understanding-seeking prompts (DP1)", () => {
		const r = scorePrompt("explain this");
		expect(r.dimensions.understanding_seeking).toBe(true);
		expect(r.trigger).toBe(false);
	});

	it("handles Korean prompts", () => {
		expect(scorePrompt("나는 아무거나 개발하고 싶다").trigger).toBe(true);
		expect(scorePrompt("왜 이 코드가 동작하는지 설명해줘").trigger).toBe(false);
	});

	it("detects answer seeking", () => {
		expect(scorePrompt("just tell me the answer").dimensions.answer_seeking).toBe(true);
		expect(scorePrompt("정답 알려줘").dimensions.answer_seeking).toBe(true);
	});

	it("llmJudge uses judge verdict but keeps regex dimensions, and fails open", async () => {
		const positive = await llmJudge("do something", async () => "1");
		expect(positive.score).toBe(1);
		expect(positive.trigger).toBe(true);
		const negative = await llmJudge("do something", async () => "0");
		expect(negative.trigger).toBe(false);
		const failed = await llmJudge("do something", async () => {
			throw new Error("offline");
		});
		expect(failed.trigger).toBe(scorePrompt("do something").trigger);
	});
});

describe("OmbDb learner record (SQLite)", () => {
	it("assigns stable ids and shares KCs by normalized hint", () => {
		const a = db.assign("What is a race condition?", "Race Conditions");
		const b = db.assign("what is a RACE   condition?", "race conditions");
		expect(b).toEqual(a);
		const c = db.assign("How do locks prevent races?", "race conditions");
		expect(c.kcId).toBe(a.kcId);
		expect(c.qId).toBe(a.qId + 1);
	});

	it("persists across connections to the same file", () => {
		const a = db.assign("What is a race condition?", "race-conditions");
		const second = new OmbDb(paths.dbFile);
		try {
			expect(second.assign("What is a race condition?", "anything-else")).toEqual(a);
			expect(second.kcNames()[String(a.kcId)]).toBe("race-conditions");
		} finally {
			second.close();
		}
	});

	it("records outcomes and counts repaid/attempts", () => {
		const q = db.assign("q1", "kc-a");
		db.recordOutcome("local", q, 1);
		db.recordOutcome("local", q, 0);
		expect(db.outcomeCount()).toBe(2);
		expect(db.repaidCount()).toBe(1);
		const rows = db.readOutcomes();
		expect(rows.length).toBe(2);
		expect(rows[0].correct).toBe(1);
		expect(rows[1].correct).toBe(0);
		expect(rows[0].kcId).toBe(q.kcId);
	});

	it("rejects invalid correct values at the schema level", () => {
		const q = db.assign("q1", "kc-a");
		expect(() => db.recordOutcome("local", q, 5 as unknown as number)).toThrow();
	});

	it("stores assessments and counts triggered ones", () => {
		db.recordAssessment("s1", fakeAssessment(true));
		db.recordAssessment("s1", fakeAssessment(false));
		db.recordAssessment("s2", fakeAssessment(true));
		expect(db.triggeredCount()).toBe(2);
		const rows = db.readAssessments();
		expect(rows.length).toBe(3);
		expect(rows[0].sessionId).toBe("s1");
		expect(rows[0].dimensions.states_intent).toBe(false);
	});

	it("seeds the 100-KC catalog idempotently", () => {
		expect(CATALOG.length).toBe(100);
		expect(new Set(CATALOG).size).toBe(100);
		expect(db.seedKcs(CATALOG)).toBe(100);
		expect(db.seedKcs(CATALOG)).toBe(100);
		expect(db.kcIdByName("python-syntax-basics")).toBe(1);
		expect(db.kcIdByName("ml-data-leakage")).toBe(100);
		// new KCs continue after the catalog
		const q = db.assign("what is a novel thing?", "brand-new-concept");
		expect(q.kcId).toBe(101);
	});

	it("exports the KT training CSV in the legacy format", () => {
		const q = db.assign("q1", "kc-a");
		db.recordOutcome("alice", q, 1, 1000.5);
		db.recordOutcome("alice", q, 0, 1001.5);
		const csv = path.join(tmpDir, "out.csv");
		expect(db.exportSequencesCsv(csv)).toBe(2);
		const lines = fs.readFileSync(csv, "utf-8").trim().split("\n");
		expect(lines[0]).toBe("user_id,kc_id,q_id,correct,ts");
		expect(lines[1]).toBe(`alice,${q.kcId},${q.qId},1,1000.5`);
		expect(lines.length).toBe(3);
	});

	it("stores and updates preferences", () => {
		expect(db.getPreference("difficulty")).toBeUndefined();
		db.setPreference("difficulty", "hard");
		db.setPreference("difficulty", "easy");
		expect(db.getPreference("difficulty")).toBe("easy");
	});

	it("imports legacy kc.json + sequences.csv exactly once, preserving ids", () => {
		fs.mkdirSync(paths.ktDataDir, { recursive: true });
		fs.writeFileSync(
			paths.kcJson,
			JSON.stringify({
				kcs: { deadlocks: 7, "race-conditions": 9 },
				questions: { "what is a deadlock?": [7, 3] },
			}),
		);
		fs.writeFileSync(paths.sequencesCsv, "user_id,kc_id,q_id,correct,ts\nlocal,7,3,1,100.0\nlocal,9,4,0,101.0\n");
		const fresh = new OmbDb(path.join(tmpDir, "fresh.db"));
		try {
			const report = fresh.importLegacyFiles(paths);
			expect(report).toEqual({ kcs: 2, questions: 1, outcomes: 2, assessments: 0 });
			expect(fresh.kcIdByName("deadlocks")).toBe(7);
			expect(fresh.assign("What is a DEADLOCK?", "whatever")).toEqual({ kcId: 7, qId: 3 });
			expect(fresh.outcomeCount()).toBe(2);
			// second call is a no-op (DB no longer empty)
			expect(fresh.importLegacyFiles(paths)).toBeUndefined();
			expect(fresh.outcomeCount()).toBe(2);
		} finally {
			fresh.close();
		}
	});

	it("survives interleaved writers on the same file (WAL)", () => {
		const other = new OmbDb(paths.dbFile);
		try {
			const q1 = db.assign("q one", "kc-a");
			const q2 = other.assign("q two", "kc-b");
			expect(q2.kcId).not.toBe(q1.kcId);
			for (let i = 0; i < 25; i++) {
				(i % 2 ? db : other).recordOutcome("local", i % 2 ? q1 : q2, i % 3 === 0 ? 1 : 0);
			}
			expect(db.outcomeCount()).toBe(25);
			expect(other.outcomeCount()).toBe(25);
		} finally {
			other.close();
		}
	});
});

describe("debt status (SQLite-backed)", () => {
	it("computes accrued/repaid/outstanding and renders the bar", () => {
		for (const trigger of [true, true, true, false]) db.recordAssessment("s", fakeAssessment(trigger));
		const q = db.assign("q", "kc");
		db.recordOutcome("local", q, 1);
		db.recordOutcome("local", q, 0);
		const st = computeStatus(db);
		expect(st).toEqual({ accrued: 3, repaid: 1, attempts: 2, outstanding: 2, repayRatio: 1 / 3 });
		const bar = renderBar(st);
		expect(bar).toContain("debt: 2 outstanding");
		expect(bar).toContain("repaid 1/3");
	});

	it("renders the empty state", () => {
		const st = computeStatus(db);
		expect(st.repayRatio).toBe(1);
		expect(renderBar(st)).toContain("no debt accrued yet");
	});
});

describe("mastery fallback", () => {
	it("uses recent accuracy when no model exists", async () => {
		const q = db.assign("q", "kc-a");
		for (const c of [1, 1, 0, 1]) db.recordOutcome("local", q, c);
		const est = await estimateMastery(db, paths, q.kcId);
		expect(est.source).toBe("recent-accuracy");
		expect(est.value).toBeCloseTo(0.75);
		expect(est.recentCorrectStreak).toBe(1);
	});

	it("single-learner history uses only the latest user", () => {
		const rows = [
			{ userId: "a", kcId: 1, qId: 1, correct: 1, ts: 1 },
			{ userId: "b", kcId: 1, qId: 1, correct: 0, ts: 2 },
			{ userId: "b", kcId: 1, qId: 2, correct: 0, ts: 3 },
		];
		const hist = latestUserHistory(rows);
		expect(hist.length).toBe(2);
		expect(recentAccuracy(hist, 1).value).toBe(0);
	});
});

describe("material page + study server", () => {
	it("builds a self-contained page with recorded quiz", () => {
		const out = buildMaterialPage(paths, {
			title: "Race Conditions 101",
			kc: "race-conditions",
			bodyHtml: "<p>Two writers, one counter.</p>",
			questions: ["Why does the count drift?"],
			quizItems: [{ q: "What fixes it?", choices: ["a lock", "a sleep"], answer_idx: 0 }],
		});
		expect(path.basename(out)).toBe("race-conditions-101.html");
		const html = fs.readFileSync(out, "utf-8");
		expect(html).toContain("Two writers, one counter.");
		expect(html).toContain("Quiz (recorded)");
		expect(html).toContain("/record");
		expect(html).not.toContain("<script src=");
	});

	it("slugify matches the python behavior", () => {
		expect(slugify("Hello, World!  ")).toBe("hello-world");
	});

	it("records quiz outcomes into the DB via POST /record and serves learning files", async () => {
		fs.mkdirSync(paths.learningDir, { recursive: true });
		fs.writeFileSync(path.join(paths.learningDir, "dashboard.html"), "<html>dash</html>");
		const server = await startStudyServer(paths, db, { port: 18787 });
		try {
			const res = await fetch("http://127.0.0.1:18787/record", {
				method: "POST",
				body: JSON.stringify({ kc_hint: "race-conditions", question: "What fixes it?", correct: 1 }),
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as { ok: boolean; kc_id: number };
			expect(body.ok).toBe(true);
			const rows = db.readOutcomes();
			expect(rows.length).toBe(1);
			expect(rows[0].userId).toBe("local");
			expect(rows[0].correct).toBe(1);
			const page = await fetch("http://127.0.0.1:18787/dashboard.html");
			expect(await page.text()).toContain("dash");
			const traversal = await fetch("http://127.0.0.1:18787/../../secret");
			expect([403, 404]).toContain(traversal.status);
		} finally {
			server.close();
		}
	});
});

describe("dashboard", () => {
	it("renders debt card, KC table, and prompts from DB state", () => {
		appendPrompt(paths.promptsLog, "s", "fix it", tmpDir);
		const assessment = scorePrompt("fix it");
		db.recordAssessment("s", assessment);
		const q = db.assign("What is a deadlock?", "deadlocks");
		db.recordOutcome("local", q, 1);
		const out = buildDashboard(paths, db, { [String(q.kcId)]: 0.9 });
		const html = fs.readFileSync(out, "utf-8");
		expect(html).toContain("Cognitive debt");
		expect(html).toContain("deadlocks");
		expect(html).toContain("mastered");
		expect(html).toContain("fix it");
	});
});

describe("directives", () => {
	it("learning-check directive names missing dimensions and withholds answers", () => {
		const result = scorePrompt("just tell me the answer to make it work");
		const directive = learningCheckDirective(result);
		expect(directive).toContain("[oh-my-brain]");
		expect(directive).toContain("--- Learning check ---");
		if (result.dimensions.answer_seeking) {
			expect(directive).toContain("Socratic");
		}
	});

	it("mid-session threshold matches the original hook default", () => {
		expect(MIDSESSION_TOOL_THRESHOLD).toBe(15);
	});
});

describe("log helpers", () => {
	it("reads back appended JSONL and skips malformed lines", () => {
		const file = path.join(tmpDir, "x.jsonl");
		appendPrompt(file, "s1", "hello", tmpDir);
		fs.appendFileSync(file, "not json\n");
		appendPrompt(file, "s1", "world", tmpDir);
		const rows = readJsonl(file);
		expect(rows.length).toBe(2);
		expect(rows[1].prompt).toBe("world");
	});
});

// ---------------------------------------------------------------------------
// Extension integration: drive the real factory through a mock ExtensionAPI
// ---------------------------------------------------------------------------

interface MockPi {
	pi: Parameters<typeof ohMyBrain>[0];
	handlers: Map<string, (event: unknown, ctx: unknown) => unknown>;
	tools: Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>;
	commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
	sent: Array<{ message: Record<string, unknown>; options?: Record<string, unknown> }>;
	statuses: Map<string, string | undefined>;
	notifications: string[];
	ctx: Record<string, unknown>;
}

function makeMockPi(cwd: string): MockPi {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const sent: MockPi["sent"] = [];
	const statuses = new Map<string, string | undefined>();
	const notifications: string[] = [];
	const ctx = {
		cwd,
		hasUI: true,
		workflowGate: undefined,
		ui: {
			setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
			notify: (text: string) => notifications.push(text),
		},
	};
	const pi = {
		zod: z,
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler),
		registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
		registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, options),
		sendMessage: (message: Record<string, unknown>, options?: Record<string, unknown>) =>
			sent.push({ message, options }),
		exec: async () => ({ stdout: "", stderr: "", code: 1 }),
	} as unknown as Parameters<typeof ohMyBrain>[0];
	return { pi, handlers, tools, commands, sent, statuses, notifications, ctx };
}

describe("extension integration (mock ExtensionAPI)", () => {
	let mock: MockPi;

	beforeEach(() => {
		mock = makeMockPi(tmpDir);
		ohMyBrain(mock.pi);
		// mark onboarded so before_agent_start goes down the scoring path
		fs.mkdirSync(paths.logsDir, { recursive: true });
		fs.writeFileSync(paths.onboardedMarker, "shown\n");
		process.env.OMB_JUDGE = "regex";
	});

	afterEach(() => {
		delete process.env.OMB_JUDGE;
		// release the extension's own DB connection
		mock.handlers.get("session_shutdown")?.({}, mock.ctx);
	});

	it("registers the expected events, tools, and commands", () => {
		for (const event of [
			"session_start",
			"before_agent_start",
			"tool_execution_end",
			"agent_end",
			"session_shutdown",
		]) {
			expect(mock.handlers.has(event)).toBe(true);
		}
		for (const tool of ["omb_grade", "omb_material", "omb_mastery"]) {
			expect(mock.tools.has(tool)).toBe(true);
		}
		for (const command of ["omb-status", "omb-dashboard", "omb-study"]) {
			expect(mock.commands.has(command)).toBe(true);
		}
	});

	it("appends the policy to the system prompt every turn and injects a hidden directive on blind delegation", async () => {
		mock.handlers.get("session_start")?.({ type: "session_start" }, mock.ctx);
		const result = (await mock.handlers.get("before_agent_start")?.(
			{ type: "before_agent_start", prompt: "그냥 다 해줘", systemPrompt: ["base"] },
			mock.ctx,
		)) as { systemPrompt: string[]; message?: { customType: string; content: string; display: boolean } };
		expect(result.systemPrompt[0]).toBe("base");
		expect(result.systemPrompt[1]).toBe(POLICY);
		expect(result.message?.customType).toBe("oh-my-brain-directive");
		expect(result.message?.display).toBe(false);
		expect(result.message?.content).toContain("[oh-my-brain]");
		// assessment persisted in the DB
		const dbView = new OmbDb(paths.dbFile);
		try {
			expect(dbView.triggeredCount()).toBe(1);
		} finally {
			dbView.close();
		}
		// prompt logged to the JSONL file (large-log path stays on disk)
		expect(readJsonl(paths.promptsLog).length).toBe(1);
	});

	it("does not inject a directive for an informed prompt", async () => {
		mock.handlers.get("session_start")?.({ type: "session_start" }, mock.ctx);
		const result = (await mock.handlers.get("before_agent_start")?.(
			{
				type: "before_agent_start",
				prompt: "Fix the leak in pool.py because connections grow; verify with pytest tests/",
				systemPrompt: [],
			},
			mock.ctx,
		)) as { systemPrompt: string[]; message?: unknown };
		expect(result.message).toBeUndefined();
		expect(result.systemPrompt).toContain(POLICY);
	});

	it("delivers first-session onboarding exactly once", async () => {
		fs.rmSync(paths.onboardedMarker, { force: true });
		mock.handlers.get("session_start")?.({ type: "session_start" }, mock.ctx);
		const first = (await mock.handlers.get("before_agent_start")?.(
			{ type: "before_agent_start", prompt: "hello", systemPrompt: [] },
			mock.ctx,
		)) as { message?: { customType: string } };
		expect(first.message?.customType).toBe("oh-my-brain-onboarding");
		expect(fs.existsSync(paths.onboardedMarker)).toBe(true);
		const second = (await mock.handlers.get("before_agent_start")?.(
			{ type: "before_agent_start", prompt: "hello again", systemPrompt: [] },
			mock.ctx,
		)) as { message?: { customType?: string } };
		expect(second.message?.customType).not.toBe("oh-my-brain-onboarding");
	});

	it("steers a mid-session check-in exactly once after the tool-call threshold", () => {
		const handler = mock.handlers.get("tool_execution_end");
		for (let i = 0; i < MIDSESSION_TOOL_THRESHOLD + 5; i++) handler?.({ type: "tool_execution_end" }, mock.ctx);
		expect(mock.sent.length).toBe(1);
		expect(mock.sent[0].message.customType).toBe("oh-my-brain-checkin");
		expect(mock.sent[0].message.display).toBe(false);
		expect(mock.sent[0].options?.deliverAs).toBe("steer");
	});

	it("updates the status bar on session start and agent end", () => {
		mock.handlers.get("session_start")?.({ type: "session_start" }, mock.ctx);
		expect(mock.statuses.get("oh-my-brain")).toContain("no debt accrued yet");
		// accrue debt, then finish a turn: bar should reflect it
		const dbView = new OmbDb(paths.dbFile);
		try {
			dbView.recordAssessment("s", fakeAssessment(true));
		} finally {
			dbView.close();
		}
		mock.handlers.get("agent_end")?.({ type: "agent_end" }, mock.ctx);
		expect(mock.statuses.get("oh-my-brain")).toContain("1 outstanding");
	});

	it("suppresses the status bar in RPC/unattended contexts", () => {
		const rpcCtx = { ...mock.ctx, workflowGate: {} };
		mock.handlers.get("session_start")?.({ type: "session_start" }, rpcCtx);
		expect(mock.statuses.size).toBe(0);
		const headlessCtx = { ...mock.ctx, hasUI: false };
		mock.handlers.get("agent_end")?.({ type: "agent_end" }, headlessCtx);
		expect(mock.statuses.size).toBe(0);
	});

	it("omb_grade records the outcome, rebuilds the dashboard, and returns mastery", async () => {
		mock.handlers.get("session_start")?.({ type: "session_start" }, mock.ctx);
		const grade = mock.tools.get("omb_grade");
		const result = await grade?.execute(
			"call1",
			{ question: "What is a deadlock?", kc_hint: "deadlocks", correct: 1 },
			undefined,
			undefined,
			mock.ctx,
		);
		const payload = JSON.parse(result?.content[0].text ?? "{}");
		expect(payload.correct).toBe(1);
		expect(payload.kc_id).toBeGreaterThan(0);
		expect(payload.reminder).toContain("deepening resource");
		const dbView = new OmbDb(paths.dbFile);
		try {
			expect(dbView.outcomeCount()).toBe(1);
		} finally {
			dbView.close();
		}
		expect(fs.existsSync(paths.dashboardHtml)).toBe(true);
		const interventions = readJsonl(paths.interventionsLog);
		expect(interventions.length).toBe(1);
		expect(interventions[0].type).toBe("grade");
	});

	it("omb_mastery reports catalog KCs and unknown hints", async () => {
		mock.handlers.get("session_start")?.({ type: "session_start" }, mock.ctx);
		const masteryTool = mock.tools.get("omb_mastery");
		const known = JSON.parse(
			(await masteryTool?.execute("c1", { kc_hint: "race-conditions" }, undefined, undefined, mock.ctx))?.content[0]
				.text ?? "{}",
		);
		expect(known.known).toBe(true);
		expect(known.kc_id).toBeGreaterThan(0);
		const unknown = JSON.parse(
			(await masteryTool?.execute("c2", { kc_hint: "no-such-concept-xyz" }, undefined, undefined, mock.ctx))
				?.content[0].text ?? "{}",
		);
		expect(unknown.known).toBe(false);
	});

	it("omb_material builds a page and serves it through the study server", async () => {
		mock.handlers.get("session_start")?.({ type: "session_start" }, mock.ctx);
		const material = mock.tools.get("omb_material");
		const result = await material?.execute(
			"call1",
			{
				title: "Deadlocks 101",
				kc: "deadlocks",
				body_html: "<p>Circular waits.</p>",
				quiz_items: [{ q: "Break which condition?", choices: ["circular wait", "more RAM"], answer_idx: 0 }],
			},
			undefined,
			undefined,
			mock.ctx,
		);
		const payload = JSON.parse(result?.content[0].text ?? "{}");
		expect(String(payload.file)).toContain("deadlocks-101.html");
		try {
			if (String(payload.url).startsWith("http")) {
				const page = await fetch(payload.url);
				expect(page.status).toBe(200);
				expect(await page.text()).toContain("Circular waits.");
			}
		} finally {
			mock.handlers.get("session_shutdown")?.({}, mock.ctx);
		}
	});

	it("legacy file state is imported when the extension initializes", async () => {
		// fresh project dir with legacy files only
		const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-legacy-"));
		try {
			const legacyPaths = resolveOmbPaths(legacyDir);
			fs.mkdirSync(legacyPaths.ktDataDir, { recursive: true });
			fs.mkdirSync(legacyPaths.logsDir, { recursive: true });
			fs.writeFileSync(legacyPaths.onboardedMarker, "shown\n");
			fs.writeFileSync(legacyPaths.kcJson, JSON.stringify({ kcs: { deadlocks: 3 }, questions: { "q?": [3, 1] } }));
			fs.writeFileSync(legacyPaths.sequencesCsv, "user_id,kc_id,q_id,correct,ts\nlocal,3,1,1,100.0\n");
			fs.writeFileSync(
				legacyPaths.assessmentsLog,
				`${JSON.stringify({ ts: 99.0, session_id: "old", score: 1, trigger: true, dimensions: {} })}\n`,
			);
			const legacyMock = makeMockPi(legacyDir);
			ohMyBrain(legacyMock.pi);
			legacyMock.handlers.get("session_start")?.({ type: "session_start" }, legacyMock.ctx);
			// debt continuity: legacy accrual (1 triggered) and repayment (1 correct) both survive
			expect(legacyMock.statuses.get("oh-my-brain")).toContain("repaid 1/1");
			const dbView = new OmbDb(legacyPaths.dbFile);
			try {
				expect(dbView.outcomeCount()).toBe(1);
				expect(dbView.kcIdByName("deadlocks")).toBe(3);
			} finally {
				dbView.close();
			}
			legacyMock.handlers.get("session_shutdown")?.({}, legacyMock.ctx);
		} finally {
			fs.rmSync(legacyDir, { recursive: true, force: true });
		}
	});
});
