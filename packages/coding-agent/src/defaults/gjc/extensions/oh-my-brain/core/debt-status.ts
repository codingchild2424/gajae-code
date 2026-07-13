/**
 * Cognitive-debt status: how much debt has accrued and how much is repaid
 * (port of harness/debt_status.py).
 *
 * Operational definitions (deliberately simple):
 * - accrued  = number of triggered prompts (each detected blind delegation is
 *              a debt event: work happened the user may not fully understand)
 * - repaid   = number of correct graded outcomes
 * - outstanding = max(0, accrued - repaid)
 * - repay_ratio = repaid / accrued (1.0 when nothing accrued)
 */
import { readSequences } from "./kc-store";
import { readJsonl } from "./logs";
import type { OmbPaths } from "./paths";

export interface DebtStatus {
	accrued: number;
	repaid: number;
	attempts: number;
	outstanding: number;
	repayRatio: number;
}

export function computeStatus(paths: OmbPaths): DebtStatus {
	let accrued = 0;
	for (const rec of readJsonl(paths.assessmentsLog)) {
		if (rec.trigger) accrued += 1;
	}
	let repaid = 0;
	let attempts = 0;
	for (const row of readSequences(paths.sequencesCsv)) {
		attempts += 1;
		repaid += row.correct ? 1 : 0;
	}
	const outstanding = Math.max(0, accrued - repaid);
	return {
		accrued,
		repaid,
		attempts,
		outstanding,
		repayRatio: accrued ? Math.min(1, repaid / accrued) : 1,
	};
}

/** One-line status bar, e.g. `▮▮▮▮▮▮▯▯▯▯ debt: 2 outstanding · repaid 4/6 (67%)`. */
export function renderBar(status: DebtStatus, width = 10): string {
	if (status.accrued === 0) {
		return `${"▯".repeat(width)} no debt accrued yet · learning checks will track it here`;
	}
	const filled = Math.round(status.repayRatio * width);
	const bar = "▮".repeat(filled) + "▯".repeat(width - filled);
	return (
		`${bar} debt: ${status.outstanding} outstanding · ` +
		`repaid ${status.repaid}/${status.accrued} (${Math.round(100 * status.repayRatio)}%)`
	);
}
