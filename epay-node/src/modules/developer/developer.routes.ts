import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import crypto, { randomUUID, createHmac } from "crypto";
import axios from "axios";
import { prisma } from "../../lib/prisma";
import { NotFound, Forbidden, BadRequest } from "../../common/errors";
import { type AuthedRequest } from "../../common/middleware/auth";

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);
}

function user(req: Request) {
  return (req as AuthedRequest).user!;
}

async function ownedApp(req: Request, appId: string, orAdmin = false) {
  const app = await prisma.developerApp.findUnique({
    where: { id: BigInt(appId) },
  });
  if (!app) throw NotFound("App not found");
  if (
    Number(app.ownerUserId) !== user(req).userId &&
    !(orAdmin && ["ADMIN", "SUPER_USER"].includes(user(req).role))
  ) {
    throw Forbidden("You can only manage your own apps");
  }
  return app;
}

function randomKey(len: number): string {
  return crypto.randomBytes(len).toString("base64url").slice(0, len);
}

const createAppSchema = z.object({
  appName: z.string().min(2).max(100),
  description: z.string().max(500).optional(),
  websiteUrl: z.string().url().max(300).optional(),
});

const webhookSchema = z.object({
  url: z.string().url(),
  subscribedEvents: z.array(z.string()).min(1).max(20),
});

// -- Apps --

router.post(
  "/apps",
  h(async (req, res) => {
    const parsed = createAppSchema.parse(req.body ?? {});
    const app = await prisma.developerApp.create({
      data: {
        ownerUserId: BigInt(user(req).userId),
        appName: parsed.appName,
        description: parsed.description,
        websiteUrl: parsed.websiteUrl,
        mode: "TEST",
        active: true,
      },
    });
    // Issue initial TEST key
    const secret = randomKey(52);
    await prisma.apiKey.create({
      data: {
        appId: app.id,
        mode: "TEST",
        publicKey: `pk_test_${randomKey(24)}`,
        secretKeyHash: createHmac("sha256", secret)
          .update("epay")
          .digest("hex"),
        secretKeyPrefix: secret.slice(0, 8),
        status: "ACTIVE",
      },
    });
    res.status(201).json({
      success: true,
      message: "Developer app created",
      data: {
        appId: Number(app.id),
        appName: app.appName,
        mode: app.mode,
        initialSecret: secret,
      },
    });
  }),
);

router.get(
  "/apps",
  h(async (req, res) => {
    const apps = await prisma.developerApp.findMany({
      where: { ownerUserId: BigInt(user(req).userId) },
      orderBy: { id: "desc" },
      include: { apiKeys: true, webhooks: true },
    });
    res.json({
      success: true,
      data: apps.map((a) => ({
        id: Number(a.id),
        appName: a.appName,
        description: a.description,
        mode: a.mode,
        liveApproved: a.liveApproved,
        active: a.active,
        createdAt: a.createdAt,
        apiKeys: a.apiKeys.map((k) => ({
          id: Number(k.id),
          mode: k.mode,
          publicKey: k.publicKey,
          secretKeyPrefix: k.secretKeyPrefix,
          status: k.status,
        })),
        webhooks: a.webhooks.map((w) => ({
          id: Number(w.id),
          mode: w.mode,
          url: w.url,
          subscribedEvents: w.subscribedEvents,
          active: w.active,
        })),
      })),
    });
  }),
);

router.get(
  "/apps/:appId(\\d+)",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId, true);
    res.json({
      success: true,
      data: {
        ...app,
        id: Number(app.id),
        ownerUserId: Number(app.ownerUserId),
      },
    });
  }),
);

router.put(
  "/apps/:appId(\\d+)",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId);
    const b = req.body ?? {};
    const updated = await prisma.developerApp.update({
      where: { id: app.id },
      data: {
        ...(b.appName !== undefined ? { appName: b.appName } : {}),
        ...(b.description !== undefined ? { description: b.description } : {}),
        ...(b.websiteUrl !== undefined ? { websiteUrl: b.websiteUrl } : {}),
      },
    });
    res.json({
      success: true,
      message: "App updated",
      data: { id: Number(updated.id) },
    });
  }),
);

