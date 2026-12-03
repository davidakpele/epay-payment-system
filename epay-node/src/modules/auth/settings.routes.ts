import { Router, Request, Response, NextFunction } from "express";
import multer from "multer";
import crypto from "crypto";
import { prisma } from "../../lib/prisma";
import { BadRequest, NotFound, Forbidden, AppError } from "../../common/errors";

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (
      ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(
        file.mimetype,
      )
    )
      cb(null, true);
    else cb(new AppError(400, "Only images are allowed", "INVALID_FILE"));
  },
});

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);
}

router.get(
  "/user/:id",
  h(async (req, res) => {
    const requester = (req as any).user;
    const target = Number(req.params.id);
    if (
      requester.userId !== target &&
      !["ADMIN", "SUPER_USER", "CUSTOMER_SERVICE"].includes(requester.role)
    ) {
      throw Forbidden();
    }
    const settings = await prisma.userAccountSettings.findUnique({
      where: { userId: BigInt(target) },
    });
    if (!settings) throw NotFound("Settings not found");
    res.json({ success: true, data: settings });
  }),
);

router.post(
  "/upload-profile-image/:id",
  upload.single("image"),
  h(async (req, res) => {
    const requester = (req as any).user;
    const target = Number(req.params.id);
    if (
      requester.userId !== target &&
      !["ADMIN", "SUPER_USER"].includes(requester.role)
    )
      throw Forbidden();

    const file = req.file;
    if (!file) throw BadRequest("No image uploaded", "INVALID_INPUT");

    // Storage reference - replace with Vercel Blob put() in production.
    const reference = `uploads/profiles/${target}/${crypto.randomUUID()}.${file.mimetype.split("/")[1]}`;
    await prisma.userRecord.update({
      where: { userId: BigInt(target) },
      data: { profilePhotoUrl: reference },
    });
    res.status(201).json({
      success: true,
      message: "Profile image uploaded",
      data: { url: reference },
    });
  }),
);

router.post(
  "/enable-twofactor",
  h(async (req, res) => {
    const user = (req as any).user;
    const { authService } = await import("./auth.service.js");
    res.json(await authService.toggleTwoFactor(user.userId, true));
  }),
);

router.delete(
  "/remove-profile-image/:id",
  h(async (req, res) => {
    const requester = (req as any).user;
    const target = Number(req.params.id);
    if (
      requester.userId !== target &&
      !["ADMIN", "SUPER_USER"].includes(requester.role)
    )
      throw Forbidden();
    await prisma.userRecord.update({
      where: { userId: BigInt(target) },
      data: { profilePhotoUrl: null },
    });
    res.json({ success: true, message: "Profile image removed" });
  }),
);

export default router;
