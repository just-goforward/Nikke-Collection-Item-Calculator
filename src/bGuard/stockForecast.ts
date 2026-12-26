import type { PublicationBytes } from "../../shared/forecastPublicationBytes";
import type { prepareServiceForecast } from "../hooks/serviceCertifiedForecast";
import { forecastHold } from "../lib/forecastBackoff";
import { PREPARATION_MARGIN_MS, readPreviewJoint } from "../lib/previewJoint";
import { rootCandidate } from "../lib/rootCandidate";
import {
	peekPreviewLegacyD0,
	previewLegacyForecast,
	runtimeForecast,
} from "../lib/runtimeForecast";

// Staging already reads these publications for its live calendar. The root
// calculator has no calendar, so prepare them once, without loading a solver.
export async function warmStockForecast(signal: AbortSignal) {
	if (
		!rootCandidate ||
		signal.aborted ||
		document.hidden ||
		forecastHold.blocked()
	)
		return;
	const basis = await previewLegacyForecast.acquire(
		new Date().toISOString(),
		true,
	);
	if (!basis || signal.aborted || document.hidden) return;
	await readPreviewJoint(
		basis.snapshot,
		basis.publication,
		signal,
		null,
		undefined,
		"prepare",
	);
}

function usable(client: typeof runtimeForecast, publication: PublicationBytes) {
	const lease = client.currentLease(publication);
	return (
		lease &&
		lease.until - performance.now() > PREPARATION_MARGIN_MS &&
		lease.wallUntil - Date.now() > PREPARATION_MARGIN_MS
	);
}

/** Only accept current, verified primary bytes. Rebuild the view at click time. */
export function peekStockForecast(
	asOf: string,
): Awaited<ReturnType<typeof prepareServiceForecast>> | undefined {
	if (
		document.hidden ||
		forecastHold.blocked() ||
		!(Date.parse(asOf) <= Date.now())
	)
		return;
	if (rootCandidate) {
		const basis = previewLegacyForecast.peek(asOf, false);
		if (basis && usable(previewLegacyForecast, basis.publication))
			return { ...basis, rootConditional: true };
	} else {
		const pair = peekPreviewLegacyD0(asOf);
		if (
			pair &&
			usable(previewLegacyForecast, pair.publication) &&
			usable(runtimeForecast, pair.legacyD0.timedOff)
		)
			return pair;
	}
}
