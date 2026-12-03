export class AppError extends Error {
  constructor(
    public status: number,
    message: string,
    public errorCode = 'APP_ERROR',
    public details?: unknown
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const BadRequest = (msg: string, code = 'INVALID_INPUT') => new AppError(400, msg, code);
export const Unauthorized = (msg = 'Authentication required', code = 'UNAUTHORIZED') =>
  new AppError(401, msg, code);
export const Forbidden = (msg = 'Access denied', code = 'FORBIDDEN') => new AppError(403, msg, code);
export const NotFound = (msg = 'Resource not found', code = 'NOT_FOUND') =>
  new AppError(404, msg, code);
export const Conflict = (msg: string, code = 'CONFLICT') => new AppError(409, msg, code);
export const Locked = (msg: string, code = 'LOCKED') => new AppError(423, msg, code);
export const TooMany = (msg: string, code = 'RATE_LIMITED') => new AppError(429, msg, code);
export class WalletError extends AppError {
  constructor(msg: string, code: string) {
    super(400, msg, code);
  }
}
