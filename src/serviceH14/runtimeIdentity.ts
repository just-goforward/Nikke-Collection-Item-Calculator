import { SERVICE_H14_BUILD } from './generated/build.ts';
import native from './generated/native.json' with { type: 'json' };

function projectIdentity() {
  const { sourceManifest, ...build } = SERVICE_H14_BUILD;
  const { sources, toolchain, ...pin } = native;
  return { build, native: pin, cohortWindows: sources.some(s => s.path === 'rust/service-h14/src/supply/cohort_window_v1.rs') };
}

declare const __SERVICE_H14_RUNTIME_IDENTITY__: ReturnType<typeof projectIdentity>;
export const runtimeIdentity = typeof __SERVICE_H14_RUNTIME_IDENTITY__ === 'undefined'
  ? projectIdentity() : __SERVICE_H14_RUNTIME_IDENTITY__;
