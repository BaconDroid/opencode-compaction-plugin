/**
 * Model windows and the eviction threshold.
 *
 * `eviction.thresholdTokens` accepts a token count or a share of the model's
 * context window ("20%"). A count suits the one window it was measured on; a
 * share follows every model the session can switch to, so a small window is not
 * asked to hold a budget sized for a large one.
 */

/** The budget eviction falls back to when no threshold is set. */
export const DEFAULT_EVICTION_TOKENS = 200000;

export interface ModelLimit {
	context?: number;
	input?: number;
}

/**
 * The input window of a model: `limit.input` when set, capped at
 * `limit.context`. A model that publishes only one of them uses that one, and a
 * model that publishes neither has no window this plugin can size a share from.
 */
export function modelWindow(limit: ModelLimit | undefined): number | undefined {
	if (!limit) return undefined;
	const sizes = [limit.context, limit.input].filter(
		(value): value is number =>
			typeof value === "number" && Number.isFinite(value) && value > 0,
	);
	return sizes.length > 0 ? Math.min(...sizes) : undefined;
}

/** The share of a window that a `"20%"` string names, as a fraction; `undefined` for anything else. */
export function parseShare(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const match = /^(\d+(?:\.\d+)?)%$/.exec(value);
	if (!match) return undefined;
	const percent = Number(match[1]);
	return percent > 0 && percent <= 100 ? percent / 100 : undefined;
}

/**
 * The token budget eviction trims down to.
 *
 * A share needs the window to mean anything; without one the count fallback
 * applies, because a host that cannot name the model's window must keep the
 * behaviour it had before the share was configured.
 */
export function resolveThreshold(
	thresholdTokens: number | string | undefined,
	window: number | undefined,
	fallback: number = DEFAULT_EVICTION_TOKENS,
): number {
	if (
		typeof thresholdTokens === "number" &&
		Number.isFinite(thresholdTokens) &&
		thresholdTokens >= 0
	) {
		return thresholdTokens;
	}
	const share = parseShare(thresholdTokens);
	if (share === undefined || window === undefined) return fallback;
	return Math.round(window * share);
}
