/**
 * Per-protocol error bodies (design §5.2/§5.3): OpenAI shape for responses/chat endpoints,
 * Anthropic shape for /v1/messages*. Nothing here may include upstream URLs or keys.
 */
import type { RegistryProtocol } from "@agent-bridge/model-registry";

export interface GatewayError {
  status: number;
  message: string;
  /** Protocol error type: invalid_request_error / authentication_error / api_error / ... */
  type: string;
  code?: string;
}

export function errorBody(protocol: RegistryProtocol, error: GatewayError): unknown {
  if (protocol === "anthropic") {
    return { type: "error", error: { type: error.type, message: error.message } };
  }
  return { error: { message: error.message, type: error.type, code: error.code ?? null } };
}

export function unauthorizedError(protocol: RegistryProtocol): GatewayError {
  return protocol === "anthropic"
    ? { status: 401, type: "authentication_error", message: "invalid gateway key" }
    : { status: 401, type: "invalid_request_error", code: "invalid_api_key", message: "invalid gateway key" };
}

export function modelNotFoundError(model: string): GatewayError {
  return {
    status: 404,
    type: "invalid_request_error",
    code: "model_not_found",
    message: `The model '${model}' does not exist or no upstream can serve it.`,
  };
}

export function methodNotAllowed(): GatewayError {
  return { status: 405, type: "invalid_request_error", code: "method_not_allowed", message: "method not allowed" };
}

export function notFound(path: string): GatewayError {
  return { status: 404, type: "invalid_request_error", code: "not_found", message: `no route for ${path}` };
}

export function payloadTooLarge(maxBytes: number): GatewayError {
  return { status: 413, type: "invalid_request_error", code: "request_too_large", message: `request body exceeds ${maxBytes} bytes` };
}

export function badRequest(message: string): GatewayError {
  return { status: 400, type: "invalid_request_error", code: "invalid_request", message };
}

/** Synthesized gateway-side failure for transport problems with every candidate. */
export function upstreamUnavailable(message: string, timedOut: boolean): GatewayError {
  return {
    status: timedOut ? 504 : 502,
    type: "api_error",
    code: timedOut ? "upstream_timeout" : "upstream_unavailable",
    message,
  };
}
