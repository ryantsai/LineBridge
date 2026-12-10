export class HubError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
// Only use when preparation failed before dispatch or LINE explicitly rejected the RPC.
export class SendRejectedError extends HubError {}
export const fail = (status, code, message) => { throw new HubError(status, code, message); };
export function publicError(error) {
  return error instanceof HubError
    ? { status: error.status, code: error.code, message: error.message }
    : { status: 502, code: 'upstream_unavailable', message: 'The operation could not be completed. Check the account status and retry reads. Do not automatically retry sends.' };
}
// A LINE/driver failure keeps its upstream meaning once it leaves the adapter boundary.
export const asHubError = error => { if (error instanceof HubError) return error; const e = publicError(error); return new HubError(e.status, e.code, e.message); };
// The first validation issue, named by its field path or unrecognized key.
export function firstIssue(error) {
  const issue = error?.issues?.[0] ?? {}, field = issue.path?.length ? issue.path.join('.') : issue.keys?.[0] ?? '';
  return { field, message: String(issue.message ?? 'Invalid value.').slice(0, 200) };
}
export const invalid = (field, message) => { throw Object.assign(new HubError(400, 'invalid_input', `Invalid ${field}: ${message}`), { field }); };
// Request-facing errors: invalid input names its field; an unexpected failure is internal, never an upstream or delivery outcome.
export function requestError(error, internal = true) {
  if (error?.name === 'ZodError' && Array.isArray(error.issues)) { const { field, message } = firstIssue(error); return { status: 400, code: 'invalid_input', message: `Invalid ${field || 'request'}: ${message}`, ...(field ? { field } : {}) }; }
  if (internal && !(error instanceof HubError)) return { status: 500, code: 'internal_error', message: 'Unexpected LineBridge error. Nothing was retried; retry reads later and reuse the same idempotency key for any send.' };
  return { ...publicError(error), ...(error?.field ? { field: error.field } : {}), ...(error?.retryAfter ? { retryAfter: error.retryAfter } : {}) };
}
