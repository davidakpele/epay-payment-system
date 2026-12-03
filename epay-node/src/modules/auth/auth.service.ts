import { prisma } from "../../lib/prisma";
import bcrypt from "bcryptjs";
import { randomUUID, createHash } from "crypto";
import Decimal from "decimal.js";
import { z } from "zod";
import {
  BadRequest,
  NotFound,
  Conflict,
  Unauthorized,
  Locked,
} from "../../common/errors";
import {
  generateToken,
  generateRefreshToken,
  verifyToken,
  blacklistToken,
  decodeIgnoringExpiry,
} from "../../common/jwt";
import {
  recordFailedAttempt,
  checkLockout,
  resetOnSuccess,
} from "./lockout.service";
import {
  createSession,
  deactivateSession,
  deactivateAllSessions,
} from "./session.service";
import { notify, sms } from "../../common/services/notification";
import { extractIp, extractDevice } from "../../common/middleware/security";
import type { Request } from "express";
import { createWalletForUser } from "../wallet/wallet.service";
import { recordActivity } from "../../common/services/maintenance-usage";

// -- Schemas ---------------------------------------------------

export const registerSchema = z.object({
  email: z.string().email(),
  username: z
    .string()
    .min(3)
    .max(50)
    .regex(/^[a-zA-Z0-9_.]+$/),
  password: z.string().min(8),
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  phoneNumber: z.string().optional(),
  country: z.string().optional(),
  referredByCode: z.string().optional(),
});

export const loginSchema = z.object({
  username: z.string().min(1), // email OR username, mirrors Java DaoAuthenticationProvider
  password: z.string().min(1),
  otp: z.string().optional(), // required when 2FA enabled
});

export const forgotPasswordSchema = z.object({ email: z.string().email() });
export const resetPasswordSchema = z.object({
  token: z.string().min(10),
  newPassword: z.string().min(8),
});
export const forgotUsernameSchema = z.object({ email: z.string().email() });
export const refreshSchema = z.object({ refreshToken: z.string().min(10) });
export const sendVerifyCodeSchema = z.object({ email: z.string().email() });
export const twoFactorToggleSchema = z.object({ enable: z.boolean() });

const EXPIRATION_MINUTES = 30;
const OTP_EXPIRATION_MINUTES = 10;

function generateReferralCode(): string {
  return randomUUID().slice(0, 8).toUpperCase();
}

function hashToken(t: string): string {
  return createHash("sha256").update(t).digest("hex");
}

// -- Register --------------------------------------------------

export async function register(input: z.infer<typeof registerSchema>) {
  const existing = await prisma.user.findFirst({
    where: { OR: [{ email: input.email }, { username: input.username }] },
  });
  if (existing) {
    throw Conflict(
      existing.email === input.email
        ? "Email is already registered"
        : "Username is taken",
      "DUPLICATE",
    );
  }

  const hashed = await bcrypt.hash(input.password, 10);
  const verificationToken = randomUUID();

  const user = await prisma.user.create({
    data: {
      userUuid: randomUUID(),
      email: input.email,
      password: hashed,
      username: input.username,
      role: "USER",
      accountType: "PERSONAL",
      kycTier: "TIER_0",
      kycStatus: "NOT_STARTED",
      enabled: false,
      record: {
        create: {
          firstName: input.firstName,
          lastName: input.lastName,
          phoneNumber: input.phoneNumber,
          country: input.country,
          referralCode: generateReferralCode(),
          referredByCode: input.referredByCode,
          profileComplete: Boolean(input.phoneNumber && input.country),
        },
      },
      settings: { create: {} },
    },
    include: { record: true },
  });

  await prisma.verificationToken.create({
    data: {
      userId: user.id,
      token: verificationToken,
      expirationTime: new Date(Date.now() + 24 * 3600 * 1000),
    },
  });

  void notify
    .otp(user.email, "verification", "Verify your ePay account")
    .then(() =>
      notify.otp(user.email, verificationToken, "Verify your ePay account"),
    );

  return {
    success: true,
    message:
      "Registration successful. Check your email to verify your account.",
    data: {
      userId: Number(user.id),
      username: user.username,
      email: user.email,
      verificationToken:
        process.env.NODE_ENV !== "production" ? verificationToken : undefined,
    },
  };
}

