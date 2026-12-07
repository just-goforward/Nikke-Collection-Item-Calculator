// The installed Stage U binding remains unchanged. It identifies the receiver, not an
// operator-configurable allowlist; changing either enrollment requires a new module.
export const deployedBuild = '670227ca951c6390ec4bfc94705f645378720de51edab254bafa3e5ec3a5f951';
export const candidateBuild = 'd7116029fef79b8059e8518dcde013394a9d9923b34350156feb1719d02fd439';

export function acceptsPublicBuild(binding: string, build: unknown): build is typeof deployedBuild | typeof candidateBuild {
  return binding === deployedBuild && (build === deployedBuild || build === candidateBuild);
}

export function acceptsDeliveryBuild(binding: string, row: {build: string; reason: string; stage: string}) {
  // The original notify still validates reason/stage and enforces the complete send protocol.
  // Do not extend its canary/private exception to the second public build.
  return acceptsPublicBuild(binding, row.build) &&
    (row.build === deployedBuild || (row.reason !== 'canary' && row.stage !== 'private'));
}
