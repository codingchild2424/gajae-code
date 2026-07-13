/**
 * SQLite-backed learner record for the oh-my-brain harness.
 *
 * Structured, frequently-queried state (outcomes, KC/question numbering,
 * assessments, preferences) lives in `.gjc/oh-my-brain/omb.db` (WAL mode,
 * same bun:sqlite pattern as gjc's history.db). Large append-only raw logs
 * (prompts.jsonl, interventions.jsonl) and generated HTML stay as files.
 *
 * The Python KT pipeline keeps its CSV contract: `exportSequencesCsv()`
 * writes the training file from the DB before each retrain.
 *
 * On first open, legacy file state (kt/data/kc.json + sequences.csv from the
 * original harness) is imported automatically, so existing learner records
 * survive the migration.
 */
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { QuestionRef, SequenceRow } from "./kc-store";
import { readSequences } from "./kc-store";
import type { OmbPaths } from "./paths";
import type { RubricResult } from "./rubric";

export interface AssessmentRow {
	ts: number;
	sessionId: string;
	score: number;
	trigger: boolean;
	dimensions: Record<string, boolean>;
}

function normalize(text: string): string {
	return text.toLowerCase().split(/\s+/).filter(Boolean).join(" ");
}

export class OmbDb {
	readonly path: string;
	#db: Database;

