/**
 * Mirrors com.epay.common.exception.ApiResponse<T>:
 * { success, message, data?, error? } with NON_NULL inclusion.
 */
export interface ApiResponse<T = unknown> {
  success: boolean;
  message?: string;
  data?: T;
  error?: string;
  errorCode?: string;
  status?: number;
}

export function ok<T>(message: string, data?: T): ApiResponse<T> {
  const r: ApiResponse<T> = { success: true, message };
  if (data !== undefined) r.data = data;
  return r;
}

export function fail(message: string, error?: string, errorCode?: string): ApiResponse<never> {
  const r: ApiResponse<never> = { success: false, message };
  if (error) r.error = error;
  if (errorCode) r.errorCode = errorCode;
  return r;
}
