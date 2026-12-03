import { Router } from 'express';
import crypto, { createHmac } from 'crypto';
import axios from 'axios';
import { prisma } from '../../lib/prisma';
import { requireRole } from '../../common/middleware/auth';
import { NotFound, BadRequest } from '../../common/errors';
import { h, paged, paginationMeta } from './admin.utils';

const router = Router();

router.use(requireRole('ADMIN', 'SUPER_USER'));

function randomKey(len: number): string {
  return crypto.randomBytes(len).toString('base64url').slice(0, len);
}

router.get('/apps', h(async (req, res) => {
  const { skip, take, page, limit } = paged(req);
  const [apps, total] = await Promise.all([
    prisma.developerApp.findMany({ orderBy: { id: 'desc' }, skip, take, include: { apiKeys: true, webhooks: true, owner: true } }),
    prisma.developerApp.count(),
  ]);
  res.json({
    success: true,
    data: {
      apps: apps.map((a) => ({
        id: Number(a.id), appName: a.appName, owner: a.owner?.username, mode: a.mode,
        liveApproved: a.liveApproved, active: a.active, createdAt: a.createdAt,
        apiKeys: a.apiKeys.map((k) => ({ id: Number(k.id), mode: k.mode, status: k.status, publicKey: k.publicKey })),
        webhooks: a.webhooks.length,
      })),
      pagination: paginationMeta(total, page, limit),
    },
  });
}));

router.get('/apps/:appId(\\d+)', h(async (req, res) => {
  const app = await prisma.developerApp.findUnique({ where: { id: BigInt(req.params.appId) }, include: { apiKeys: true, webhooks: true, owner: true } });
  if (!app) throw NotFound('App not found');
  res.json({ success: true, data: { ...app, id: Number(app.id), ownerUserId: Number(app.ownerUserId) } });
}));

router.post('/apps/:appId(\\d+)/live/approve', h(async (req, res) => {
  const app = await prisma.developerApp.findUnique({ where: { id: BigInt(req.params.appId) } });
  if (!app) throw NotFound('App not found');
  await prisma.developerApp.update({
    where: { id: app.id },
    data: { liveApproved: true, liveApprovedAt: new Date(), mode: 'LIVE' },
  });
  res.json({ success: true, message: 'App approved for live mode' });
}));

router.post('/apps/:appId(\\d+)/keys/:mode(rotate|TEST|LIVE)', h(async (req, res) => {
  const app = await prisma.developerApp.findUnique({ where: { id: BigInt(req.params.appId) } });
  if (!app) throw NotFound('App not found');
  const mode = req.params.mode === 'rotate' ? app.mode : req.params.mode;
  if (mode === 'LIVE' && !app.liveApproved) throw BadRequest('App not approved for live mode');

  await prisma.apiKey.updateMany({
    where: { appId: app.id, mode, status: 'ACTIVE' },
    data: { status: 'REVOKED', revokedAt: new Date(), revokeReason: 'Rotated by admin' },
  });
  const secret = randomKey(52);
  const key = await prisma.apiKey.create({
    data: {
      appId: app.id, mode,
      publicKey: `pk_${mode.toLowerCase()}_${randomKey(24)}`,
      secretKeyHash: createHmac('sha256', secret).update('epay').digest('hex'),
      secretKeyPrefix: secret.slice(0, 8), status: 'ACTIVE',
    },
  });
  res.status(201).json({ success: true, message: 'Key rotated', data: { keyId: Number(key.id), mode, secret } });
}));

router.delete('/apps/:appId(\\d+)/keys/:keyId(\\d+)', h(async (req, res) => {
  const key = await prisma.apiKey.findFirst({ where: { id: BigInt(req.params.keyId), appId: BigInt(req.params.appId) } });
  if (!key) throw NotFound('Key not found');
  await prisma.apiKey.update({ where: { id: key.id }, data: { status: 'REVOKED', revokedAt: new Date(), revokeReason: 'Revoked by admin' } });
  res.json({ success: true, message: 'Key revoked' });
}));

router.post('/apps/:appId(\\d+)/webhooks', h(async (req, res) => {
  const b = req.body ?? {};
  if (!b.url) throw BadRequest('url is required');
  const webhook = await prisma.appWebhook.create({
    data: {
      appId: BigInt(req.params.appId), mode: (b.mode ?? 'TEST'),
      url: b.url, signingSecret: crypto.randomBytes(16).toString('hex'),
      subscribedEvents: Array.isArray(b.subscribedEvents) ? b.subscribedEvents.join(',') : null, active: true,
    },
  });
  res.status(201).json({ success: true, message: 'Webhook created', data: { webhookId: Number(webhook.id) } });
}));

router.post('/apps/:appId(\\d+)/webhooks/:mode(TEST|LIVE)/test', h(async (req, res) => {
  const webhook = await prisma.appWebhook.findFirst({ where: { appId: BigInt(req.params.appId), mode: req.params.mode }, orderBy: { id: 'desc' } });
  if (!webhook) throw NotFound(`No ${req.params.mode} webhook registered`);
  const payload = JSON.stringify({ event: 'test.ping', timestamp: new Date().toISOString() });
  const signature = createHmac('sha256', webhook.signingSecret).update(payload).digest('hex');
  try {
    const resp = await axios.post(webhook.url, payload, { headers: { 'Content-Type': 'application/json', 'X-ePay-Signature': signature }, timeout: 8000 });
    await prisma.webhookDeliveryLog.create({
      data: { webhookId: webhook.id, appId: webhook.appId, eventId: crypto.randomUUID(), eventType: 'test.ping', targetUrl: webhook.url, payload, status: 'DELIVERED', httpStatusCode: resp.status, attemptNumber: 1 },
    });
    res.json({ success: true, data: { delivered: true, httpStatus: resp.status } });
  } catch (e) {
    res.json({ success: true, data: { delivered: false, error: (e as Error).message } });
  }
}));

router.delete('/apps/:appId(\\d+)/webhooks/:mode(TEST|LIVE)', h(async (req, res) => {
  await prisma.appWebhook.deleteMany({ where: { appId: BigInt(req.params.appId), mode: req.params.mode } });
  res.json({ success: true, message: 'Webhooks removed' });
}));

router.get('/apps/:appId(\\d+)/logs', h(async (req, res) => {
  const logs = await prisma.webhookDeliveryLog.findMany({ where: { appId: BigInt(req.params.appId) }, orderBy: { id: 'desc' }, take: 100 });
  res.json({ success: true, data: logs.map((l) => ({ ...l, id: Number(l.id), durationMs: Number(l.durationMs) })) });
}));

router.get('/apps/:appId(\\d+)/webhooks/:webhookId(\\d+)/logs', h(async (req, res) => {
  const logs = await prisma.webhookDeliveryLog.findMany({ where: { webhookId: BigInt(req.params.webhookId) }, orderBy: { id: 'desc' }, take: 100 });
  res.json({ success: true, data: logs.map((l) => ({ ...l, id: Number(l.id), durationMs: Number(l.durationMs) })) });
}));

router.get('/events', h(async (_req, res) => {
  res.json({ success: true, data: ['transaction.completed', 'transaction.failed', 'deposit.settled', 'withdrawal.delivered', 'card.status_changed', 'kyc.approved'] });
}));

export default router;
