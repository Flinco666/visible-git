/** User-visible, stable errors for the roadmap domain. */
export class RoadmapError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'RoadmapError';
    this.code = code;
    this.details = details;
  }
}

export function toErrorPayload(error) {
  if (error instanceof RoadmapError) {
    return { status: error.status ?? statusFor(error.code), error: { code: error.code, message: error.message, details: error.details } };
  }
  if (error && error.code === 'GIT_FAILED') {
    return { status: 409, error: { code: 'GIT_FAILED', message: error.message, details: { args: error.gitArgs, stderr: error.stderr } } };
  }
  return { status: 500, error: { code: 'INTERNAL', message: error?.message ? String(error.message) : String(error) } };
}

function statusFor(code) {
  if (code === 'BAD_REQUEST') return 400;
  if (code === 'NOT_FOUND') return 404;
  if (code === 'CONFLICT' || code === 'NOT_READY' || code === 'RUNNING' || code === 'NOT_GIT' || code === 'CROSS_PROJECT_CONFIRMATION') return 409;
  return 422;
}
