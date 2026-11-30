import { defineConfig } from 'vite';
import productionRoot from './root-release.vite.config.ts';

// Explicit successor only. Keep the enrolled v1 release, isolated candidate and
// preview on their original profiles. This is a build capability, not an env toggle.
export default defineConfig({
  ...productionRoot,
  define: { ...productionRoot.define, __PRODUCTION_B_STATS_ENABLED__: 'true' },
});
