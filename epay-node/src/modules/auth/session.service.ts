import { prisma } from '../../lib/prisma';
import { randomUUID } from 'crypto';

/**
 * Mirrors UserTracerService.createSession: a user_tracer row with a
 * session id, 24h expiry and active=true. JWTs carry the sid claim and
 * requireAuth validates against it.
 */

const SESSION_HOURS = 24;

export interface CreatedSession {
  sessionId: string;
  expiresAt: Date;
}

export async function createSession(
  userId: number,
  opts: { ip?: string; device?: string; userAgent?: string } = {}
): Promise<CreatedSession> {
  const sessionId = randomUUID();
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600 * 1000);
  await prisma.userTracer.create({
    data: {
      userId: BigInt(userId),
      attemptType: 'LOGIN',
      ipAddress: opts.ip?.slice(0, 255),
      deviceFingerprint: opts.device?.slice(0, 255),
      userAgent: opts.userAgent?.slice(0, 500),
      success: true,
      sessionId,
      active: true,
      expiresAt,
    },
  });
  return { sessionId, expiresAt };
}

export async function deactivateSession(sessionId: string): Promise<void> {
  await prisma.userTracer.updateMany({
    where: { sessionId, active: true },
    data: { active: false },
  });
}

export async function deactivateAllSessions(userId: number): Promise<void> {
  await prisma.userTracer.updateMany({
    where: { userId: BigInt(userId), active: true },
    data: { active: false },
  });
}
