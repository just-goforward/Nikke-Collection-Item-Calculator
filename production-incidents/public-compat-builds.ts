// The installed Stage U binding remains unchanged. It identifies the receiver, not an
// operator-configurable allowlist; changing either enrollment requires a new module.
export const deployedBuild = '670227ca951c6390ec4bfc94705f645378720de51edab254bafa3e5ec3a5f951';
export const previousBuild = '8a6d56d8b69b0871ea991040ca5bc9b12dcc945d2d28d948b37d0a8b08b80168';
export const candidateBuild = '4632bb9312f83b39b10cea7cbd3e1bf60ce9a8094c1f9377e5878d6a0509379a';
export const productionB1Build = 'ff3561d87364b2420f00cea10b8694132f9e0a69599caf104e2c112b170580f9';
export const productionB1NoConsentBuild = 'c2c4bc9925048af58980e732fc5364758c6c2a30cef5dcac4a3aa945f2bee93a';
export const productionB1FrontendSyncBuild = '6b755881a3a1534aec970aad6b2fd122bb0dac7b30720eb8f964078bf6822e30';
export const productionB1HideEvidenceBuild = '1fb7bc040f4e88cc0c8aec820db5c7e23adca4b375bb7c6f6c4f9c3e696d5c73';
export const productionB1StatsUxBuild = '35adc8b98279774e8af546b4654b61d83b5e88cc8000eb2fae6123616941c2e4';
export const productionB1StatsCopyBuild = '07a86e4a0b9ad125448e45424adc89e2a33644fe31761382c182b7b6c36b847d';
export const productionB1PnpmBuild = '5631d21f9f70f00ccfae60bbe853be99d02185f7306f5d1861fb764da867655c';
export const productionB1RootStatsGuardBuild = 'bd0f9d93dc75181aa17746b75aa5e94f9a60f2f62c111681915d71e52972617d';
export const productionB1ConditionalEmptyFactBuild = 'e9e2f332f9869b65f44bcb3e8ceb9e12e76916107752b7fb76fd04511802f854';

export type AcceptedPublicBuild =
  | typeof deployedBuild
  | typeof previousBuild
  | typeof candidateBuild
  | typeof productionB1Build
  | typeof productionB1NoConsentBuild
  | typeof productionB1FrontendSyncBuild
  | typeof productionB1HideEvidenceBuild
  | typeof productionB1StatsUxBuild
  | typeof productionB1StatsCopyBuild
  | typeof productionB1PnpmBuild
  | typeof productionB1RootStatsGuardBuild
  | typeof productionB1ConditionalEmptyFactBuild;

export function acceptsPublicBuild(binding: string, build: unknown): build is AcceptedPublicBuild {
  return binding === deployedBuild && (
    build === deployedBuild ||
    build === previousBuild ||
    build === candidateBuild ||
    build === productionB1Build ||
    build === productionB1NoConsentBuild ||
    build === productionB1FrontendSyncBuild ||
    build === productionB1HideEvidenceBuild ||
    build === productionB1StatsUxBuild ||
    build === productionB1StatsCopyBuild ||
    build === productionB1PnpmBuild ||
    build === productionB1RootStatsGuardBuild ||
    build === productionB1ConditionalEmptyFactBuild
  );
}

export function acceptsDeliveryBuild(binding: string, row: {build: string; reason: string; stage: string}) {
  // The original notify still validates reason/stage and enforces the complete send protocol.
  // Do not extend its canary/private exception to subsequent public builds.
  return acceptsPublicBuild(binding, row.build) &&
    (row.build === deployedBuild || (row.reason !== 'canary' && row.stage !== 'private'));
}
