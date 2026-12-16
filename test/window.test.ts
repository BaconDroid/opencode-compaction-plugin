import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { join } from "node:path";
import {
	DEFAULT_EVICTION_TOKENS,
	modelWindow,
	parseShare,
	resolveThreshold,
} from "../src/core/window.ts";
import { applyTransform } from "../src/core/transform.ts";
import { mergeConfig } from "../src/config/config.ts";
import { CompressionStore } from "../src/core/compress.ts";
import { REASONING_MARKER } from "../src/core/markers.ts";
import { recordingLogger, makeTmpSetup } from "./helpers.ts";
import { callHook, contextEvent, setupPlugin } from "./harness.ts";

describe("modelWindow()", () => {
	it("caps the input limit at the context limit", () => {
		expect(modelWindow({ context: 1000000, input: 262144 })).toBe(262144);
		expect(modelWindow({ context: 262144, input: 1000000 })).toBe(262144);
	});

	it("uses the only limit the model publishes", () => {
		expect(modelWindow({ context: 200000 })).toBe(200000);
		expect(modelWindow({ input: 128000 })).toBe(128000);
	});

	it("has no window when the model publishes neither", () => {
		expect(modelWindow(undefined)).toBeUndefined();
		expect(modelWindow({})).toBeUndefined();
		expect(modelWindow({ context: 0 })).toBeUndefined();
	});
});

describe("parseShare()", () => {
	it("reads a share of the window", () => {
		expect(parseShare("20%")).toBe(0.2);
		expect(parseShare("12.5%")).toBeCloseTo(0.125, 6);
		expect(parseShare("100%")).toBe(1);
	});

	it("rejects anything that is not a share", () => {
		for (const value of [
			"20",
			"0%",
			"101%",
			"20 %",
			"%20",
			"twenty%",
			20,
			null,
			undefined,
			{ percent: 20 },
		]) {
			expect(parseShare(value)).toBeUndefined();
		}
	});
});

describe("resolveThreshold()", () => {
	it("keeps a token count as it is", () => {
		expect(resolveThreshold(800000, 1000000)).toBe(800000);
		expect(resolveThreshold(0, 1000000)).toBe(0);
	});

	it("sizes a share from the window", () => {
		expect(resolveThreshold("20%", 1000000)).toBe(200000);
		expect(resolveThreshold("20%", 1048576)).toBe(209715);
	});

	it("falls back to the count default without a window", () => {
		expect(resolveThreshold("20%", undefined)).toBe(DEFAULT_EVICTION_TOKENS);
		expect(resolveThreshold(undefined, undefined)).toBe(DEFAULT_EVICTION_TOKENS);
	});
});

describe("the configured threshold", () => {
	it("keeps a share in its string form", () => {
		const config = mergeConfig({ eviction: { thresholdTokens: "20%" } });
		expect(config.eviction.thresholdTokens).toBe("20%");
	});

	it("drops a share that is not one, so the default count applies", () => {
		const config = mergeConfig({ eviction: { thresholdTokens: "20" } });
		expect(config.eviction.thresholdTokens).toBe(DEFAULT_EVICTION_TOKENS);
	});
});

describe("eviction sized by a share (transform)", () => {	// 4000 Latin chars ~ 1000 tokens; the reasoning level replaces the text with
	// its marker, so a part that keeps its text was not evicted.
	const bigContext = () => [
		{ info: { role: "assistant" }, parts: [{ type: "reasoning", text: "x".repeat(4000) }] },
		{ info: { role: "assistant" }, parts: [{ type: "text", text: "current turn" }] },
	];
	const config = mergeConfig({
		dedup: { enabled: false },
		purgeErrors: { enabled: false },
		eviction: {
			enabled: true,
			thresholdTokens: "20%",
			levels: ["reasoning"],
			protectPrologue: false,
		},
	});
	const deps = (windowTokens: number | undefined) => ({
		config,
		logger: recordingLogger().logger,
		compressions: new CompressionStore(),
		windowTokens,
	});

	it("evicts above a fifth of a small window", async () => {
		const messages = bigContext() as any;
		await applyTransform(messages, deps(1000));
		expect(messages[0].parts[0].text).toBe(REASONING_MARKER);
	});

	it("keeps the same context under a fifth of a large window", async () => {
		const messages = bigContext() as any;
		await applyTransform(messages, deps(10000));
		expect(messages[0].parts[0].text).toBe("x".repeat(4000));
	});

	it("keeps the count fallback when the window is unknown", async () => {
		const messages = bigContext() as any;
		await applyTransform(messages, deps(undefined));
		expect(messages[0].parts[0].text).toBe("x".repeat(4000));
	});
});

describe("the catalog lookup (plugin wiring)", () => {
	const TMP_DIR = join(import.meta.dirname, "__tmp_window_test");
	const { setup: setupTmp, cleanup: cleanupTmp } = makeTmpSetup(TMP_DIR);

	beforeEach(setupTmp);
	afterEach(cleanupTmp);

	const reasoning = () => [
		{ info: { role: "assistant" }, parts: [{ type: "reasoning", text: "x".repeat(4000) }] },
		{ info: { role: "assistant" }, parts: [{ type: "text", text: "current turn" }] },
	];
	const catalog = (context: number, calls: { count: number }) => ({
		model: {
			list: async () => {
				calls.count++;
				return {
					data: [{ providerID: "opencode", id: "test-model", limit: { context } }],
				};
			},
		},
	});
	const run = async (options: unknown, overrides: Record<string, any>) => {
		const harness = await setupPlugin(TMP_DIR, options, overrides);
		const messages = reasoning() as any;
		await callHook(harness, "context", contextEvent("sess", messages));
		return messages;
	};

	it("sizes the threshold from the window the catalog reports", async () => {
		const calls = { count: 0 };
		const messages = await run(
			{
				eviction: { thresholdTokens: "20%", levels: ["reasoning"], protectPrologue: false },
			},
			catalog(1000, calls),
		);
		expect(messages[0].parts[0].text).toBe(REASONING_MARKER);
		expect(calls.count).toBe(1);
	});

	it("leaves the same context alone under a wider window", async () => {
		const calls = { count: 0 };
		const messages = await run(
			{
				eviction: { thresholdTokens: "20%", levels: ["reasoning"], protectPrologue: false },
			},
			catalog(10000, calls),
		);
		expect(messages[0].parts[0].text).toBe("x".repeat(4000));
	});

	it("does not read the catalog for a token count", async () => {
		const calls = { count: 0 };
		await run(
			{
				eviction: { thresholdTokens: 500, levels: ["reasoning"], protectPrologue: false },
			},
			catalog(1000, calls),
		);
		expect(calls.count).toBe(0);
	});

	it("keeps the count fallback when the host publishes no catalog", async () => {
		const messages = await run(
			{
				eviction: { thresholdTokens: "20%", levels: ["reasoning"], protectPrologue: false },
			},
			{ model: undefined },
		);
		expect(messages[0].parts[0].text).toBe("x".repeat(4000));
	});
});
