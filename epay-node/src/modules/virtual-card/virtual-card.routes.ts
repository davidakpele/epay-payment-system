import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import {
  issueCardSchema,
  updateCardSchema,
  statusSchema,
  fundCardSchema,
  issueCard,
  findCard,
  toMasked,
  toFull,
  assertCardOwnerOrAdmin,
  listForUser,
  paginatedForUser,
  countForUser,
  updateLimits,
  setStatus,
  fundCard,
  softDelete,
} from "./virtual-card.service";
import { type AuthedRequest } from "../../common/middleware/auth";
import { Forbidden, BadRequest } from "../../common/errors";

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);
}

function user(req: Request) {
  return (req as AuthedRequest).user!;
}

function canAccessUser(req: Request, userId: number) {
  return (
    user(req).userId === userId ||
    ["ADMIN", "SUPER_USER", "CUSTOMER_SERVICE"].includes(user(req).role)
  );
}

const pageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

// POST /virtual-cards - issue a card
router.post(
  "/",
  h(async (req, res) => {
    const parsed = issueCardSchema.parse(req.body ?? {});
    res.status(201).json(await issueCard(user(req).userId, parsed, req));
  }),
);

// GET /virtual-cards/count?userId= (owner)
router.get(
  "/count",
  h(async (req, res) => {
    const target = Number(req.query.userId ?? user(req).userId);
    if (!canAccessUser(req, target)) {
      throw Forbidden("You can only count your own cards");
    }
    res.json({
      success: true,
      message: "Card counts",
      data: await countForUser(target),
    });
  }),
);

// GET /virtual-cards/user/:userId (owner or admin) - list
router.get(
  "/user/:userId",
  h(async (req, res) => {
    const target = Number(req.params.userId);
    if (!canAccessUser(req, target)) {
      throw Forbidden("You can only view your own cards");
    }
    const items = await listForUser(target);
    res.json({
      success: true,
      message: `${items.length} card(s)`,
      data: items,
    });
  }),
);

// GET /virtual-cards/user/:userId/paginated?page&limit
router.get(
  "/user/:userId/paginated",
  h(async (req, res) => {
    const target = Number(req.params.userId);
    if (!canAccessUser(req, target)) {
      throw Forbidden("You can only view your own cards");
    }
    const q = pageQuery.parse({
      page: req.query.page ?? 1,
      limit: req.query.limit ?? 10,
    });
    const result = await paginatedForUser(target, q.page, q.limit);
    res.json({
      success: true,
      message: `${result.items.length} card(s) on page ${result.page}`,
      data: result,
    });
  }),
);

// GET /virtual-cards/user/:userId/active
router.get(
  "/user/:userId/active",
  h(async (req, res) => {
    const target = Number(req.params.userId);
    if (!canAccessUser(req, target)) {
      throw Forbidden("You can only view your own cards");
    }
    const items = await listForUser(target, true);
    res.json({
      success: true,
      message: `${items.length} active card(s)`,
      data: items,
    });
  }),
);

// PUT /virtual-cards/:cardId - update spending limit/period (owner)
router.put(
  "/:cardId",
  h(async (req, res) => {
    const parsed = updateCardSchema.parse(req.body ?? {});
    const u = user(req);
    res.json(
      await updateLimits(u.userId, u.role, req.params.cardId, parsed, req),
    );
  }),
);

// PUT /virtual-cards/:cardId/status - status change (owner; admin any)
router.put(
  "/:cardId/status",
  h(async (req, res) => {
    const parsed = statusSchema.parse(req.body ?? {});
    const u = user(req);
    res.json(await setStatus(u.userId, u.role, req.params.cardId, parsed, req));
  }),
);

// PATCH /virtual-cards/:cardId/balance - fund card (owner only)
router.patch(
  "/:cardId/balance",
  h(async (req, res) => {
    const parsed = fundCardSchema.parse(req.body ?? {});
    res.json(await fundCard(user(req).userId, req.params.cardId, parsed, req));
  }),
);

// POST /virtual-cards/:cardId/freeze
router.post(
  "/:cardId/freeze",
  h(async (req, res) => {
    const u = user(req);
    res.json(
      await setStatus(
        u.userId,
        u.role,
        req.params.cardId,
        { status: "FROZEN", reason: "Manual freeze" },
        req,
      ),
    );
  }),
);

// POST /virtual-cards/:cardId/unfreeze
router.post(
  "/:cardId/unfreeze",
  h(async (req, res) => {
    const u = user(req);
    res.json(
      await setStatus(
        u.userId,
        u.role,
        req.params.cardId,
        { status: "ACTIVE", reason: "Manual unfreeze" },
        req,
      ),
    );
  }),
);

// POST /virtual-cards/:cardId/cancel
router.post(
  "/:cardId/cancel",
  h(async (req, res) => {
    const u = user(req);
    res.json(
      await setStatus(
        u.userId,
        u.role,
        req.params.cardId,
        { status: "CANCELLED", reason: "Manual cancel" },
        req,
      ),
    );
  }),
);

// DELETE /virtual-cards/:cardId - soft delete (owner or admin)
router.delete(
  "/:cardId",
  h(async (req, res) => {
    const u = user(req);
    res.json(await softDelete(u.userId, u.role, req.params.cardId, req));
  }),
);

// GET /virtual-cards/:cardId (owner or admin) - masked data
router.get(
  "/:cardId",
  h(async (req, res) => {
    const card = await findCard(req.params.cardId);
    const u = user(req);
    const { isOwner, isAdmin } = assertCardOwnerOrAdmin(card, u.userId, u.role);
    if (!isOwner && !isAdmin)
      throw Forbidden("You can only view your own cards");
    res.json({
      success: true,
      message: "Card details",
      data: toMasked(card),
    });
  }),
);

// GET /virtual-cards/:cardId/details (owner) - full PAN + CVV
router.get(
  "/:cardId/details",
  h(async (req, res) => {
    const card = await findCard(req.params.cardId);
    const u = user(req);
    if (Number(card.userId) !== u.userId) {
      throw Forbidden("Only the card owner can view full card data");
    }
    if (card.status === "CANCELLED")
      throw BadRequest("Card is cancelled", "CARD_CANCELLED");
    res.json({
      success: true,
      message: "Full card details",
      data: toFull(card),
    });
  }),
);

export default router;
