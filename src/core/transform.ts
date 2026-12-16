/**
 * The `experimental.chat.messages.transform` pipeline: applies the queued
 * compress requests, then dedup, error purge and graduated eviction — before
 * OpenCode's own truncation.
 */

import { getRecentTurnIndices } from "./messages.js";
import {
	applyCascadePurge,
	applyDedup,
	applyPurgeErrors,
} from "./strategies.js";
import { applyEviction, estimateTokens } from "./eviction.js";
import { resolveThreshold } from "./window.js";
import { applyPendingRequests, type RequestDeps } from "./requests.js";
import {
	buildScorerEstimator,
	SCORER_BUDGET_GATE,
	type ScorerEstimator,
} from "./scorer.js";
import type { Scorer } from "./adapters.js";
import type { Message } from "../types.js";

export interface TransformDeps extends RequestDeps {
	/** Optional residual/perplexity scorer; absent > heuristic estimate. */
	scorer?: Scorer;
	/** Max distinct texts scored per transform when `scorer` is set. */
	scorerMaxSamples?: number;
	/**
	 * The request model's input window. Needed when the eviction threshold is a
	 * share of it; absent leaves the configured share at its count fallback.
	 */
	windowTokens?: number;
}

/**
 * Run the transform pipeline in place: compress, then dedup, error purge and
 * graduated eviction.
 */
export async function applyTransform(
	messages: Message[],
	deps: TransformDeps,
): Promise<void> {
	applyPendingRequests(messages, deps);

	const { config, logger } = deps;

	if (config.dedup?.enabled) {
		const deduped = applyDedup(messages, config);
		if (deduped > 0) logger.info("dedup applied", { count: deduped });
	}

	if (config.purgeErrors?.enabled) {
		const purgeTurns = config.purgeErrors.turns ?? 4;
		const purgeProtected = getRecentTurnIndices(messages, purgeTurns);
		const purgedCallIds = new Set<string>();
		const purged = applyPurgeErrors(
			messages,
			config,
			purgeProtected,
			purgedCallIds,
		);
		if (purged > 0) logger.info("error purge applied", { count: purged });

		if ((config.purgeErrors.cascade ?? true) && purgedCallIds.size > 0) {
			const cascaded = applyCascadePurge(
				messages,
				purgedCallIds,
				purgeProtected,
			);
			if (cascaded > 0) {
				logger.info("cascade purge applied", { count: cascaded });
			}
		}
	}

	// Runs last: content-addressed, never evicts user turns or the prologue.
	if (config.eviction?.enabled) {
		const thresholdTokens = resolveThreshold(
			config.eviction.thresholdTokens,
			deps.windowTokens,
		);
		// Clamped so a trim target above the trigger cannot turn one eviction into a no-op.
		const trimToTokens =
			config.eviction.trimToTokens === undefined
				? undefined
				: Math.min(
						resolveThreshold(config.eviction.trimToTokens, deps.windowTokens),
						thresholdTokens,
					);
		// Optional scorer adapter: calibrate the budget estimate. Only
		// consult it near the budget — far below it eviction will not run, so a
		// model-backed scorer would be a wasted round-trip. Any error falls back
		// to the heuristic `estimateTokens` (fail-open).
		let scorerEstimator: ScorerEstimator | undefined;
		if (
			deps.scorer &&
			estimateTokens(messages) >= thresholdTokens * SCORER_BUDGET_GATE
		) {
			try {
				scorerEstimator = await buildScorerEstimator(
					deps.scorer,
					messages,
					deps.scorerMaxSamples,
				);
			} catch (error) {
				logger.warn("scorer adapter failed; using heuristic estimate", {
					error: String(error),
				});
			}
		}
		const { removed, evictedIds } = applyEviction(messages, {
			enabled: true,
			thresholdTokens,
			trimToTokens,
			levels: config.eviction.levels,
			protectPrologue: config.eviction.protectPrologue ?? true,
			resolveText: scorerEstimator?.resolveText,
		});
		if (removed > 0) {
			logger.info("eviction applied", { removed, ids: evictedIds.length });
		}
	}
}
