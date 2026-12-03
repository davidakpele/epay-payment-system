import { Request, Response, NextFunction } from 'express';
import { prisma } from '../../lib/prisma';
import { extractIp } from './security';

// Simple in-memory TTL cache for IP geolocation (mirrors Caffeine cache).
const geoCache = new Map<string, { data: { country: string; city: string }; at: number }>();

async function geolocate(ip: string): Promise<string> {
  if (ip === 'unknown' || ip.startsWith('127.') || ip.startsWith('10.') || ip.startsWith('192.168.')) {
    return 'Local';
  }
  const cached = geoCache.get(ip);
  if (cached && Date.now() - cached.at < 24 * 3600 * 1000) {
    return `${cached.data.city}, ${cached.data.country}`;
  }
  try {
    const res = await fetch(`http://ip-api.com/json/${ip}?fields=country,city`, {
      signal: AbortSignal.timeout(2000),
    });
    const json = (await res.json()) as { country?: string; city?: string };
    if (json.country) {
      geoCache.set(ip, { data: { country: json.country, city: json.city ?? '' }, at: Date.now() });
      return `${json.city ?? ''}, ${json.country}`;
    }
  } catch {
    /* ignore */
  }
  return 'Unknown';
}

/**
 * Mirrors RequestAuditFilter: logs each authenticated request with
 * IP / device / geolocation into user_tracer (attempt_type = REQUEST).
 * Kept best-effort - never blocks the request.
 */
export function requestAudit(req: Request, res: Response, next: NextFunction) {
  const user = (req as { user?: { userId: number; username: string } }).user;
  const start = Date.now();

  res.on('finish', async () => {
    try {
      if (!user) return;
      const ip = extractIp(req);
      const location = await geolocate(ip);
      await prisma.userTracer.create({
        data: {
          userId: BigInt(user.userId),
          attemptType: 'REQUEST',
          ipAddress: ip,
          userAgent: (req.headers['user-agent'] ?? '').slice(0, 500),
          location,
          success: res.statusCode < 400,
          failureReason: res.statusCode >= 400 ? String(res.statusCode) : null,
          active: false,
        },
      });
    } catch {
      /* best-effort */
    }
  });

  next();
}
