import { Request, Response, NextFunction } from 'express';
import { kv } from '../../lib/redis';

/**
 * Port of DdosProtectionFilter (Java, com.epay.common.config.security).
 *
 * Tiers (fixed 60s windows, Redis-backed so limits hold across serverless
 * instances):
 *   0) Banned IPs are rejected immediately (ban-threshold strikes -> 15 min).
 *   1) Per-IP: 120 req/min (webhooks x10).
 *   2) Strict tier: auth endpoints 10/min, write endpoints 30/min
 *      (bucket keyed by matched prefix, not full path, like the Java version).
 *   3) Concurrency gates: in-process counters approximating the Java
 *      semaphores (max-concurrent-requests 150, max-concurrent-auth 20).
 */

const HEALTH_PATH = '/v1/health';
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const AUTH_PATHS = [
  '/auth/login', '/auth/register', '/auth/forgot-password',
  '/auth/reset-password', '/auth/forgot-username', '/support/chat',
];
const WRITE_PATHS = ['/deposit', '/withdrawals', '/wallet', '/user'];

const PER_IP = Number(process.env.DDOS_PER_IP_MIN ?? 120);
const AUTH_PER_MIN = Number(process.env.DDOS_AUTH_PER_MIN ?? 10);
const WRITE_PER_MIN = Number(process.env.DDOS_WRITE_PER_MIN ?? 30);
const BAN_THRESHOLD = Number(process.env.DDOS_BAN_THRESHOLD ?? 20);
const BAN_SECONDS = Number(process.env.DDOS_BAN_MINUTES ?? 15) * 60;
const MAX_CONCURRENT = Number(process.env.DDOS_MAX_CONCURRENT ?? 150);
const MAX_CONCURRENT_AUTH = Number(process.env.DDOS_MAX_CONCURRENT_AUTH ?? 20);

// In-process concurrency gates (per lambda instance on Vercel).
let inFlight = 0;
let authInFlight = 0;

function extractIp(req: Request): string {
  return (
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    req.ip ||
    'unknown'
  );
}

function normalizePath(req: Request): string {
  return (req.path ?? '/').toLowerCase();
}

function matchPrefix(prefixes: string[], path: string): string | undefined {
  return prefixes.find((p) => path.startsWith(p));
}

/** Fixed-window counter; returns whether this request is allowed. */
async function allow(key: string, limit: number): Promise<boolean> {
  const store = kv();
  const window = Math.floor(Date.now() / 60_000);
  const k = `ddos:${key}:${window}`;
  const count = await store.incr(k);
  if (count === 1) await store.expire(k, 90);
  return count <= limit;
}

async function recordStrike(ip: string): Promise<boolean> {
  const store = kv();
  const k = `ddos:strikes:${ip}`;
  const count = await store.incr(k);
  if (count === 1) await store.expire(k, 300); // 5-minute strike window
  if (count >= BAN_THRESHOLD) {
    await store.set(`ddos:banned:${ip}`, '1', 'EX', BAN_SECONDS);
    await store.del(k);
    return true;
  }
  return false;
}

export function ddosProtection(req: Request, res: Response, next: NextFunction): void {
  void (async () => {
    try {
      const path = normalizePath(req);
      if (path.startsWith(HEALTH_PATH)) return next();

      const ip = extractIp(req);

      // 0) Banned?
      if ((await kv().get(`ddos:banned:${ip}`)) === '1') {
        res.setHeader('Retry-After', String(BAN_SECONDS));
        res.status(429).json({ success: false, message: 'Too many requests' });
        return;
      }

      // 1) Per-IP limit (webhooks get 10x)
      const webhook = path.startsWith('/webhook');
      if (!(await allow(`ip:${ip}`, webhook ? PER_IP * 10 : PER_IP))) {
        const banned = await recordStrike(ip);
        res.setHeader('Retry-After', '60');
        res.status(banned ? 429 : 429).json({ success: false, message: 'Too many requests' });
        return;
      }

      // 2) Strict tier
      const method = (req.method ?? 'GET').toUpperCase();
      const authPrefix = matchPrefix(AUTH_PATHS, path);
      const writePrefix =
        matchPrefix(WRITE_PATHS, path) &&
        (!READ_METHODS.has(method) || path.startsWith('/deposit/verify'));

      const tierKey = authPrefix ?? writePrefix;
      if (tierKey) {
        const limit = authPrefix ? AUTH_PER_MIN : WRITE_PER_MIN;
        if (!(await allow(`tier:${ip}:${tierKey}`, limit))) {
          await recordStrike(ip);
          res.setHeader('Retry-After', '60');
          res.status(429).json({ success: false, message: 'Too many requests' });
          return;
        }
      }

      // 3) Concurrency gates
      const authTier = Boolean(authPrefix);
      if (authTier && authInFlight >= MAX_CONCURRENT_AUTH) {
        res.status(503).json({ success: false, message: 'Service busy, retry shortly' });
        return;
      }
      if (inFlight >= MAX_CONCURRENT) {
        res.status(503).json({ success: false, message: 'Service busy, retry shortly' });
        return;
      }

      inFlight++;
      if (authTier) authInFlight++;
      res.on('close', () => {
        inFlight--;
        if (authTier) authInFlight--;
      });

      next();
    } catch (e) {
      // Fail open — protection must never take the API down with it.
      console.error('[ddos]', (e as Error).message);
      next();
    }
  })();
}