// -- Login -----------------------------------------------------

export async function login(input: z.infer<typeof loginSchema>, req: Request) {
  const clientIp = extractIp(req);
  const device = extractDevice(req);

  const user = await prisma.user.findFirst({
    where: { OR: [{ email: input.username }, { username: input.username }] },
    include: { record: true },
  });
  if (!user) throw BadRequest("Invalid user credentials.");

  const lockout = await checkLockout(Number(user.id), clientIp);
  if (lockout.locked) {
    throw Locked(
      `Account is temporarily locked due to repeated failed login attempts. Try again in ${Math.max(
        1,
        Math.floor(lockout.retryAfterSeconds / 60),
      )} minute(s).`,
    );
  }

  if (user.accountLocked) {
    throw Unauthorized(
      "Sorry, this account is currently locked. Please contact customer service.",
    );
  }
  if (!user.enabled) {
    throw Unauthorized(
      "Sorry, this account is currently suspended. Please contact customer service to reactivate.",
    );
  }

  const passwordOk = await bcrypt.compare(input.password, user.password);
  if (!passwordOk) {
    await recordFailedAttempt(Number(user.id), clientIp);
    await prisma.userAttempt.create({
      data: {
        userId: user.id,
        attemptType: "LOGIN",
        success: false,
        timestamp: new Date(),
      },
    });
    throw BadRequest("Invalid user credentials.");
  }

  // 2FA branch (mirrors handleTwoFactorAuth)
  if (user.twoFactorEnabled) {
    if (!input.otp) {
      const otp = String(Math.floor(100000 + Math.random() * 900000));
      await prisma.twoFactorAuthentication.create({
        data: {
          userId: user.id,
          otp,
          token: randomUUID(),
          expirationTime: new Date(
            Date.now() + OTP_EXPIRATION_MINUTES * 60 * 1000,
          ),
        },
      });
      void notify.otp(user.email, otp, "Your ePay login verification code");
      const phone = user.record?.phoneNumber;
      if (phone) void sms.sendOtp(phone, otp);
      return {
        status: 200,
        body: {
          success: false,
          twoFactorRequired: true,
          message: "A verification code has been sent to your email.",
        },
      };
    }
    const tfa = await prisma.twoFactorAuthentication.findFirst({
      where: { userId: user.id, otp: input.otp },
      orderBy: { id: "desc" },
    });
    if (!tfa || !tfa.expirationTime || tfa.expirationTime < new Date()) {
      throw Unauthorized("Invalid or expired verification code.");
    }
    await prisma.twoFactorAuthentication.delete({ where: { id: tfa.id } });
  }

  await resetOnSuccess(Number(user.id));
  await prisma.userAttempt.create({
    data: {
      userId: user.id,
      attemptType: "LOGIN",
      success: true,
      timestamp: new Date(),
    },
  });

  const session = await createSession(Number(user.id), {
    ip: clientIp,
    device,
    userAgent: req.headers["user-agent"] ?? "",
  });

  const tokenId = randomUUID();
  const authMethods = user.twoFactorEnabled
    ? ["PASSWORD", "OTP"]
    : ["PASSWORD"];
  const jwtToken = generateToken(user, session.sessionId, tokenId, authMethods);
  const refreshTokenStr = generateRefreshToken(
    user,
    session.sessionId,
    tokenId,
  );

  const rec = user.record;
  void notify.loginAlert(
    user.email,
    `${rec?.firstName ?? ""} ${rec?.lastName ?? ""}`.trim(),
    user.username,
    new Date().toISOString(),
    clientIp,
    device,
  );

  return {
    status: 200,
    headers: {
      "X-Session-ID": session.sessionId,
      "X-Session-Expires": session.expiresAt.toISOString(),
    },
    body: {
      success: true,
      message: "Login successful",
      jwt: jwtToken,
      refreshToken: refreshTokenStr,
      email: user.email,
      userId: Number(user.id),
      session: true,
      sessionId: session.sessionId,
      username: user.username,
      is_verify: user.enabled,
      is_profile_complete: rec?.profileComplete ?? false,
      referral_code: rec?.referralCode,
      date_of_birth: rec?.dateOfBirth,
      country: rec?.country,
      state: rec?.state,
      city: rec?.city,
      gender: rec?.gender,
      phone_number: rec?.phoneNumber,
      fullname: `${rec?.firstName ?? ""} ${rec?.lastName ?? ""}`.trim(),
      twoFactorAuthEnabled: user.twoFactorEnabled,
    },
  };
}

