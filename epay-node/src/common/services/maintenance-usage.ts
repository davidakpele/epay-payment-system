import { prisma } from '../../lib/prisma';
import Decimal from 'decimal.js';

/**
 * Mirrors maintenanceUsagePort.recordActivity: tracks monthly activity
 * (transaction count + volume) per user/currency so the monthly maintenance
 * fee batch can decide who gets charged.
 */
export async function recordActivity(
  userId: number,
  currencyCode: string,
  amount: Decimal,
  activityType: string
): Promise<void> {
  try {
    const now = new Date();
    const monthYear = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const composite = { userId: BigInt(userId), currencyCode, monthYear };

    const existing = await prisma.userMonthlyActivity.findUnique({
      where: { userId_currencyCode_monthYear: composite },
    });

    if (existing) {
      await prisma.userMonthlyActivity.update({
        where: { id: existing.id },
        data: {
          transactionCount: { increment: 1 },
          totalVolume: new Decimal(existing.totalVolume as unknown as string).plus(amount).toDP(4),
          hasActivity: true,
        },
      });
    } else {
      await prisma.userMonthlyActivity.create({
        data: {
          userId: BigInt(userId),
          currencyCode,
          monthYear,
          transactionCount: 1,
          totalVolume: amount.toDP(4),
          hasActivity: true,
          processed: false,
        },
      });
    }
  } catch (e) {
    console.error('[maintenance-usage]', (e as Error).message);
  }
}
