import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildDashboard } from "../src/defaults/gjc/extensions/oh-my-brain/core/dashboard";
import { computeStatus, renderBar } from "../src/defaults/gjc/extensions/oh-my-brain/core/debt-status";
import {
	learningCheckDirective,
	MIDSESSION_TOOL_THRESHOLD,
} from "../src/defaults/gjc/extensions/oh-my-brain/core/directives";
import { CATALOG, seedStore } from "../src/defaults/gjc/extensions/oh-my-brain/core/kc-catalog";
import { KCStore, readSequences } from "../src/defaults/gjc/extensions/oh-my-brain/core/kc-store";
import { appendAssessment, appendPrompt, readJsonl } from "../src/defaults/gjc/extensions/oh-my-brain/core/logs";
import {
	estimateMastery,
	latestUserHistory,
	recentAccuracy,
} from "../src/defaults/gjc/extensions/oh-my-brain/core/mastery";
import { buildMaterialPage, slugify } from "../src/defaults/gjc/extensions/oh-my-brain/core/material-page";
import { resolveOmbPaths } from "../src/defaults/gjc/extensions/oh-my-brain/core/paths";
import { llmJudge, scorePrompt, TRIGGER_THRESHOLD } from "../src/defaults/gjc/extensions/oh-my-brain/core/rubric";
import { startStudyServer } from "../src/defaults/gjc/extensions/oh-my-brain/core/study-server";

let tmpDir: string;

beforeEach(() => {
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omb-test-"));
});

afterEach(() => {
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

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
		const blind = scorePrompt("나는 아무거나 개발하고 싶다");
		expect(blind.trigger).toBe(true);
		const understanding = scorePrompt("왜 이 코드가 동작하는지 설명해줘");
		expect(understanding.trigger).toBe(false);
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

describe("KC store (port of harness/kc_map.py)", () => {
	it("assigns stable ids and shares KCs by normalized hint", () => {
		const paths = resolveOmbPaths(tmpDir);
		const store = new KCStore(paths.kcJson);
		const a = store.assign("What is a race condition?", "Race Conditions");
		const b = store.assign("what is a RACE   condition?", "race conditions");
		expect(b).toEqual(a);
		const c = store.assign("How do locks prevent races?", "race conditions");
		expect(c.kcId).toBe(a.kcId);
		expect(c.qId).toBe(a.qId + 1);
		// persisted across instances
		const reloaded = new KCStore(paths.kcJson);
		expect(reloaded.assign("What is a race condition?", "anything").kcId).toBe(a.kcId);
	});

	it("records outcomes as CSV with header", () => {
		const paths = resolveOmbPaths(tmpDir);
		const store = new KCStore(paths.kcJson);
		const q = store.assign("q1", "kc-a");
		store.recordOutcome(paths.sequencesCsv, "local", q, 1);
		store.recordOutcome(paths.sequencesCsv, "local", q, 0);
		const rows = readSequences(paths.sequencesCsv);
		expect(rows.length).toBe(2);
		expect(rows[0].correct).toBe(1);
		expect(rows[1].correct).toBe(0);
		expect(rows[0].kcId).toBe(q.kcId);
	});
});

describe("KC catalog", () => {
	it("holds 100 unique names and seeds idempotently", () => {
		expect(CATALOG.length).toBe(100);
		expect(new Set(CATALOG).size).toBe(100);
		const kcJson = path.join(tmpDir, "kc.json");
		expect(seedStore(kcJson)).toBe(100);
		expect(seedStore(kcJson)).toBe(100);
		const data = JSON.parse(fs.readFileSync(kcJson, "utf-8"));
		expect(data.kcs["python-syntax-basics"]).toBe(1);
		expect(data.kcs["ml-data-leakage"]).toBe(100);
	});
});

describe("debt status (port of harness/debt_status.py)", () => {
	it("computes accrued/repaid/outstanding and renders the bar", () => {
		const paths = resolveOmbPaths(tmpDir);
		for (const trigger of [true, true, true, false]) {
			appendAssessment(paths.assessmentsLog, "s", {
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
			});
		}
		const store = new KCStore(paths.kcJson);
		const q = store.assign("q", "kc");
		store.recordOutcome(paths.sequencesCsv, "local", q, 1);
		store.recordOutcome(paths.sequencesCsv, "local", q, 0);
		const st = computeStatus(paths);
		expect(st.accrued).toBe(3);
		expect(st.repaid).toBe(1);
		expect(st.attempts).toBe(2);
		expect(st.outstanding).toBe(2);
		const bar = renderBar(st);
		expect(bar).toContain("debt: 2 outstanding");
		expect(bar).toContain("repaid 1/3");
	});

	it("renders the empty state", () => {
		const st = computeStatus(resolveOmbPaths(tmpDir));
		expect(st.repayRatio).toBe(1);
		expect(renderBar(st)).toContain("no debt accrued yet");
	});
});

describe("mastery fallback", () => {
	it("uses recent accuracy when no model exists", async () => {
		const paths = resolveOmbPaths(tmpDir);
		const store = new KCStore(paths.kcJson);
		const q = store.assign("q", "kc-a");
		for (const c of [1, 1, 0, 1]) store.recordOutcome(paths.sequencesCsv, "local", q, c);
		const est = await estimateMastery(paths, q.kcId);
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
		const paths = resolveOmbPaths(tmpDir);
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

	it("records quiz outcomes via POST /record and serves learning files", async () => {
		const paths = resolveOmbPaths(tmpDir);
		fs.mkdirSync(paths.learningDir, { recursive: true });
		fs.writeFileSync(path.join(paths.learningDir, "dashboard.html"), "<html>dash</html>");
		const server = await startStudyServer(paths, { port: 18787 });
		try {
			const res = await fetch("http://127.0.0.1:18787/record", {
				method: "POST",
				body: JSON.stringify({ kc_hint: "race-conditions", question: "What fixes it?", correct: 1 }),
			});
			expect(res.status).toBe(200);
			const body = (await res.json()) as { ok: boolean; kc_id: number };
			expect(body.ok).toBe(true);
			const rows = readSequences(paths.sequencesCsv);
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
	it("renders debt card, KC table, and prompts from state", () => {
		const paths = resolveOmbPaths(tmpDir);
		appendPrompt(paths.promptsLog, "s", "fix it", tmpDir);
		appendAssessment(paths.assessmentsLog, "s", scorePrompt("fix it"));
		const store = new KCStore(paths.kcJson);
		const q = store.assign("What is a deadlock?", "deadlocks");
		store.recordOutcome(paths.sequencesCsv, "local", q, 1);
		const out = buildDashboard(paths, { [String(q.kcId)]: 0.9 });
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