router.delete(
  "/apps/:appId(\\d+)",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId);
    await prisma.developerApp.update({
      where: { id: app.id },
      data: { active: false },
    });
    res.json({ success: true, message: "App deactivated" });
  }),
);

// -- Keys --

router.post(
  "/apps/:appId(\\d+)/keys/:mode(rotate|TEST|LIVE)",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId);
    const mode = req.params.mode === "rotate" ? app.mode : req.params.mode;
    if (mode === "LIVE" && !app.liveApproved)
      throw Forbidden("Live keys require live approval");

    await prisma.apiKey.updateMany({
      where: { appId: app.id, mode, status: "ACTIVE" },
      data: {
        status: "REVOKED",
        revokedAt: new Date(),
        revokeReason: "Rotated",
      },
    });

    const secret = randomKey(52);
    const key = await prisma.apiKey.create({
      data: {
        appId: app.id,
        mode,
        publicKey: `pk_${mode.toLowerCase()}_${randomKey(24)}`,
        secretKeyHash: createHmac("sha256", secret)
          .update("epay")
          .digest("hex"),
        secretKeyPrefix: secret.slice(0, 8),
        status: "ACTIVE",
      },
    });
    res.status(201).json({
      success: true,
      message: "API key rotated",
      data: {
        keyId: Number(key.id),
        mode,
        publicKey: key.publicKey,
        secret: secret,
      },
    });
  }),
);

router.delete(
  "/apps/:appId(\\d+)/keys/:keyId(\\d+)",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId);
    const key = await prisma.apiKey.findFirst({
      where: { id: BigInt(req.params.keyId), appId: app.id },
    });
    if (!key) throw NotFound("Key not found");
    await prisma.apiKey.update({
      where: { id: key.id },
      data: {
        status: "REVOKED",
        revokedAt: new Date(),
        revokeReason: "Deleted by owner",
      },
    });
    res.json({ success: true, message: "Key revoked" });
  }),
);

// -- Webhooks --

router.post(
  "/apps/:appId(\\d+)/webhooks",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId);
    const parsed = webhookSchema.parse(req.body ?? {});
    const webhook = await prisma.appWebhook.create({
      data: {
        appId: app.id,
        mode: app.mode,
        url: parsed.url,
        signingSecret: crypto.randomBytes(16).toString("hex"),
        subscribedEvents: parsed.subscribedEvents.join(","),
        active: true,
      },
    });
    res.status(201).json({
      success: true,
      message: "Webhook registered",
      data: {
        webhookId: Number(webhook.id),
        signingSecret: webhook.signingSecret,
        url: webhook.url,
      },
    });
  }),
);

router.get(
  "/apps/:appId(\\d+)/webhooks",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId, true);
    const webhooks = await prisma.appWebhook.findMany({
      where: { appId: app.id },
    });
    res.json({
      success: true,
      data: webhooks.map((w) => ({
        id: Number(w.id),
        mode: w.mode,
        url: w.url,
        active: w.active,
        subscribedEvents: w.subscribedEvents?.split(","),
      })),
    });
  }),
);

router.delete(
  "/apps/:appId(\\d+)/webhooks/:mode(TEST|LIVE)",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId);
    await prisma.appWebhook.deleteMany({
      where: { appId: app.id, mode: req.params.mode },
    });
    res.json({ success: true, message: `${req.params.mode} webhooks removed` });
  }),
);

