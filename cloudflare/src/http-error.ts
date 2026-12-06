import type { AppErrorCode } from "../../shared/errorCodes";

type ResponseOnlyCode = "impossible_no_great_success" | "impossible_success_attempt";

export class HttpError extends Error {
  status: number;
  retryable?: boolean;

  constructor(status: number, message: AppErrorCode | ResponseOnlyCode, retryable?: boolean) {
    super(message);
    this.status = status;
    if (retryable !== undefined) this.retryable = retryable;
  }
}
