// worker.mjs and its transitive imports are private, hash-checked predecessor modules.
import prior from './worker.mjs';
import { previewStatsGateway } from './stats.mjs';
export default previewStatsGateway(prior);