// -- Verify / resend -------------------------------------------

export async function verifyUser(token: string) {
  const vt = await prisma.verificationToken.findFirst({ where: { token } });
  if (!vt?.userId) throw BadRequest("Invalid verification token.");

  const user = await prisma.user.findUnique({ where: { id: vt.userId } });
  if (!user) throw BadRequest("User not found.");
  if (user.enabled)
    return {
      success: true,
      message: `Hi ${user.username}, your account has already been verified.`,
    };

  if (vt.expirationTime && vt.expirationTime.getTime() - Date.now() < 0) {
    throw Conflict(
      "Verification token has expired. Click resend to get a new token.",
    );
  }

  await createWalletForUser(Number(user.id), "NGN");
  await prisma.user.update({
    where: { id: user.id },
    data: { enabled: true, emailVerified: true },
  });
  const rec = await prisma.userRecord.findUnique({
    where: { userId: user.id },
  });
  if (rec) {
    await prisma.userRecord.update({
      where: { userId: user.id },
      data: { profileComplete: true },
    });
  }
  await prisma.authorizeUserVerification.create({ data: { userId: user.id } });
  await prisma.verificationToken.deleteMany({ where: { token } });

  return { success: true, message: "User registration verified successfully." };
}

export async function resendVerification(emailOrUsername: string) {
  const user = await prisma.user.findFirst({
    where: { OR: [{ email: emailOrUsername }, { username: emailOrUsername }] },
  });
  if (!user) throw NotFound("User not found");
  if (user.enabled)
    return {
      success: true,
      message: "This account has already been verified.",
    };

  const newToken = randomUUID();
  await prisma.verificationToken.updateMany({
    where: { userId: user.id },
    data: {
      token: newToken,
      expirationTime: new Date(Date.now() + EXPIRATION_MINUTES * 60 * 1000),
    },
  });
  void notify.otp(user.email, newToken, "Verify your ePay account");
  return {
    success: true,
    message: "A new verification link has been sent to your email.",
  };
}

export async function sendVerifyCode(
  input: z.infer<typeof sendVerifyCodeSchema>,
) {
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  if (!user) throw NotFound("User not found");
  const code = String(Math.floor(100000 + Math.random() * 900000));
  await prisma.verificationToken.create({
    data: {
      userId: user.id,
      token: code,
      expirationTime: new Date(Date.now() + OTP_EXPIRATION_MINUTES * 60 * 1000),
    },
  });
  void notify.otp(user.email, code, "Your ePay verification code");
  const rec = await prisma.userRecord.findUnique({
    where: { userId: user.id },
  });
  if (rec?.phoneNumber) void sms.sendOtp(rec.phoneNumber, code);
  return { success: true, message: "Verification code sent." };
}

// -- Password reset --------------------------------------------

export async function forgotPassword(
  input: z.infer<typeof forgotPasswordSchema>,
  req: Request,
) {
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  if (!user) {
    // Do not leak existence
    return {
      success: true,
      message: "If that email exists, a reset link has been sent.",
    };
  }
  const token = randomUUID();
  await prisma.passwordResetToken.create({
    data: {
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + EXPIRATION_MINUTES * 60 * 1000),
      requestedFromIp: extractIp(req),
    },
  });
  void notify.passwordReset(user.email, token);
  return {
    success: true,
    message: "If that email exists, a reset link has been sent.",
  };
}

