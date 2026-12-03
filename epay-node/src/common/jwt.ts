import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";
import type { User } from '../generated/prisma/client.js';

/**
 * Mirrors com.epay.common.config.services.JwtService - same HS256 tokens,
 * same claim shape (jti, sid, roles, permissions, userId, kycLevel, auth,
 * session, token.type ACCESS/REFRESH) so tokens are interchangeable with the
 * Java backend when JWT_SECRET matches.
 */

const secret = () =>
  Buffer.from(process.env.JWT_SECRET ?? "", "base64").toString("binary");

export const PERMISSIONS: Record<string, string[]> = {
  USER: [
    "payment:create",
    "wallet:read",
    "wallet:write",
    "beneficiary:manage",
    "transaction:read",
    "ticket:create",
    "support:use",
    "developer:manage",
  ],
  CUSTOMER_SERVICE: [
    "user:read",
    "ticket:manage",
    "transaction:read",
    "wallet:read",
  ],
  EDITOR: ["content:manage", "ticket:read"],
  ADMIN: [
    "user:manage",
    "wallet:manage",
    "transaction:manage",
    "ticket:manage",
    "payment:create",
    "payment:approve",
    "kyc:review",
    "liquidity:manage",
    "maintenance:manage",
    "developer:approve",
    "content:manage",
    "support:use",
    "wallet:read",
    "wallet:write",
    "transaction:read",
    "beneficiary:manage",
    "developer:manage",
    "user:read",
    "ticket:read",
  ],
  SUPER_USER: [
    "user:manage",
    "wallet:manage",
    "transaction:manage",
    "ticket:manage",
    "payment:create",
    "payment:approve",
    "kyc:review",
    "liquidity:manage",
    "maintenance:manage",
    "developer:approve",
    "content:manage",
    "support:use",
    "staff:manage",
    "system:manage",
    "wallet:read",
    "wallet:write",
    "transaction:read",
    "beneficiary:manage",
    "developer:manage",
    "user:read",
    "ticket:read",
  ],
};

export function permissionsFor(roles: string[]): string[] {
  return [...new Set(roles.flatMap((r) => PERMISSIONS[r] ?? []))];
}

function baseClaims(
  user: User,
  sessionId: string,
  tokenId: string,
  tokenType: "ACCESS" | "REFRESH",
  authMethods: string[],
) {
  const roles = [user.role];
  return {
    jti: tokenId,
    sid: sessionId,
    principal: { auth: { roles, permissions: permissionsFor(roles) } },
    roles,
    permissions: permissionsFor(roles),
    userId: Number(user.id),
    accountId: `epay:acct:${user.id}`,
    accountStatus: user.accountLocked
      ? "LOCKED"
      : user.enabled
        ? "ACTIVE"
        : "PENDING",
    kycLevel: kycLevel(user.kycTier),
    amr: authMethods,
    acr: authMethods.includes("OTP") ? "2FA" : "PASSWORD",
    auth_time: Math.floor(Date.now() / 1000),
    auth: {
      methods: authMethods,
      assurance: authMethods.length > 1 ? "MFA" : "1FA",
    },
    session: { id: sessionId, token_id: tokenId },
    token: { type: tokenType },
  };
}

function kycLevel(tier: string): string {
  switch (tier) {
    case "TIER_3":
      return "3";
    case "TIER_2":
      return "2";
    case "TIER_1":
      return "1";
    default:
      return "0";
  }
}

export function generateToken(
  user: User,
  sessionId: string,
  tokenId = randomUUID(),
  authMethods = ["PASSWORD"],
): string {
  const now = Math.floor(Date.now() / 1000);
  const minutes = Number(process.env.JWT_ACCESS_MINUTES ?? 30);
  return jwt.sign(
    baseClaims(user, sessionId, tokenId, "ACCESS", authMethods),
    secret(),
    {
      algorithm: "HS256",
      subject: user.username,
      issuer: process.env.JWT_ISSUER ?? "https://auth.epay.com",
      audience: process.env.JWT_AUDIENCE ?? "Unified Dynamic Systems",
      expiresIn: minutes * 60,
      notBefore: now,
      header: { typ: "JWT", alg: "HS256" },
    },
  );
}

export function generateRefreshToken(
  user: User,
  sessionId: string,
  tokenId = randomUUID(),
): string {
  const days = Number(process.env.JWT_REFRESH_DAYS ?? 7);
  return jwt.sign(
    baseClaims(user, sessionId, tokenId, "REFRESH", ["PASSWORD"]),
    secret(),
    {
      algorithm: "HS256",
      subject: user.username,
      issuer: process.env.JWT_ISSUER ?? "https://auth.epay.com",
      audience: process.env.JWT_AUDIENCE ?? "Unified Dynamic Systems",
      expiresIn: days * 24 * 60 * 60,
    },
  );
}

export interface TokenClaims extends jwt.JwtPayload {
  jti?: string;
  sid?: string;
  userId?: number;
  roles?: string[];
  permissions?: string[];
  token?: { type: "ACCESS" | "REFRESH" };
}

export function verifyToken(token: string): TokenClaims {
  const claims = jwt.verify(token, secret(), {
    algorithms: ["HS256"],
    issuer: process.env.JWT_ISSUER ?? "https://auth.epay.com",
    audience: process.env.JWT_AUDIENCE ?? "Unified Dynamic Systems",
  }) as TokenClaims;
  return claims;
}

export function decodeIgnoringExpiry(token: string): TokenClaims | null {
  try {
    return jwt.decode(token) as TokenClaims;
  } catch {
    return null;
  }
}

export async function blacklistToken(
  jti: string,
  ttlSeconds: number,
): Promise<void> {
  const { kv } = await import("../lib/redis.js");
  await kv().set(`jwt:blacklist:${jti}`, "1", "EX", ttlSeconds);
}

export async function isTokenBlacklisted(
  jti: string | undefined,
): Promise<boolean> {
  if (!jti) return false;
  const { kv } = await import("../lib/redis.js");
  return (await kv().get(`jwt:blacklist:${jti}`)) === "1";
}
