import { Router, Request, Response, NextFunction } from "express";
import { prisma } from "../../lib/prisma";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { requireRole } from "../../common/middleware/auth";
import { BadRequest, NotFound, Forbidden } from "../../common/errors";
import { deactivateAllSessions } from "./session.service";

const router = Router();

// All /user routes are authenticated (app-level requireAuth) with ROLE_USER,
// admin variants allow ADMIN/SUPER_USER.

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);
}

const profileUpdateSchema = z.object({
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  phoneNumber: z.string().optional(),
  gender: z.string().optional(),
  dateOfBirth: z.string().optional(),
  country: z.string().optional(),
  state: z.string().optional(),
  city: z.string().optional(),
  address: z.string().max(500).optional(),
});

const settingsSchema = z.object({
  isEmailAlert: z.boolean().optional(),
  isTransactionAlert: z.boolean().optional(),
  isLoginAlert: z.boolean().optional(),
  isReceiveMarketingNews: z.boolean().optional(),
  isReceiveSmsMessage: z.boolean().optional(),
  preferredLanguage: z.string().optional(),
  timeZone: z.string().optional(),
});

const passwordChangeSchema = z.object({
  oldPassword: z.string().min(1),
  newPassword: z.string().min(8),
});

router.get(
  "/profile",
  h(async (req, res) => {
    const user = (req as any).user;
    const u = await prisma.user.findUnique({
      where: { id: BigInt(user.userId) },
      include: { record: true, settings: true },
    });
    if (!u) throw NotFound("User not found");
    res.json({
      success: true,
      data: {
        userId: Number(u.id),
        userUuid: u.userUuid,
        email: u.email,
        username: u.username,
        role: u.role,
        accountType: u.accountType,
        kycTier: u.kycTier,
        kycStatus: u.kycStatus,
        enabled: u.enabled,
        twoFactorEnabled: u.twoFactorEnabled,
        lastLoginAt: u.lastLoginAt,
        profile: u.record && {
          firstName: u.record.firstName,
          lastName: u.record.lastName,
          phoneNumber: u.record.phoneNumber,
          gender: u.record.gender,
          dateOfBirth: u.record.dateOfBirth,
          country: u.record.country,
          state: u.record.state,
          city: u.record.city,
          address: u.record.address,
          referralCode: u.record.referralCode,
          totalReferrals: u.record.totalReferrals,
          profilePhotoUrl: u.record.profilePhotoUrl,
          profileComplete: u.record.profileComplete,
        },
        settings: u.settings && {
          isEmailAlert: u.settings.isEmailAlert,
          isTransactionAlert: u.settings.isTransactionAlert,
          isLoginAlert: u.settings.isLoginAlert,
          isReceiveMarketingNews: u.settings.isReceiveMarketingNews,
          isReceiveSmsMessage: u.settings.isReceiveSmsMessage,
          preferredLanguage: u.settings.preferredLanguage,
          timeZone: u.settings.timeZone,
        },
      },
    });
  }),
);

router.get(
  "/:userId(\\d+)",
  h(async (req, res) => {
    const requester = (req as any).user;
    const target = Number(req.params.userId);
    if (
      requester.userId !== target &&
      !["ADMIN", "SUPER_USER", "CUSTOMER_SERVICE"].includes(requester.role)
    ) {
      throw Forbidden("You can only view your own profile");
    }
    const u = await prisma.user.findUnique({
      where: { id: BigInt(target) },
      include: { record: true },
    });
    if (!u) throw NotFound("User not found");
    res.json({
      success: true,
      data: {
        userId: Number(u.id),
        username: u.username,
        email: u.email,
        role: u.role,
        kycStatus: u.kycStatus,
        profile: u.record,
      },
    });
  }),
);

router.get(
  "/username/:username",
  h(async (req, res) => {
    const u = await prisma.user.findUnique({
      where: { username: req.params.username },
      include: { record: true },
    });
    if (!u) throw NotFound("User not found");
    res.json({
      success: true,
      data: {
        userId: Number(u.id),
        username: u.username,
        fullname: u.record
          ? `${u.record.firstName} ${u.record.lastName}`
          : u.username,
      },
    });
  }),
);

router.put(
  "/profile",
  h(async (req, res) => {
    const user = (req as any).user;
    const parsed = profileUpdateSchema.parse(req.body ?? {});
    const u = await prisma.user.findUnique({
      where: { id: BigInt(user.userId) },
      include: { record: true },
    });
    if (!u?.record) throw NotFound("User record not found");
    const complete = Boolean(
      (parsed.firstName ?? u.record.firstName) &&
      (parsed.lastName ?? u.record.lastName) &&
      (parsed.phoneNumber ?? u.record.phoneNumber) &&
      (parsed.country ?? u.record.country),
    );
    const updated = await prisma.userRecord.update({
      where: { userId: u.id },
      data: {
        ...(parsed.firstName !== undefined
          ? { firstName: parsed.firstName }
          : {}),
        ...(parsed.lastName !== undefined ? { lastName: parsed.lastName } : {}),
        ...(parsed.phoneNumber !== undefined
          ? { phoneNumber: parsed.phoneNumber }
          : {}),
        ...(parsed.gender !== undefined ? { gender: parsed.gender } : {}),
        ...(parsed.dateOfBirth !== undefined
          ? { dateOfBirth: new Date(parsed.dateOfBirth) }
          : {}),
        ...(parsed.country !== undefined ? { country: parsed.country } : {}),
        ...(parsed.state !== undefined ? { state: parsed.state } : {}),
        ...(parsed.city !== undefined ? { city: parsed.city } : {}),
        ...(parsed.address !== undefined ? { address: parsed.address } : {}),
        profileComplete: complete,
      },
    });
    res.json({
      success: true,
      message: "Profile updated",
      data: { profileComplete: updated.profileComplete },
    });
  }),
);

