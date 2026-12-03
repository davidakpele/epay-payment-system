import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import crypto from "crypto";
import { prisma } from "../../lib/prisma";
import { z } from "zod";
import { BadRequest, NotFound, Forbidden, AppError } from "../../common/errors";
import { requireRole } from "../../common/middleware/auth";

const router = Router();

// In-memory storage for serverless; on Vercel swap for Vercel Blob / S3.
// We hash the file and store a storage reference (here: a data-URI-less
// reference string) plus size/type metadata.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (
      [
        "image/jpeg",
        "image/png",
        "image/gif",
        "image/webp",
        "application/pdf",
      ].includes(file.mimetype)
    ) {
      cb(null, true);
    } else {
      cb(new AppError(400, "Only images and PDFs are allowed", "INVALID_FILE"));
    }
  },
});

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);
}

const submitSchema = z.object({ tier: z.enum(["TIER_1", "TIER_2", "TIER_3"]) });

router.post(
  "/documents",
  upload.array("documents", 6),
  h(async (req, res) => {
    const user = (req as any).user;
    const files =
      (req.files as Express.Multer.File[]) ?? (req.file ? [req.file] : []);
    if (!files.length)
      throw BadRequest("No documents uploaded", "INVALID_INPUT");

    const created = [];
    for (const f of files) {
      const hash = crypto.createHash("sha256").update(f.buffer).digest("hex");
      const doc = await prisma.kycDocument.create({
        data: {
          userId: BigInt(user.userId),
          documentType: (req.body?.documentType ?? f.fieldname ?? "OTHER")
            .toUpperCase()
            .slice(0, 50),
          status: "PENDING",
          storageReference: `kyc:${user.userId}:${hash.slice(0, 24)}`,
          fileHash: hash,
          uploadedAt: new Date(),
        },
      });
      created.push({
        id: Number(doc.id),
        documentType: doc.documentType,
        status: doc.status,
      });
    }
    res.status(201).json({
      success: true,
      message: "Documents uploaded",
      data: { documents: created },
    });
  }),
);

router.get(
  "/documents",
  h(async (req, res) => {
    const user = (req as any).user;
    const docs = await prisma.kycDocument.findMany({
      where: { userId: BigInt(user.userId) },
      orderBy: { id: "desc" },
    });
    res.json({
      success: true,
      data: docs.map((d) => ({
        id: Number(d.id),
        documentType: d.documentType,
        status: d.status,
        uploadedAt: d.uploadedAt,
        reviewedAt: d.reviewedAt,
        rejectionReason: d.rejectionReason,
      })),
    });
  }),
);

router.post(
  "/submit/:tier",
  h(async (req, res) => {
    const user = (req as any).user;
    const { tier } = submitSchema.parse({ tier: req.params.tier });

    const verification = await prisma.kycVerification.create({
      data: {
        userId: BigInt(user.userId),
        tier,
        status: "PENDING",
        submittedByUserId: BigInt(user.userId),
        submittedAt: new Date(),
        attemptCount: 1,
      },
    });
    await prisma.user.update({
      where: { id: BigInt(user.userId) },
      data: { kycStatus: "PENDING" },
    });
    res.status(201).json({
      success: true,
      message: `KYC ${tier} submitted for review`,
      data: {
        verificationId: Number(verification.id),
        tier,
        status: verification.status,
      },
    });
  }),
);

router.get(
  "/status",
  h(async (req, res) => {
    const user = (req as any).user;
    const u = await prisma.user.findUnique({
      where: { id: BigInt(user.userId) },
    });
    if (!u) throw NotFound("User not found");
    const latest = await prisma.kycVerification.findFirst({
      where: { userId: BigInt(user.userId) },
      orderBy: { id: "desc" },
    });
    res.json({
      success: true,
      data: {
        kycTier: u.kycTier,
        kycStatus: u.kycStatus,
        latestVerification: latest && {
          id: Number(latest.id),
          tier: latest.tier,
          status: latest.status,
          submittedAt: latest.submittedAt,
          reviewedAt: latest.reviewedAt,
          rejectionReason: latest.rejectionReason,
        },
      },
    });
  }),
);

// -- Admin review endpoints (mirrors /kyc/admin/*) --

router.get(
  "/admin/pending",
  requireRole("ADMIN", "SUPER_USER"),
  h(async (_req, res) => {
    const pending = await prisma.kycVerification.findMany({
      where: { status: "PENDING" },
      orderBy: { submittedAt: "asc" },
      take: 100,
      include: { user: { include: { record: true } } },
    });
    res.json({
      success: true,
      data: pending.map((v) => ({
        verificationId: Number(v.id),
        tier: v.tier,
        status: v.status,
        submittedAt: v.submittedAt,
        user: {
          userId: Number(v.userId),
          username: v.user?.username,
          email: v.user?.email,
          fullName: v.user?.record
            ? `${v.user.record.firstName} ${v.user.record.lastName}`
            : undefined,
        },
      })),
    });
  }),
);

router.post(
  "/admin/:verificationId/approve",
  requireRole("ADMIN", "SUPER_USER"),
  h(async (req, res) => {
    const admin = (req as any).user;
    const v = await prisma.kycVerification.findUnique({
      where: { id: BigInt(req.params.verificationId) },
    });
    if (!v) throw NotFound("Verification not found");
    if (v.status !== "PENDING")
      throw BadRequest("Verification is not pending", "INVALID_STATE");

    await prisma.kycVerification.update({
      where: { id: v.id },
      data: {
        status: "APPROVED",
        reviewedByUserId: BigInt(admin.userId),
        reviewedAt: new Date(),
      },
    });
    await prisma.user.update({
      where: { id: v.userId },
      data: { kycTier: v.tier, kycStatus: "APPROVED" },
    });
    await prisma.kycDocument.updateMany({
      where: { userId: v.userId, status: "PENDING" },
      data: {
        status: "APPROVED",
        reviewedByUserId: BigInt(admin.userId),
        reviewedAt: new Date(),
      },
    });
    res.json({ success: true, message: `KYC ${v.tier} approved` });
  }),
);

router.post(
  "/admin/:verificationId/reject",
  requireRole("ADMIN", "SUPER_USER"),
  h(async (req, res) => {
    const admin = (req as any).user;
    const reason = ((req.body ?? {}).reason as string) ?? "Not specified";
    const v = await prisma.kycVerification.findUnique({
      where: { id: BigInt(req.params.verificationId) },
    });
    if (!v) throw NotFound("Verification not found");

    await prisma.kycVerification.update({
      where: { id: v.id },
      data: {
        status: "REJECTED",
        reviewedByUserId: BigInt(admin.userId),
        reviewedAt: new Date(),
        rejectionReason: reason,
        attemptCount: (v.attemptCount ?? 0) + 1,
      },
    });
    await prisma.user.update({
      where: { id: v.userId },
      data: { kycStatus: "REJECTED" },
    });
    await prisma.kycDocument.updateMany({
      where: { userId: v.userId, status: "PENDING" },
      data: {
        status: "REJECTED",
        rejectionReason: reason,
        reviewedAt: new Date(),
      },
    });
    res.json({ success: true, message: "KYC rejected" });
  }),
);

export default router;
