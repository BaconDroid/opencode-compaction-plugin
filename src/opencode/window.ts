/**
 * Reads the request model's input window from the host model catalog, so an
 * eviction threshold written as a share of that window can be resolved.
 *
 * The catalog is fetched on demand and cached per model: a session switches
 * model rarely, and the transform hook runs on every request.
 */

import { modelWindow } from "../core/window.js";
import type { PluginContext } from "../types.js";

/** How long a resolved window stays trusted before the catalog is read again. */
const WINDOW_CACHE_TTL_MS = 5 * 60 * 1000;

export type WindowResolver = (model: {
	providerID: string;
	id: string;
}) => Promise<number | undefined>;

/**
 * A window lookup for `ctx.model.list()`. Never throws: a catalog that cannot be
 * read, or one that does not list the model, yields `undefined` and the caller
 * keeps its count fallback.
 */
export function createWindowResolver(ctx: PluginContext): WindowResolver {
	const windows = new Map<string, number | undefined>();
	let fetchedAt = 0;
	let inflight: Promise<void> | undefined;

	const fetchWindows = async (): Promise<void> => {
		const catalog = await ctx.model?.list?.();
		const records = catalog?.data ?? [];
		for (const record of records) {
			if (typeof record?.providerID !== "string" || typeof record.id !== "string") {
				continue;
			}
			windows.set(
				`${record.providerID}/${record.id}`,
				modelWindow(record.limit),
			);
		}
		fetchedAt = Date.now();
	};

	const refresh = async (): Promise<void> => {
		try {
			await fetchWindows();
		} catch {
			// A host without the catalog domain keeps the fallback; retry later.
			fetchedAt = Date.now();
		}
	};

	return async (model) => {
		if (!ctx.model?.list) return undefined;
		const key = `${model.providerID}/${model.id}`;
		if (!windows.has(key) && Date.now() - fetchedAt > WINDOW_CACHE_TTL_MS) {
			inflight ??= refresh().finally(() => {
				inflight = undefined;
			});
			await inflight;
		}
		return windows.get(key);
	};
}