export async function resetPassword(
  input: z.infer<typeof resetPasswordSchema>,
) {
  const prt = await prisma.passwordResetToken.findUnique({
    where: { tokenHash: hashToken(input.token) },
  });
  if (!prt || prt.isUsed || prt.expiresAt < new Date()) {
    throw BadRequest("Invalid or expired reset token.");
  }
  const user = await prisma.user.findUnique({ where: { id: prt.userId } });
  if (!user) throw BadRequest("User not found.");

  await prisma.user.update({
    where: { id: user.id },
    data: { password: await bcrypt.hash(input.newPassword, 10) },
  });
  await prisma.passwordResetToken.update({
    where: { id: prt.id },
    data: { isUsed: true, usedAt: new Date() },
  });
  await deactivateAllSessions(Number(user.id));
  return {
    success: true,
    message: "Password has been reset. Please log in again.",
  };
}

export async function forgotUsername(
  input: z.infer<typeof forgotUsernameSchema>,
) {
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  if (!user)
    return {
      success: true,
      message: "If that email exists, your username has been sent.",
    };
  void notify.otp(user.email, user.username, "Your ePay username");
  return {
    success: true,
    message: "If that email exists, your username has been sent.",
  };
}

// -- Refresh / logout ------------------------------------------

export async function refresh(input: z.infer<typeof refreshSchema>) {
  const decoded = decodeIgnoringExpiry(input.refreshToken);
  if (!decoded || decoded.token?.type !== "REFRESH")
    throw Unauthorized("Invalid refresh token");

  let claims;
  try {
    claims = verifyToken(input.refreshToken);
  } catch {
    throw Unauthorized("Refresh token is expired or invalid");
  }

  const user = await prisma.user.findUnique({
    where: { id: BigInt(claims.userId ?? 0) },
    include: { record: true },
  });
  if (!user) throw Unauthorized("User no longer exists");

  // Token rotation: blacklist the old jti for the refresh TTL window
  const ttl = Number(process.env.JWT_REFRESH_DAYS ?? 7) * 24 * 3600;
  if (claims.jti) await blacklistToken(claims.jti, ttl);

  const tokenId = randomUUID();
  const session = await createSession(Number(user.id));
  const jwtToken = generateToken(user, session.sessionId, tokenId, [
    "PASSWORD",
  ]);
  const refreshTokenStr = generateRefreshToken(
    user,
    session.sessionId,
    tokenId,
  );

  return {
    success: true,
    message: "Token refreshed",
    jwt: jwtToken,
    refreshToken: refreshTokenStr,
    sessionId: session.sessionId,
  };
}

export async function logout(token: string) {
  const decoded = decodeIgnoringExpiry(token);
  if (decoded?.jti && decoded.exp) {
    await blacklistToken(
      decoded.jti,
      decoded.exp - Math.floor(Date.now() / 1000),
    );
  }
  if (decoded?.sid) await deactivateSession(decoded.sid);
  return { success: true, message: "Logged out successfully" };
}

// -- 2FA toggle -----------------------------------------------

export async function toggleTwoFactor(userId: number, enable: boolean) {
  const user = await prisma.user.findUnique({ where: { id: BigInt(userId) } });
  if (!user) throw NotFound("User not found");
  await prisma.user.update({
    where: { id: user.id },
    data: { twoFactorEnabled: enable },
  });
  if (enable) await deactivateAllSessions(userId);
  return {
    success: true,
    message: `Two-factor authentication ${enable ? "enabled" : "disabled"}.`,
  };
}

export { recordActivity };

// -- Aggregate export (matches the `{ authService as svc }` import convention) --

export const authService = {
  registerSchema,
  loginSchema,
  sendVerifyCodeSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  forgotUsernameSchema,
  refreshSchema,
  twoFactorToggleSchema,
  register,
  login,
  verifyUser,
  resendVerification,
  sendVerifyCode,
  forgotPassword,
  resetPassword,
  forgotUsername,
  refresh,
  logout,
  toggleTwoFactor,
};
