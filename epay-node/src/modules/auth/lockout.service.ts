import { prisma } from '../../lib/prisma';
import { kv } from '../../lib/redis';

/**
 * Mirrors AccountLockoutService: 3 failed attempts -> escalating lock
 * (20min base, +15min per level, max 24h), tracked in Redis per user.
 */

const MAX_ATTEMPTS = 3;
const BASE_MINUTES = 20;
const STEP_MINUTES = 15;
const MAX_MINUTES = 1440;
const FAIL_WINDOW_MINUTES = 30;
const LEVEL_TTL_HOURS = 24;

export interface LockoutStatus {
  locked: boolean;
  retryAfterSeconds: number;
  lockedUntilEpoch: number;
  lastIp: string | null;
}

async function readLock(userId: number) {
  const raw = await kv().get(`lock:${userId}`);
  return raw ? (JSON.parse(raw) as { level: number; fails: string[]; lockedUntil?: number; lastIp?: string }) : null;
}

async function writeLock(userId: number, lock: { level: number; fails: string[]; lockedUntil?: number; lastIp?: string }) {
  await kv().set(`lock:${userId}`, JSON.stringify(lock), 'EX', LEVEL_TTL_HOURS * 3600);
}

export async function checkLockout(userId: number, ip?: string): Promise<LockoutStatus> {
  const lock = await readLock(userId);
  const now = Math.floor(Date.now() / 1000);
  if (lock?.lockedUntil && lock.lockedUntil > now) {
    return {
      locked: true,
      retryAfterSeconds: lock.lockedUntil - now,
      lockedUntilEpoch: lock.lockedUntil,
      lastIp: lock.lastIp ?? null,
    };
  }
  void ip;
  return { locked: false, retryAfterSeconds: 0, lockedUntilEpoch: 0, lastIp: lock?.lastIp ?? null };
}

export async function recordFailedAttempt(userId: number, ip: string): Promise<void> {
  const lock = (await readLock(userId)) ?? { level: 0, fails: [], lastIp: ip };
  const now = Date.now();
  const windowMs = FAIL_WINDOW_MINUTES * 60 * 1000;
  lock.fails = [...lock.fails.filter((t) => now - Number(t) < windowMs), String(now)];
  lock.lastIp = ip;

  if (lock.fails.length >= MAX_ATTEMPTS) {
    lock.level += 1;
    const minutes = Math.min(BASE_MINUTES + (lock.level - 1) * STEP_MINUTES, MAX_MINUTES);
    lock.lockedUntil = Math.floor((now + minutes * 60 * 1000) / 1000);
    lock.fails = [];
    // Mirror the Java escalation to the DB row as well
    await prisma.user.update({
      where: { id: BigInt(userId) },
      data: {
        accountLocked: true,
        accountLockedAt: new Date(),
        accountLockedReason: `Too many failed login attempts (level ${lock.level})`,
        failedLoginAttempts: { increment: 1 },
      },
    });
  }
  await writeLock(userId, lock);
}

export async function resetOnSuccess(userId: number): Promise<void> {
  await kv().del(`lock:${userId}`);
  await prisma.user.update({
    where: { id: BigInt(userId) },
    data: { failedLoginAttempts: 0, lastLoginAt: new Date() },
  });
}
