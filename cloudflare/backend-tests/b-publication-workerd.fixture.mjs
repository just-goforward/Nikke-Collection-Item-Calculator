import { OutcomeAnalyticsError } from '../../shared/decisionOutcomeV4.ts';
import { resetBOutcomePublicationCacheForTests, resolveBOutcomePublication } from '../src/b-outcome-publication.ts';

export default {
  async fetch(request) {
    const { reference, trust, now, reset } = await request.json();
    if (reset) resetBOutcomePublicationCacheForTests();
    try {
      // Substitute only the fixture's public keys and clock. The resolver uses
      // its default global fetch, including workerd's native RequestInit checks.
      const result = await resolveBOutcomePublication(reference,
        { maxPublicRows: 1000, maxPublicBytes: 1_000_000 }, trust, undefined, () => now);
      return Response.json({ contentHash: result.publication.contentHash, statementHash: result.normalizedDigest });
    } catch (error) {
      if (!(error instanceof OutcomeAnalyticsError)) throw error;
      return Response.json({ error: error.message }, { status: error.status });
    }
  },
};
