import { Router, Request, Response, NextFunction } from "express";
import {
  STAFF_ROLES,
  listQuerySchema,
  filterQuerySchema,
  listTransactions,
  findTxn,
  assertTxnOwnerOrAdmin,
  getTimeline,
  summaryFor,
  listForUser,
  listByType,
  listByStatus,
  hideTransaction,
  restoreTransaction,
  listByWallet,
  auditFor,
  listByReference,
  listHidden,
  listAllForUser,
  parsePage,
  serializeTxn,
} from "./history.service";
import { type AuthedRequest, requireRole } from "../../common/middleware/auth";
import { Forbidden } from "../../common/errors";

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);
}

function user(req: Request) {
  return (req as AuthedRequest).user!;
}

function viewer(req: Request) {
  const u = user(req);
  return { userId: u.userId, role: u.role };
}

function canAccessUser(req: Request, userId: number) {
  return (
    user(req).userId === userId ||
    ["ADMIN", "SUPER_USER", "CUSTOMER_SERVICE"].includes(user(req).role)
  );
}

// -- Admin endpoints (mounted at /history/admin/* - Java parity) --

router.get(
  "/admin/wallet/:walletId",
  requireRole("ADMIN", "SUPER_USER", "CUSTOMER_SERVICE"),
  h(async (req, res) => {
    const walletId = Number(req.params.walletId);
    if (!Number.isInteger(walletId) || walletId <= 0)
      throw Forbidden("Invalid wallet id");
    const { page, limit } = parsePage(req);
    res.json({
      success: true,
      message: "Wallet transaction history",
      data: await listByWallet(walletId, page, limit),
    });
  }),
);

router.get(
  "/admin/audit/:transactionId",
  requireRole("ADMIN", "SUPER_USER"),
  h(async (req, res) => {
    res.json({
      success: true,
      message: "Transaction audit trail",
      data: await auditFor(req.params.transactionId),
    });
  }),
);

router.get(
  "/admin/reference/:reference",
  requireRole("ADMIN", "SUPER_USER"),
  h(async (req, res) => {
    res.json({
      success: true,
      message: "Transactions by reference",
      data: await listByReference(req.params.reference),
    });
  }),
);

router.get(
  "/admin/hidden",
  requireRole("ADMIN", "SUPER_USER"),
  h(async (req, res) => {
    const { page, limit } = parsePage(req);
    res.json({
      success: true,
      message: "Hidden transactions",
      data: await listHidden(undefined, page, limit),
    });
  }),
);

router.get(
  "/admin/hidden/user/:userId",
  requireRole("ADMIN", "SUPER_USER"),
  h(async (req, res) => {
    const target = Number(req.params.userId);
    const { page, limit } = parsePage(req);
    res.json({
      success: true,
      message: "Hidden transactions for user",
      data: await listHidden(target, page, limit),
    });
  }),
);

router.get(
  "/admin/user/:userId/all",
  requireRole("ADMIN", "SUPER_USER", "CUSTOMER_SERVICE"),
  h(async (req, res) => {
    const target = Number(req.params.userId);
    const { page, limit } = parsePage(req);
    res.json({
      success: true,
      message: "All transactions (including hidden)",
      data: await listAllForUser(target, page, limit),
    });
  }),
);

router.patch(
  "/admin/:transactionId/restore",
  requireRole("ADMIN", "SUPER_USER"),
  h(async (req, res) => {
    res.json(await restoreTransaction(req.params.transactionId));
  }),
);

// -- Summary --------------------------------------------------

router.get(
  "/summary",
  h(async (req, res) => {
    res.json({
      success: true,
      message: "Transaction summary",
      data: await summaryFor(user(req).userId),
    });
  }),
);

// -- User / type / status scoped (must precede /:transactionId) --

router.get(
  "/user/:userId/filter",
  h(async (req, res) => {
    const target = Number(req.params.userId);
    if (!canAccessUser(req, target)) {
      throw Forbidden("You can only view your own history");
    }
    const q = filterQuerySchema.parse(req.query ?? {});
    const { page, limit } = parsePage(req);
    res.json({
      success: true,
      message: "Filtered transaction history",
      data: await listForUser(target, { ...q, page, limit }),
    });
  }),
);

router.get(
  "/user/:userId",
  h(async (req, res) => {
    const target = Number(req.params.userId);
    if (!canAccessUser(req, target)) {
      throw Forbidden("You can only view your own history");
    }
    const { page, limit } = parsePage(req);
    res.json({
      success: true,
      message: "User transaction history",
      data: await listForUser(target, { page, limit }),
    });
  }),
);

router.get(
  "/type/:type",
  h(async (req, res) => {
    res.json({
      success: true,
      message: "Transactions by type",
      data: await listByType(viewer(req), req.params.type),
    });
  }),
);

router.get(
  "/status/:status",
  h(async (req, res) => {
    res.json({
      success: true,
      message: "Transactions by status",
      data: await listByStatus(viewer(req), req.params.status),
    });
  }),
);

// -- Paged list -----------------------------------------------

router.get(
  "/",
  h(async (req, res) => {
    const v = viewer(req);
    if (!STAFF_ROLES.includes(v.role) && req.query.userId) {
      throw Forbidden("You can only view your own history");
    }
    const q = listQuerySchema.parse(req.query ?? {});
    res.json({
      success: true,
      message: "Transaction history",
      data: await listTransactions(v, q),
    });
  }),
);

// -- Single transaction ---------------------------------------

router.get(
  "/:transactionId/timeline",
  h(async (req, res) => {
    const txn = await findTxn(req.params.transactionId);
    assertTxnOwnerOrAdmin(txn, viewer(req));
    res.json({
      success: true,
      message: "Transaction timeline",
      data: await getTimeline(req.params.transactionId),
    });
  }),
);

router.get(
  "/:transactionId",
  h(async (req, res) => {
    const txn = await findTxn(req.params.transactionId);
    const v = viewer(req);
    assertTxnOwnerOrAdmin(txn, v);
    res.json({
      success: true,
      message: "Transaction details",
      data: serializeTxn(txn),
    });
  }),
);

router.delete(
  "/:transactionId",
  h(async (req, res) => {
    res.json(await hideTransaction(viewer(req), req.params.transactionId));
  }),
);

export default router;
