import { Request, Response, NextFunction } from 'express';
import { logger } from '../../lib/logger';
import { extractIp } from './security';

/**
 * Port of ServletAccessLogFilter + HttpRequestHeaderLogFilter
 * (com.epay.common.config.logging).
 *
 * - Access log: one structured line per request (method, path, status,
 *   duration, ip, userId) with epay.logging.excluded-paths honored.
 * - Header log: sanitized request headers at debug level when enabled.
 */

const EXCLUDED = (process.env.LOGGING_EXCLUDED_PATHS ?? '/v1/health,/favicon.ico,/static/**,/uploads/**')
  .split(',')
  .map((s) => s.trim().replace(/\*\*$/, ''))
  .filter(Boolean);

const HEADER_LOG_ENABLED = process.env.LOG_HEADERS === 'true';
const SENSITIVE = new Set(['authorization', 'cookie', 'x-internal-secret', 'x-cron-secret', 'x-paystack-signature', 'verifhash']);

export function accessLog(req: Request, res: Response, next: NextFunction) {
  const path = req.path ?? '';
  if (EXCLUDED.some((p) => path.startsWith(p))) return next();

  const start = Date.now();
  const method = req.method;
  const url = req.originalUrl ?? req.url;
  const ip = extractIp(req);
  const userId = (req as { user?: { userId: number } }).user?.userId;

  if (HEADER_LOG_ENABLED) {
    const sanitized: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      sanitized[k] = SENSITIVE.has(k.toLowerCase()) ? '[redacted]' : String(v);
    }
    logger.debug({ method, url, headers: sanitized }, 'http-request-headers');
  }

  res.on('finish', () => {
    logger.info(
      {
        method,
        path: url,
        status: res.statusCode,
        durationMs: Date.now() - start,
        ip,
        ...(userId ? { userId } : {}),
      },
      'http-access'
    );
  });

  next();
}