router.put(
  "/profile/:userId",
  requireRole("ADMIN", "SUPER_USER"),
  h(async (req, res) => {
    const parsed = profileUpdateSchema.parse(req.body ?? {});
    const target = Number(req.params.userId);
    const rec = await prisma.userRecord.findUnique({
      where: { userId: BigInt(target) },
    });
    if (!rec) throw NotFound("User record not found");
    await prisma.userRecord.update({
      where: { userId: BigInt(target) },
      data: {
        ...(parsed.firstName !== undefined
          ? { firstName: parsed.firstName }
          : {}),
        ...(parsed.lastName !== undefined ? { lastName: parsed.lastName } : {}),
        ...(parsed.phoneNumber !== undefined
          ? { phoneNumber: parsed.phoneNumber }
          : {}),
        ...(parsed.country !== undefined ? { country: parsed.country } : {}),
        ...(parsed.city !== undefined ? { city: parsed.city } : {}),
        ...(parsed.state !== undefined ? { state: parsed.state } : {}),
      },
    });
    res.json({ success: true, message: "Profile updated" });
  }),
);

router.put(
  "/settings/notifications",
  h(async (req, res) => {
    const user = (req as any).user;
    const parsed = settingsSchema.parse(req.body ?? {});
    await prisma.userAccountSettings.upsert({
      where: { userId: BigInt(user.userId) },
      create: { userId: BigInt(user.userId), ...parsed },
      update: parsed,
    });
    res.json({ success: true, message: "Notification settings updated" });
  }),
);

router.put(
  "/settings/preferences",
  h(async (req, res) => {
    const user = (req as any).user;
    const parsed = settingsSchema.parse(req.body ?? {});
    await prisma.userAccountSettings.upsert({
      where: { userId: BigInt(user.userId) },
      create: { userId: BigInt(user.userId), ...parsed },
      update: parsed,
    });
    res.json({ success: true, message: "Preferences updated" });
  }),
);

router.post(
  "/2fa/toggle",
  h(async (req, res) => {
    const user = (req as any).user;
    const enable = Boolean((req.body ?? {}).enable);
    const { authService } = await import("./auth.service.js");
    res.json(await authService.toggleTwoFactor(user.userId, enable));
  }),
);

router.delete(
  "/account",
  h(async (req, res) => {
    const user = (req as any).user;
    // 30-day scheduled deletion (mirrors Java behavior: mark and deactivate)
    await prisma.userAccountCaseReport.create({
      data: {
        username: user.username,
        userId: BigInt(user.userId),
        reasons: "USER_REQUESTED_DELETION",
        action: "SCHEDULED_DELETE",
      },
    });
    await deactivateAllSessions(user.userId);
    await prisma.user.update({
      where: { id: BigInt(user.userId) },
      data: {
        enabled: false,
        accountLockedReason: "Pending deletion (30 days)",
      },
    });
    res.json({
      success: true,
      message:
        "Account deletion scheduled. You have 30 days to cancel by contacting support.",
    });
  }),
);

router.put(
  "/settings/update-password",
  h(async (req, res) => {
    const user = (req as any).user;
    const parsed = passwordChangeSchema.parse(req.body ?? {});
    const u = await prisma.user.findUnique({
      where: { id: BigInt(user.userId) },
    });
    if (!u) throw NotFound("User not found");
    const ok = await bcrypt.compare(parsed.oldPassword, u.password);
    if (!ok)
      throw BadRequest("Current password is incorrect", "INVALID_CREDENTIALS");
    await prisma.user.update({
      where: { id: u.id },
      data: { password: await bcrypt.hash(parsed.newPassword, 10) },
    });
    await deactivateAllSessions(user.userId);
    res.json({
      success: true,
      message: "Password updated. Please log in again.",
    });
  }),
);

router.put(
  "/:id(\\d+)/account/lock",
  requireRole("ADMIN", "SUPER_USER"),
  h(async (req, res) => {
    const target = Number(req.params.id);
    const reason = (req.body ?? {}).reason ?? "Locked by admin";
    await prisma.user.update({
      where: { id: BigInt(target) },
      data: {
        accountLocked: true,
        accountLockedAt: new Date(),
        accountLockedReason: reason,
      },
    });
    await deactivateAllSessions(target);
    res.json({ success: true, message: "Account locked" });
  }),
);

router.put(
  "/:id(\\d+)/account/block",
  requireRole("ADMIN", "SUPER_USER", "CUSTOMER_SERVICE"),
  h(async (req, res) => {
    const target = Number(req.params.id);
    const reason = (req.body ?? {}).reason ?? "Blocked by admin";
    await prisma.user.update({
      where: { id: BigInt(target) },
      data: { enabled: false, accountLockedReason: reason },
    });
    await deactivateAllSessions(target);
    res.json({ success: true, message: "Account blocked" });
  }),
);

export default router;