	constructor(dbPath: string) {
		this.path = dbPath;
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		this.#db = new Database(dbPath);
		this.#db.exec("PRAGMA journal_mode = WAL");
		this.#db.exec("PRAGMA busy_timeout = 5000");
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS kcs (
				id INTEGER PRIMARY KEY,
				name TEXT NOT NULL UNIQUE
			);
			CREATE TABLE IF NOT EXISTS questions (
				id INTEGER PRIMARY KEY,
				norm_text TEXT NOT NULL UNIQUE,
				kc_id INTEGER NOT NULL REFERENCES kcs(id)
			);
			CREATE TABLE IF NOT EXISTS outcomes (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				user_id TEXT NOT NULL,
				kc_id INTEGER NOT NULL,
				q_id INTEGER NOT NULL,
				correct INTEGER NOT NULL CHECK (correct IN (0, 1)),
				ts REAL NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_outcomes_user_ts ON outcomes(user_id, ts);
			CREATE INDEX IF NOT EXISTS idx_outcomes_kc ON outcomes(kc_id);
			CREATE TABLE IF NOT EXISTS assessments (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				ts REAL NOT NULL,
				session_id TEXT NOT NULL,
				score REAL NOT NULL,
				triggered INTEGER NOT NULL,
				dimensions TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS preferences (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
		`);
	}

	close(): void {
		this.#db.close();
	}

	// ------------------------------------------------------------- KC store

	/** Return a stable (kcId, qId) for this question, creating ids as needed. */
	assign(questionText: string, kcHint: string): QuestionRef {
		const norm = normalize(questionText);
		const hint = normalize(kcHint);
		const tx = this.#db.transaction(() => {
			const existing = this.#db
				.query<{ id: number; kc_id: number }, [string]>("SELECT id, kc_id FROM questions WHERE norm_text = ?")
				.get(norm);
			if (existing) return { kcId: existing.kc_id, qId: existing.id };
			let kc = this.#db.query<{ id: number }, [string]>("SELECT id FROM kcs WHERE name = ?").get(hint);
			if (!kc) {
				this.#db
					.query("INSERT INTO kcs (id, name) VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM kcs), ?)")
					.run(hint);
				kc = this.#db.query<{ id: number }, [string]>("SELECT id FROM kcs WHERE name = ?").get(hint);
			}
			if (!kc) throw new Error("kc insert failed");
			this.#db
				.query(
					"INSERT INTO questions (id, norm_text, kc_id) VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM questions), ?, ?)",
				)
				.run(norm, kc.id);
			const q = this.#db.query<{ id: number }, [string]>("SELECT id FROM questions WHERE norm_text = ?").get(norm);
			if (!q) throw new Error("question insert failed");
			return { kcId: kc.id, qId: q.id };
		});
		return tx();
	}

	/** Seed named KCs (idempotent). Returns total KC count. */
	seedKcs(names: readonly string[]): number {
		const tx = this.#db.transaction(() => {
			for (const name of names) {
				this.#db
					.query(
						"INSERT INTO kcs (id, name) VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM kcs), ?) ON CONFLICT(name) DO NOTHING",
					)
					.run(normalize(name));
			}
		});
		tx();
		return (this.#db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM kcs").get() as { n: number }).n;
	}

	kcNames(): Record<string, string> {
		const names: Record<string, string> = {};
		for (const row of this.#db.query<{ id: number; name: string }, []>("SELECT id, name FROM kcs").all()) {
			names[String(row.id)] = row.name;
		}
		return names;
	}

	kcIdByName(name: string): number | undefined {
		const row = this.#db.query<{ id: number }, [string]>("SELECT id FROM kcs WHERE name = ?").get(normalize(name));
		return row?.id;
	}

	// ------------------------------------------------------------- outcomes

	recordOutcome(userId: string, q: QuestionRef, correct: number, ts = Date.now() / 1000): void {
		if (correct !== 0 && correct !== 1) throw new Error(`correct must be 0 or 1, got ${correct}`);
		this.#db
			.query("INSERT INTO outcomes (user_id, kc_id, q_id, correct, ts) VALUES (?, ?, ?, ?, ?)")
			.run(userId, q.kcId, q.qId, correct, ts);
	}

	readOutcomes(): SequenceRow[] {
		return this.#db
			.query<{ user_id: string; kc_id: number; q_id: number; correct: number; ts: number }, []>(
				"SELECT user_id, kc_id, q_id, correct, ts FROM outcomes ORDER BY ts, id",
			)
			.all()
			.map(r => ({ userId: r.user_id, kcId: r.kc_id, qId: r.q_id, correct: r.correct, ts: r.ts }));
	}

	outcomeCount(): number {
		return (this.#db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM outcomes").get() as { n: number }).n;
	}

	repaidCount(): number {
		return (
			this.#db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM outcomes WHERE correct = 1").get() as {
				n: number;
			}
		).n;
	}

	/** Write the KT training CSV (same format the original harness used). */
	exportSequencesCsv(csvPath: string): number {
		const rows = this.readOutcomes();
		fs.mkdirSync(path.dirname(csvPath), { recursive: true });
		const body = rows.map(r => `${r.userId},${r.kcId},${r.qId},${r.correct},${r.ts}`).join("\n");
		fs.writeFileSync(csvPath, `user_id,kc_id,q_id,correct,ts\n${body}${rows.length ? "\n" : ""}`, "utf-8");
		return rows.length;
	}

	// ----------------------------------------------------------- assessments

	recordAssessment(sessionId: string, result: RubricResult, ts = Date.now() / 1000): void {
		this.#db
			.query("INSERT INTO assessments (ts, session_id, score, triggered, dimensions) VALUES (?, ?, ?, ?, ?)")
			.run(ts, sessionId, result.score, result.trigger ? 1 : 0, JSON.stringify(result.dimensions));
	}

	triggeredCount(): number {
		return (
			this.#db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM assessments WHERE triggered = 1").get() as {
				n: number;
			}
		).n;
	}

	readAssessments(limit = 50): AssessmentRow[] {
		return this.#db
			.query<{ ts: number; session_id: string; score: number; triggered: number; dimensions: string }, [number]>(
				"SELECT ts, session_id, score, triggered, dimensions FROM assessments ORDER BY ts DESC, id DESC LIMIT ?",
			)
			.all(limit)
			.map(r => ({
				ts: r.ts,
				sessionId: r.session_id,
				score: r.score,
				trigger: r.triggered === 1,
				dimensions: JSON.parse(r.dimensions),
			}))
			.reverse();
	}

	// ----------------------------------------------------------- preferences

	setPreference(key: string, value: string): void {
		this.#db
			.query(
				"INSERT INTO preferences (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			)
			.run(key, value);
	}

	getPreference(key: string): string | undefined {
		return this.#db.query<{ value: string }, [string]>("SELECT value FROM preferences WHERE key = ?").get(key)?.value;
	}

	// -------------------------------------------------------------- migration

	/**
	 * One-time import of legacy file state (kc.json + sequences.csv +
	 * assessments.jsonl). Runs only when the DB has no KCs and no outcomes;
	 * preserves legacy ids and debt-accrual continuity.
	 */
	importLegacyFiles(
		paths: OmbPaths,
	): { kcs: number; questions: number; outcomes: number; assessments: number } | undefined {
		const empty =
			(this.#db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM kcs").get() as { n: number }).n === 0 &&
			this.outcomeCount() === 0;
		if (!empty) return undefined;
		let kcs = 0;
		let questions = 0;
		let outcomes = 0;
		let assessments = 0;
		const tx = this.#db.transaction(() => {
			if (fs.existsSync(paths.kcJson)) {
				try {
					const data = JSON.parse(fs.readFileSync(paths.kcJson, "utf-8")) as {
						kcs?: Record<string, number>;
						questions?: Record<string, [number, number]>;
					};
					for (const [name, id] of Object.entries(data.kcs ?? {})) {
						this.#db.query("INSERT OR IGNORE INTO kcs (id, name) VALUES (?, ?)").run(id, normalize(name));
						kcs += 1;
					}
					for (const [norm, [kcId, qId]] of Object.entries(data.questions ?? {})) {
						this.#db
							.query("INSERT OR IGNORE INTO questions (id, norm_text, kc_id) VALUES (?, ?, ?)")
							.run(qId, norm, kcId);
						questions += 1;
					}
				} catch {
					// unreadable legacy store: start fresh
				}
			}
			for (const row of readSequences(paths.sequencesCsv)) {
				this.#db
					.query("INSERT INTO outcomes (user_id, kc_id, q_id, correct, ts) VALUES (?, ?, ?, ?, ?)")
					.run(row.userId, row.kcId, row.qId, row.correct, row.ts);
				outcomes += 1;
			}
			if (fs.existsSync(paths.assessmentsLog)) {
				for (const line of fs.readFileSync(paths.assessmentsLog, "utf-8").split("\n")) {
					if (!line.trim()) continue;
					try {
						const rec = JSON.parse(line) as {
							ts?: number;
							session_id?: string;
							score?: number;
							trigger?: boolean;
							dimensions?: Record<string, boolean>;
						};
						this.#db
							.query(
								"INSERT INTO assessments (ts, session_id, score, triggered, dimensions) VALUES (?, ?, ?, ?, ?)",
							)
							.run(
								rec.ts ?? 0,
								rec.session_id ?? "legacy",
								rec.score ?? 0,
								rec.trigger ? 1 : 0,
								JSON.stringify(rec.dimensions ?? {}),
							);
						assessments += 1;
					} catch {
						// skip malformed legacy lines
					}
				}
			}
		});
		tx();
		return { kcs, questions, outcomes, assessments };
	}
}
