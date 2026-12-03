import { Router } from "express";
import Decimal from "decimal.js";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { requireRole } from "../../common/middleware/auth";
import { NotFound } from "../../common/errors";
import { h, paged, paginationMeta } from "./admin.utils";
import { checkBalance as paystackBalance } from "../../common/services/paystack";
import { checkBalance as flutterwaveBalance } from "../../common/services/flutterwave";

const router = Router();

router.use(requireRole("ADMIN", "SUPER_USER"));

async function gatewayStatus(gateway: "paystack" | "flutterwave", id: bigint) {
  const config = await prisma.liquidityConfig.findUnique({ where: { id } });
  let live: {
    balances: { currency: string; balance: number }[];
    source: string;
  } | null = null;
  if (gateway === "paystack" && process.env.PAYSTACK_SECRET_KEY) {
    try {
      const balances = await paystackBalance();
      live = {
        balances: balances.map((b) => ({
          currency: b.currency,
          balance: b.balance / 100,
        })),
        source: "live",
      };
    } catch {
      live = null;
    }
  }
  if (gateway === "flutterwave" && process.env.FLUTTERWAVE_SECRET_KEY) {
    try {
      const balances = await flutterwaveBalance("NGN");
      live = {
        balances: balances.map((b) => ({
          currency: b.currency,
          balance: b.available_balance,
        })),
        source: "live",
      };
    } catch {
      live = null;
    }
  }
  return {
    config,
    live,
    configured: Boolean(
      process.env[
        gateway === "paystack"
          ? "PAYSTACK_SECRET_KEY"
          : "FLUTTERWAVE_SECRET_KEY"
      ],
    ),
  };
}

async function syncGateway(
  gateway: "paystack" | "flutterwave",
  id: bigint,
  getBalance: () => Promise<{ currency: string; amount: number }[]>,
) {
  const balances = await getBalance();
  for (const b of balances) {
    await prisma.liquidityConfig.upsert({
      where: { id },
      create: {
        id,
        gateway,
        alertThreshold: new Decimal(100000).toDP(2),
        blockThreshold: new Decimal(50000).toDP(2),
        currency: b.currency,
        lastKnownBalance: new Decimal(b.amount).toDP(2),
        lastSyncAt: new Date(),
      },
      update: {
        lastKnownBalance: new Decimal(b.amount).toDP(2),
        lastSyncAt: new Date(),
      },
    });
    await prisma.platformLedger.create({
      data: {
        gateway,
        entryType: "SYNC",
        amount: new Decimal(b.amount).toDP(2),
        currency: b.currency,
        reference: `SYNC-${gateway}-${Date.now().toString(36)}`,
        recordedBy: "ADMIN",
      },
    });
  }
  return balances;
}

router.get(
  "/paystack/status",
  h(async (_req, res) => {
    res.json({ success: true, data: await gatewayStatus("paystack", 1n) });
  }),
);

router.get(
  "/flutterwave/status",
  h(async (_req, res) => {
    res.json({ success: true, data: await gatewayStatus("flutterwave", 2n) });
  }),
);

router.post(
  "/paystack/sync",
  h(async (_req, res) => {
    const balances = await syncGateway("paystack", 1n, async () => {
      const b = await paystackBalance();
      return b.map((x) => ({ currency: x.currency, amount: x.balance / 100 }));
    });
    res.json({ success: true, message: "Paystack synced", data: balances });
  }),
);

router.post(
  "/flutterwave/sync",
  h(async (_req, res) => {
    const balances = await syncGateway("flutterwave", 2n, async () => {
      const b = await flutterwaveBalance("NGN");
      return b.map((x) => ({
        currency: x.currency,
        amount: x.available_balance,
      }));
    });
    res.json({ success: true, message: "Flutterwave synced", data: balances });
  }),
);

const topupSchema = z.object({
  amount: z.string().or(z.number()),
  reference: z.string().optional(),
  currency: z.string().default("NGN"),
});

