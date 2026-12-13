import {
  presentedWait as basePresentedWait,
  previewStopMessage,
  projectServiceCertifiedResult,
  serviceCertifiedViews as baseServiceCertifiedViews,
  serviceCertifiedWaitDays as baseServiceCertifiedWaitDays,
  withoutRecommendedWait,
} from "../hooks/serviceCertifiedPresentation";
import type { ServiceCertifiedResult } from "../hooks/serviceCertifiedTypes";
import type { SolverInput } from "../types";
import type { DetailView, ResultView } from "../ui-types";
import { isBGuardOutput } from "./types";
import { bGuardViews, bGuardWaitAt, bGuardWaitDays, type BGuardCertifiedResult } from "./uiPresentation";

export { previewStopMessage, projectServiceCertifiedResult, withoutRecommendedWait };

type AnyCertifiedResult = ServiceCertifiedResult | BGuardCertifiedResult;

export function serviceCertifiedWaitDays(value: AnyCertifiedResult): number | undefined {
  if (isBGuardOutput(value.output)) return bGuardWaitDays(value, value.output);
  return baseServiceCertifiedWaitDays(value as ServiceCertifiedResult);
}

export function presentedWait(value: AnyCertifiedResult) {
  if (isBGuardOutput(value.output)) {
    return {
      partial: false,
      verifiedPrefix: undefined,
      adaptive: undefined,
      waitDay: bGuardWaitDays(value, value.output),
      waitAt: bGuardWaitAt(value, value.output),
    };
  }
  return basePresentedWait(value as ServiceCertifiedResult);
}

export function serviceCertifiedViews(
  input: SolverInput,
  value: AnyCertifiedResult,
): { result: ResultView; detail: DetailView } {
  if (isBGuardOutput(value.output)) return bGuardViews(input, value, value.output);
  return baseServiceCertifiedViews(input, value as ServiceCertifiedResult);
}
