/** Display-only hints for a failed staging supply read. Never used as forecast evidence. */
export const STAGING_SUPPLY_HEADER = "X-Preview-Supply-Status";
export type StagingSupplyStatus = "source" | "calendar" | "refresh" | "unavailable";

export function stagingSupplyStatus(value: string | null): StagingSupplyStatus {
  switch (value) {
    case "source":
    case "calendar":
    case "refresh":
      return value;
    default:
      return "unavailable";
  }
}
