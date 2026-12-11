import { sanitizeErrorMessage } from "../../../shared/utils/errorSanitizer.js";

export interface ClassifiedResponsesError {
  status: number;
  message: string;
  errorType?: string;
  errorCode?: string;
  errorParam?: string | null;
  nonRetryable: boolean;
}

const VALIDATION_ERROR_CODES = new Set([
  "invalid_value",
  "invalid_request_error",
  "invalid_parameter",
  "missing_required_parameter",
  "invalid_type",
  "context_length_exceeded",
  "string_above_max_length",
  "unsupported_parameter",
  "unsupported_value",
  "bad_request",
  "invalid_json",
]);

const RATE_LIMIT_ERROR_CODES = new Set([
  "rate_limit_exceeded",
  "insufficient_quota",
  "usage_limit_reached",
  "too_many_requests",
]);

const OVERLOAD_ERROR_CODES = new Set([
  "server_is_overloaded",
  "model_at_capacity",
  "overloaded",
]);

export function classifyResponsesError(
  rawErr: any,
  ev: any,
  providerId: string
): ClassifiedResponsesError {
  const errObj = rawErr ?? ev;
  const message = sanitizeErrorMessage(
    errObj?.message ||
      ev?.detail ||
      (typeof errObj === "string" ? errObj : `${providerId} response failed`)
  );
  const rawType = typeof errObj?.type === "string" && errObj.type ? errObj.type : undefined;
  const errorType =
    rawType && (errObj !== ev || (rawType !== "error" && rawType !== "response.failed"))
      ? rawType
      : undefined;
  const errorCode = typeof errObj?.code === "string" && errObj.code ? errObj.code : undefined;
  const errorParam =
    typeof errObj?.param === "string"
      ? errObj.param
      : errObj?.param === null
      ? null
      : undefined;

  const explicitStatus = Number(
    errObj?.status ?? errObj?.statusCode ?? ev?.status ?? ev?.statusCode
  );
  if (Number.isInteger(explicitStatus) && explicitStatus >= 100 && explicitStatus <= 599) {
    return { status: explicitStatus, message, errorType, errorCode, errorParam, nonRetryable: false };
  }

  const tLower = (errorType || "").toLowerCase();
  const cLower = (errorCode || "").toLowerCase();
  const mLower = message.toLowerCase();

  if (tLower === "not_found_error" || cLower === "model_not_found" || cLower === "not_found") {
    return { status: 404, message, errorType, errorCode, errorParam, nonRetryable: false };
  }
  if (
    tLower === "authentication_error" ||
    cLower === "invalid_api_key" ||
    cLower === "authentication_failed"
  ) {
    return { status: 401, message, errorType, errorCode, errorParam, nonRetryable: false };
  }
  if (tLower === "permission_error" || cLower === "insufficient_permissions") {
    return { status: 403, message, errorType, errorCode, errorParam, nonRetryable: false };
  }
  if (tLower === "rate_limit_error" || RATE_LIMIT_ERROR_CODES.has(cLower)) {
    return { status: 429, message, errorType, errorCode, errorParam, nonRetryable: false };
  }
  if (
    tLower === "service_unavailable_error" ||
    tLower === "overloaded_error" ||
    OVERLOAD_ERROR_CODES.has(cLower) ||
    (!tLower &&
      !cLower &&
      (mLower.includes("selected model is at capacity") ||
        mLower.includes("server_is_overloaded") ||
        mLower.includes("model_at_capacity")))
  ) {
    return { status: 503, message, errorType, errorCode, errorParam, nonRetryable: false };
  }
  if (tLower === "server_error" || cLower === "server_error" || cLower === "internal_error") {
    return { status: 500, message, errorType, errorCode, errorParam, nonRetryable: false };
  }
  if (
    tLower === "invalid_request_error" ||
    tLower === "bad_request_error" ||
    VALIDATION_ERROR_CODES.has(cLower)
  ) {
    return { status: 400, message, errorType, errorCode, errorParam, nonRetryable: false };
  }

  return { status: 502, message, errorType, errorCode, errorParam, nonRetryable: true };
}