router.post(
  "/:gateway(paystack|flutterwave)/topup",
  h(async (req, res) => {
    const parsed = topupSchema.parse(req.body ?? {});
    const amount = new Decimal(String(parsed.amount));
    if (amount.lte(0))
      return res
        .status(400)
        .json({ success: false, message: "Amount must be positive" });
    const cfg = await prisma.liquidityConfig.findUnique({
      where: { id: req.params.gateway === "paystack" ? 1n : 2n },
    });
    const entry = await prisma.platformLedger.create({
      data: {
        gateway: req.params.gateway,
        entryType: "TOPUP",
        amount: amount.toDP(2),
        currency: parsed.currency,
        reference:
          parsed.reference ??
          `TOPUP-${req.params.gateway}-${Date.now().toString(36)}`,
        description: "Simulated gateway top-up",
      },
    });
    if (cfg) {
      await prisma.liquidityConfig.update({
        where: { id: cfg.id },
        data: {
          lastKnownBalance: new Decimal(
            (cfg.lastKnownBalance ?? 0) as unknown as string,
          )
            .plus(amount)
            .toDP(2),
        },
      });
    }
    res
      .status(201)
      .json({
        success: true,
        message: "Top-up recorded",
        data: { ledgerId: Number(entry.id), reference: entry.reference },
      });
  }),
);

const configSchema = z.object({
  alertThreshold: z.string().or(z.number()).optional(),
  blockThreshold: z.string().or(z.number()).optional(),
  alertEmails: z.string().max(500).optional(),
  alertsEnabled: z.boolean().optional(),
  currency: z.string().default("NGN"),
});

router.put(
  "/:gateway(paystack|flutterwave)/config",
  h(async (req, res) => {
    const parsed = configSchema.parse(req.body ?? {});
    const id = req.params.gateway === "paystack" ? 1n : 2n;
    const data = {
      ...(parsed.alertThreshold !== undefined
        ? { alertThreshold: new Decimal(String(parsed.alertThreshold)).toDP(2) }
        : {}),
      ...(parsed.blockThreshold !== undefined
        ? { blockThreshold: new Decimal(String(parsed.blockThreshold)).toDP(2) }
        : {}),
      ...(parsed.alertEmails !== undefined
        ? { alertEmails: parsed.alertEmails }
        : {}),
      ...(parsed.alertsEnabled !== undefined
        ? { alertsEnabled: parsed.alertsEnabled }
        : {}),
      ...(parsed.currency !== undefined ? { currency: parsed.currency } : {}),
    };
    const existing = await prisma.liquidityConfig.findUnique({ where: { id } });
    if (!existing) {
      await prisma.liquidityConfig.create({
        data: {
          id,
          gateway: req.params.gateway,
          alertThreshold: new Decimal(parsed.alertThreshold ?? 100000).toDP(2),
          blockThreshold: new Decimal(parsed.blockThreshold ?? 50000).toDP(2),
          currency: parsed.currency,
          alertEmails: parsed.alertEmails,
          ...data,
        },
      });
    } else {
      await prisma.liquidityConfig.update({
        where: { id },
        data: data as never,
      });
    }
    res.json({ success: true, message: "Liquidity config saved" });
  }),
);

router.get(
  "/ledger",
  h(async (req, res) => {
    const { skip, take, page, limit } = paged(req);
    const [entries, total] = await Promise.all([
      prisma.platformLedger.findMany({ orderBy: { id: "desc" }, skip, take }),
      prisma.platformLedger.count(),
    ]);
    res.json({
      success: true,
      data: {
        entries: entries.map((e) => ({
          ...e,
          id: Number(e.id),
          relatedUserId:
            e.relatedUserId != null ? Number(e.relatedUserId) : null,
        })),
        pagination: paginationMeta(total, page, limit),
      },
    });
  }),
);

router.get(
  "/payout-check",
  h(async (_req, res) => {
    const payouts = await prisma.platformLedger.aggregate({
      where: { entryType: { in: ["PAYOUT", "TOPUP"] } },
      _sum: { amount: true },
    });
    const configs = await prisma.liquidityConfig.findMany();
    const totalBalance = configs.reduce(
      (s, c) => s + Number(c.lastKnownBalance ?? 0),
      0,
    );
    res.json({
      success: true,
      data: {
        ledgerSum: new Decimal(
          (payouts._sum.amount as unknown as string) ?? 0,
        ).toFixed(2),
        gatewayBalance: totalBalance.toFixed(2),
        canPayout: totalBalance > 0,
        headroom: (totalBalance - Number(payouts._sum.amount ?? 0)).toFixed(2),
      },
    });
  }),
);

export default router;