async function deliverTest(webhookId: bigint, appId: bigint) {
  const webhook = await prisma.appWebhook.findUnique({
    where: { id: webhookId },
  });
  if (!webhook) throw NotFound("Webhook not found");
  const payload = JSON.stringify({
    event: "test.ping",
    timestamp: new Date().toISOString(),
    appId: Number(appId),
  });
  const signature = createHmac("sha256", webhook.signingSecret)
    .update(payload)
    .digest("hex");
  const start = Date.now();
  try {
    const resp = await axios.post(webhook.url, payload, {
      headers: {
        "Content-Type": "application/json",
        "X-ePay-Signature": signature,
      },
      timeout: 8000,
    });
    await prisma.webhookDeliveryLog.create({
      data: {
        webhookId,
        appId,
        eventId: randomUUID(),
        eventType: "test.ping",
        targetUrl: webhook.url,
        payload,
        status: "DELIVERED",
        httpStatusCode: resp.status,
        attemptNumber: 1,
        durationMs: BigInt(Date.now() - start),
      },
    });
    await prisma.appWebhook.update({
      where: { id: webhookId },
      data: {
        successCount: { increment: 1 },
        lastDeliveryAt: new Date(),
        lastDeliveryStatus: "DELIVERED",
      },
    });
    return { delivered: true, httpStatus: resp.status };
  } catch (e) {
    const err = e as {
      response?: { status: number; data?: unknown };
      message: string;
    };
    await prisma.webhookDeliveryLog.create({
      data: {
        webhookId,
        appId,
        eventId: randomUUID(),
        eventType: "test.ping",
        targetUrl: webhook.url,
        payload,
        status: "FAILED",
        httpStatusCode: err.response?.status,
        errorMessage: err.message.slice(0, 500),
        attemptNumber: 1,
        durationMs: BigInt(Date.now() - start),
        nextRetryAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.appWebhook.update({
      where: { id: webhookId },
      data: {
        failureCount: { increment: 1 },
        lastDeliveryAt: new Date(),
        lastDeliveryStatus: "FAILED",
      },
    });
    return { delivered: false, error: err.message };
  }
}

router.post(
  "/apps/:appId(\\d+)/webhooks/:mode(\\w+)/test",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId);
    const webhook = await prisma.appWebhook.findFirst({
      where: { appId: app.id, mode: req.params.mode },
      orderBy: { id: "desc" },
    });
    if (!webhook) throw NotFound(`No ${req.params.mode} webhook registered`);
    const result = await deliverTest(webhook.id, app.id);
    res.json({
      success: true,
      message: "Test delivery attempted",
      data: result,
    });
  }),
);

router.get(
  "/apps/:appId(\\d+)/webhooks/:webhookId(\\d+)/logs",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId, true);
    const logs = await prisma.webhookDeliveryLog.findMany({
      where: { webhookId: BigInt(req.params.webhookId), appId: app.id },
      orderBy: { id: "desc" },
      take: 100,
    });
    res.json({
      success: true,
      data: logs.map((l) => ({
        ...l,
        id: Number(l.id),
        webhookId: Number(l.webhookId),
        appId: Number(l.appId),
        durationMs: Number(l.durationMs),
      })),
    });
  }),
);

router.get(
  "/apps/:appId(\\d+)/logs",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId, true);
    const logs = await prisma.webhookDeliveryLog.findMany({
      where: { appId: app.id },
      orderBy: { id: "desc" },
      take: 100,
    });
    res.json({
      success: true,
      data: logs.map((l) => ({
        ...l,
        id: Number(l.id),
        durationMs: Number(l.durationMs),
      })),
    });
  }),
);

// -- Live request + events --

router.post(
  "/apps/:appId(\\d+)/live/request",
  h(async (req, res) => {
    const app = await ownedApp(req, req.params.appId);
    await prisma.userAccountCaseReport.create({
      data: {
        username: user(req).username,
        userId: BigInt(user(req).userId),
        reasons: `LIVE_REQUEST app=${app.id} name=${app.appName}`,
        action: "PENDING_LIVE_APPROVAL",
      },
    });
    res.json({
      success: true,
      message: "Live access requested. An admin will review your app.",
    });
  }),
);

router.get(
  "/events",
  h(async (_req, res) => {
    res.json({
      success: true,
      data: [
        "transaction.completed",
        "transaction.failed",
        "deposit.settled",
        "withdrawal.delivered",
        "card.status_changed",
        "kyc.approved",
      ],
    });
  }),
);

export default router;
