import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { peekStockForecast, warmStockForecast } from "./stockForecast";

const page = vi.hoisted(() => ({
	production: true,
	hidden: false,
	blocked: false,
	acquire: vi.fn(),
	peek: vi.fn(),
	pair: vi.fn(),
	legacyLease: vi.fn(),
	timedLease: vi.fn(),
	joint: vi.fn(),
}));
vi.mock("../lib/rootCandidate", () => ({
	get rootCandidate() {
		return page.production;
	},
}));
vi.mock("../lib/forecastBackoff", () => ({
	forecastHold: { blocked: () => page.blocked },
}));
vi.mock("../lib/previewJoint", () => ({
	readPreviewJoint: page.joint,
	PREPARATION_MARGIN_MS: 5000,
}));
vi.mock("../lib/runtimeForecast", () => ({
	previewLegacyForecast: {
		acquire: page.acquire,
		peek: page.peek,
		currentLease: page.legacyLease,
	},
	peekPreviewLegacyD0: page.pair,
	runtimeForecast: { currentLease: page.timedLease },
}));

const basis = {
	snapshot: { asOf: "2026-12-25T04:00:00.000Z" },
	publication: { pointer: {} },
};
const now = Date.parse(basis.snapshot.asOf) + 1_000;
const asOf = new Date(now).toISOString();
const signal = new AbortController().signal;
beforeEach(() => {
	page.production = true;
	page.hidden = false;
	page.blocked = false;
	vi.stubGlobal("document", page);
	vi.spyOn(Date, "now").mockReturnValue(now);
	page.acquire.mockResolvedValue(basis);
	page.peek.mockReturnValue(basis);
	page.pair.mockReturnValue({
		...basis,
		legacyD0: { timedOff: { pointer: {} } },
	});
	const lease = { until: performance.now() + 45_000, wallUntil: now + 45_000 };
	page.legacyLease.mockReturnValue(lease);
	page.timedLease.mockReturnValue(lease);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.resetAllMocks();
	vi.unstubAllGlobals();
});

test("root prepares only the primary and joint, then asks for a fresh view at click time", async () => {
	await warmStockForecast(signal);
	expect(page.acquire).toHaveBeenCalledOnce();
	expect(page.joint).toHaveBeenCalledExactlyOnceWith(
		basis.snapshot,
		basis.publication,
		signal,
		null,
		undefined,
		"prepare",
	);
	expect(peekStockForecast(asOf)?.rootConditional).toBe(true);
	expect(page.peek).toHaveBeenCalledExactlyOnceWith(asOf, false);
	expect(page.pair).not.toHaveBeenCalled();
	expect(page.timedLease).not.toHaveBeenCalled();
});
test("the calendar already prepared staging; both publication clocks must still allow admission", async () => {
	page.production = false;
	await warmStockForecast(signal);
	expect(page.acquire).not.toHaveBeenCalled();
	expect(peekStockForecast(asOf)?.legacyD0).toBeDefined();
	page.timedLease.mockReturnValueOnce({
		until: performance.now() + 50,
		wallUntil: now + 45_000,
	});
	expect(peekStockForecast(asOf)).toBeUndefined();
	page.legacyLease.mockReturnValueOnce({
		until: performance.now() + 45_000,
		wallUntil: now + 50,
	});
	expect(peekStockForecast(asOf)).toBeUndefined();
	expect(peekStockForecast(new Date(now + 1).toISOString())).toBeUndefined();
});
test("hidden, cancelled or rate-limited page loads do not start another request", async () => {
	page.hidden = true;
	await warmStockForecast(signal);
	page.hidden = false;
	page.blocked = true;
	await warmStockForecast(signal);
	expect(peekStockForecast(asOf)).toBeUndefined();
	page.blocked = false;
	await warmStockForecast(AbortSignal.abort());
	expect(page.acquire).not.toHaveBeenCalled();
	page.acquire.mockImplementationOnce(() => {
		page.hidden = true;
		return basis;
	});
	await warmStockForecast(signal);
	expect(page.joint).not.toHaveBeenCalled();
});
