/**
 * Mastery estimation with soft degradation.
 *
 * Primary path: the local AKT checkpoint queried through the bundled Python
 * KT pipeline (python/oh-my-brain-kt). Fallback path (no checkpoint, no
 * Python, any error): recent per-KC accuracy from sequences.csv — the same
 * degradation the original harness used.
 */
import * as fs from "node:fs";
import { readSequences, type SequenceRow } from "./kc-store";
import type { OmbPaths } from "./paths";

export interface MasteryEstimate {
	kcId: number;
	value: number;
	source: "akt-model" | "recent-accuracy" | "none";
	attempts: number;
	recentCorrectStreak: number;
}

/** History of the most recent user (single-learner view), capped at 64. */
export function latestUserHistory(rows: SequenceRow[]): SequenceRow[] {
	if (rows.length === 0) return [];
	const lastUser = rows[rows.length - 1].userId;
	const userRows = rows.filter(r => r.userId === lastUser);
	return (userRows.length ? userRows : rows).slice(-64);
}

export function recentAccuracy(rows: SequenceRow[], kcId: number): { value: number; attempts: number } {
	const kcRows = rows.filter(r => r.kcId === kcId).slice(-8);
	if (kcRows.length === 0) return { value: 0, attempts: 0 };
	const correct = kcRows.reduce((n, r) => n + (r.correct ? 1 : 0), 0);
	return { value: correct / kcRows.length, attempts: kcRows.length };
}

function correctStreak(rows: SequenceRow[], kcId: number): number {
	let streak = 0;
	for (let i = rows.length - 1; i >= 0; i--) {
		if (rows[i].kcId !== kcId) continue;
		if (!rows[i].correct) break;
		streak += 1;
	}
	return streak;
}

export type PythonExec = (
	command: string,
	args: string[],
	options?: { cwd?: string; env?: Record<string, string>; timeout?: number },
) => Promise<{ stdout: string; stderr: string; code: number | null }>;

/**
 * Query the AKT model via the bundled Python pipeline. Returns null on any
 * failure so callers can fall back to recent accuracy (fail-open).
 */
export async function aktMastery(
	exec: PythonExec,
	ktDir: string,
	checkpoint: string,
	history: Array<[number, number]>,
	kcId: number,
): Promise<number | null> {
	try {
		if (!fs.existsSync(checkpoint)) return null;
		const code =
			"import json,sys\n" +
			"from kt.train import mastery\n" +
			"payload=json.loads(sys.argv[1])\n" +
			"print(mastery(payload['ckpt'], history=[tuple(h) for h in payload['history']], kc_id=payload['kc']))";
		const payload = JSON.stringify({ ckpt: checkpoint, history, kc: kcId });
		const result = await exec("python3", ["-c", code, payload], {
			cwd: ktDir,
			timeout: 20_000,
		});
		if (result.code !== 0) return null;
		const value = Number.parseFloat(result.stdout.trim());
		return Number.isFinite(value) ? value : null;
	} catch {
		return null;
	}
}

/** Best-available mastery estimate for one KC (model first, accuracy fallback). */
export async function estimateMastery(
	paths: OmbPaths,
	kcId: number,
	options?: { exec?: PythonExec; ktDir?: string },
): Promise<MasteryEstimate> {
	const rows = readSequences(paths.sequencesCsv);
	const history = latestUserHistory(rows);
	const acc = recentAccuracy(history, kcId);
	const streak = correctStreak(history, kcId);
	if (options?.exec && options.ktDir) {
		const model = await aktMastery(
			options.exec,
			options.ktDir,
			paths.aktCheckpoint,
			history.map(r => [r.kcId, r.correct] as [number, number]),
			kcId,
		);
		if (model !== null) {
			return { kcId, value: model, source: "akt-model", attempts: acc.attempts, recentCorrectStreak: streak };
		}
	}
	if (acc.attempts > 0) {
		return { kcId, value: acc.value, source: "recent-accuracy", attempts: acc.attempts, recentCorrectStreak: streak };
	}
	return { kcId, value: 0, source: "none", attempts: 0, recentCorrectStreak: 0 };
}
