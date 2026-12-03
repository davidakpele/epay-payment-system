import { Request, Response, NextFunction } from "express";
import { TooMany, Forbidden } from "../errors";
import { kv } from "../../lib/redis";

/** Mirrors BotDetectionFilter: block known scanner user agents. */
const BOT_AGENTS =
  /(sqlmap|nikto|nessus|masscan|zgrab|nmap|dirbuster|wpscan|acunetix|havij|metasploit)/i;

export function botDetection(req: Request, res: Response, next: NextFunction) {
  const ua = req.headers["user-agent"] ?? "";
  if (BOT_AGENTS.test(ua)) {
    res.status(403).json({ success: false, message: "Forbidden" });
    return;
  }
  next();
}

/**
 * Port of InputValidationFilter + ValidationFilter (Java).
 * Rejects SQL injection / path traversal in URL + query strings on
 * /auth and /user paths, XSS payloads anywhere, and SQL patterns in
 * login/register bodies.
 */
const SQL_INJECTION = /('|--|;|\/\*|\*\/|@@|#)/i;
const SQL_BODY = /('|--|;|\b(UNION|SELECT|INSERT|DROP|EXEC)\b|\/\*|\*\/|@@|#)/i;
const XSS =
  /(<script|javascript:|onerror=|onload=|onclick=|onmouseover=|alert\(|document\.cookie|<iframe|<img|<svg|eval\()/i;
const PATH_TRAVERSAL = /(\.\.\/|\.\.\\)/i;
const INJECTION =
  /(\b(union\s+select|select\s+.*\s+from|insert\s+into|delete\s+from|drop\s+table|update\s+.*\s+set)\b)|(\.\.\/|\.\.\\)/i;

function malicious(input: string | undefined | null): boolean {
  if (!input) return false;
  return (
    SQL_INJECTION.test(input) || XSS.test(input) || PATH_TRAVERSAL.test(input)
  );
}

export function inputValidation(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const url = req.originalUrl ?? req.url;
  if (INJECTION.test(decodeURIComponent(url))) {
    res.status(400).json({ success: false, message: "Malformed request" });
    return;
  }

  const path = (req.path ?? "").toLowerCase();

  // Query-string + URL-path scan on sensitive areas (mirrors ValidationFilter)
  if (path.includes("/auth/") || path.includes("/user/")) {
    if (
      malicious(req.url?.split("?")[1]) ||
      malicious(decodeURIComponent(path))
    ) {
      res.status(400).json({
        success: false,
        message: "Invalid input detected in query parameters",
      });
      return;
    }
    if (
      req.method === "POST" &&
      (path.includes("/auth/login") || path.includes("/auth/register"))
    ) {
      const body =
        typeof req.body === "object"
          ? JSON.stringify(req.body ?? {})
          : String(req.body ?? "");
      if (SQL_BODY.test(body) || XSS.test(body)) {
        res.status(400).json({
          success: false,
          message: "Invalid input detected in request body",
        });
        return;
      }
    }
  }

  // Generic body scan for XSS in any string field
  const body = req.body;
  if (body && typeof body === "object") {
    for (const v of Object.values(body)) {
      if (typeof v === "string" && (INJECTION.test(v) || XSS.test(v))) {
        res
          .status(400)
          .json({ success: false, message: "Invalid input detected" });
        return;
      }
    }
  }
  next();
}

/** Mirrors RateLimitingFilter: token-bucket per route group + IP. */
const ROUTES: { prefix: string; capacity: number; refill: number }[] = [
  { prefix: "/auth", capacity: 20, refill: 5 },
  { prefix: "/wallet", capacity: 30, refill: 10 },
  { prefix: "/user", capacity: 50, refill: 10 },
];

export async function rateLimit(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const route = ROUTES.find((r) => req.path.startsWith(r.prefix));
    const capacity = route?.capacity ?? 100;
    const refill = route?.refill ?? 10;
    const ip =
      (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
      req.ip ||
      "unknown";
    const key = `rl:${route?.prefix ?? "default"}:${ip}`;

    const bucketKey = `${key}:tokens`;
    const tsKey = `${key}:ts`;
    const store = kv();

    let tokens = Number((await store.get(bucketKey)) ?? capacity);
    let ts = Number((await store.get(tsKey)) ?? Date.now());
    const now = Date.now();
    tokens = Math.min(capacity, tokens + (refill * (now - ts)) / 1000);
    ts = now;

    if (tokens < 1) {
      res.setHeader("X-RateLimit-Limit", String(capacity));
      res.setHeader("X-RateLimit-Remaining", "0");
      return next(TooMany("Too many requests. Please slow down."));
    }

    tokens -= 1;
    await store.set(bucketKey, String(tokens));
    await store.set(tsKey, String(ts));
    // Keep bucket alive for an hour
    await store.expire(bucketKey, 3600);
    await store.expire(tsKey, 3600);

    res.setHeader("X-RateLimit-Limit", String(capacity));
    res.setHeader("X-RateLimit-Remaining", String(Math.floor(tokens)));
    next();
  } catch (e) {
    next(e);
  }
}

/** Mirrors SecurityHeadersFilter. */
export function securityHeaders(
  _req: Request,
  res: Response,
  next: NextFunction,
) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Strict-Transport-Security",
    "max-age=31536000; includeSubDomains",
  );
  res.setHeader("X-XSS-Protection", "0");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  );
  next();
}

export function extractIp(req: Request): string {
  return (
    (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
    req.ip ||
    "unknown"
  );
}

export function extractDevice(req: Request): string {
  const ua = req.headers["user-agent"] ?? "unknown";
  const m = ua.match(/\(([^)]+)\)/);
  return m?.[1]?.split(";")[0] ?? ua.slice(0, 120);
}
