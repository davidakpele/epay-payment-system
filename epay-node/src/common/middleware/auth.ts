import { Request, Response, NextFunction } from 'express';
import { verifyToken, isTokenBlacklisted } from '../jwt';
import { Unauthorized, Forbidden } from '../errors';
import { prisma } from '../../lib/prisma';

export interface AuthedRequest extends Request {
  user?: {
    userId: number;
    username: string;
    role: string;
    roles: string[];
    permissions: string[];
    sessionId: string;
    tokenId: string;
    kycTier: string;
    enabled: boolean;
  };
}

/**
 * Mirrors JwtAuthenticationFilter: verifies the Bearer token, checks the
 * Redis blacklist, and validates that the session is still active in
 * user_tracer (the hasValidSession() SpEL check).
 */
export async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw Unauthorized('Missing bearer token');

    const token = header.slice(7).trim();
    let claims;
    try {
      claims = verifyToken(token);
    } catch {
      throw Unauthorized('Invalid or expired token');
    }

    if (claims.token?.type === 'REFRESH') {
      throw Unauthorized('Refresh token cannot be used for API access');
    }

    if (await isTokenBlacklisted(claims.jti)) {
      throw Unauthorized('Token has been revoked');
    }

    const user = await prisma.user.findUnique({ where: { id: BigInt(claims.userId ?? 0) } });
    if (!user) throw Unauthorized('User no longer exists');
    if (user.accountLocked) throw Forbidden('Account is locked');
    if (!user.enabled) throw Forbidden('Account is not enabled');

    // Session validity (mirrors @security.hasValidSession())
    const session = await prisma.userTracer.findFirst({
      where: { sessionId: claims.sid, active: true },
      orderBy: { id: 'desc' },
    });
    if (!session) throw Unauthorized('Session is no longer valid');
    if (session.expiresAt && session.expiresAt < new Date()) {
      throw Unauthorized('Session has expired');
    }

    req.user = {
      userId: Number(user.id),
      username: user.username,
      role: user.role,
      roles: [user.role],
      permissions: claims.permissions ?? [],
      sessionId: claims.sid ?? '',
      tokenId: claims.jti ?? '',
      kycTier: user.kycTier,
      enabled: user.enabled,
    };
    next();
  } catch (e) {
    next(e);
  }
}

export function requireRole(...roles: string[]) {
  return (req: AuthedRequest, _res: Response, next: NextFunction) => {
    if (!req.user) return next(Unauthorized());
    if (!roles.includes(req.user.role)) {
      return next(Forbidden(`Requires role: ${roles.join(' or ')}`));
    }
    next();
  };
}

/** Mirrors @security.hasPermission('payment:create'). */
export function requirePermission(permission: string) {
  return (req: AuthedRequest, _res: Response, next: NextFunction) => {
    if (!req.user) return next(Unauthorized());
    if (!req.user.permissions.includes(permission)) {
      return next(Forbidden(`Missing permission: ${permission}`));
    }
    next();
  };
}

/** Guard for /wallet/internal/* and admin-only internal routes. */
export function requireInternalSecret(req: Request, _res: Response, next: NextFunction) {
  const secret = process.env.INTERNAL_SERVICE_SECRET;
  const provided = req.headers['x-internal-secret'];
  if (!secret || provided !== secret) return next(Forbidden('Internal endpoint'));
  next();
}
