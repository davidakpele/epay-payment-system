/**
 * Central request-body schema registry for Swagger UI.
 * Keys are "METHOD /path" (lowercase method, exact path string).
 * Values are the Zod schema for that endpoint's JSON body.
 *
 * We import the Zod schemas that already exist in each service and
 * re-export them here so the docs builder can find them in one place
 * without circular imports.
 */

import { z } from "zod";

// ── Auth ─────────────────────────────────────────────────────────
import {
  registerSchema,
  loginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  forgotUsernameSchema,
  refreshSchema,
  sendVerifyCodeSchema,
} from "../auth/auth.service";

// ── User settings / profile ─────────────────────────────────────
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

const passwordChangeSchema = z.object({
  oldPassword: z.string().min(1),
  newPassword: z.string().min(8),
});

const twoFactorToggleSchema = z.object({ enable: z.boolean() });

// ── Wallet ───────────────────────────────────────────────────────
import {
  transferSchema,
  addCurrencySchema,
  swapSchema,
  setPinSchema,
  changePinSchema,
  adminAdjustSchema,
  refundSchema,
  internalDebitSchema,
} from "../wallet/wallet.service";

// ── Deposit / Withdraw ───────────────────────────────────────────
import { initiateSchema, verifySchema } from "../deposit/deposit.service";
import {
  userWithdrawSchema,
  bankWithdrawSchema,
} from "../withdraw/withdraw.service";

// ── Bank ─────────────────────────────────────────────────────────
import { addBankSchema, bulkDeleteSchema as bankBulkDelete } from "../bank/bank.service";

// ── Beneficiary ──────────────────────────────────────────────────
import {
  createBeneficiarySchema,
  updateBeneficiarySchema,
  bulkDeleteSchema as beneficiaryBulkDelete,
} from "../beneficiary/beneficiary.service";

// ── Bills ────────────────────────────────────────────────────────
import {
  airtimeSchema,
  dataSchema,
  cableTvSchema,
  electricitySchema,
  bettingSchema,
  shoppingSchema,
} from "../bills/bills.service";

// ── Investment ───────────────────────────────────────────────────
const investmentCalculateSchema = z.object({
  amount: z.string().or(z.number()),
  planId: z.string(),
});
const investmentCreateSchema = z.object({
  amount: z.string().or(z.number()),
  planId: z.string(),
  currency: z.string().default("NGN"),
  transactionPin: z.string().regex(/^\d{4,6}$/),
  idempotencyKey: z.string().min(8),
});

// ── Virtual cards ────────────────────────────────────────────────
const issueCardSchema = z.object({
  currency: z.string().default("NGN"),
  cardType: z.enum(["VIRTUAL", "PREMIUM"]),
  cardHolderName: z.string().optional(),
});
const fundCardSchema = z.object({
  amount: z.string().or(z.number()),
  transactionPin: z.string(),
  idempotencyKey: z.string().min(8),
});
const cardStatusSchema = z.object({
  status: z.enum(["ACTIVE", "FROZEN", "CANCELLED"]),
});

// ── Support / Tickets ────────────────────────────────────────────
import { createTicketSchema } from "../support/ticket.service";

const replySchema = z.object({
  message: z.string().min(1).max(5000),
  isInternal: z.boolean().optional(),
});

// ── Admin ────────────────────────────────────────────────────────
const createStaffSchema = z.object({
  email: z.string().email(),
  username: z.string().min(3).max(50),
  password: z.string().min(8),
  role: z.enum(["ADMIN", "CUSTOMER_SERVICE", "EDITOR", "USER"]),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
});
const adminLockSchema = z.object({ reason: z.string().optional() });
const adminUpdateUserSchema = z.object({
  role: z.string().optional(),
  kycTier: z.string().optional(),
  kycStatus: z.string().optional(),
  enabled: z.boolean().optional(),
});
const adminWalletPinSchema = z.object({
  pin: z.string().regex(/^\d{4,6}$/),
});
const adminTxnNoteSchema = z.object({ adminNote: z.string().max(1000) });
const adminTxnFlagSchema = z.object({ flag: z.boolean() });
const adminFeeConfigSchema = z.object({
  currencyCode: z.string().min(2).max(3),
  feeType: z.enum(["FLAT", "PERCENTAGE"]),
  feeAmount: z.string().or(z.number()).optional(),
  feePercentage: z.string().or(z.number()).optional(),
  minimumFee: z.string().or(z.number()).optional(),
  maximumFee: z.string().or(z.number()).optional(),
});
const adminWaiveSchema = z.object({ maintenanceTransactionId: z.number() });
const liquidityTopupSchema = z.object({
  amount: z.string().or(z.number()),
  reference: z.string().optional(),
  currency: z.string().default("NGN"),
});
const liquidityConfigSchema = z.object({
  alertThreshold: z.string().or(z.number()).optional(),
  blockThreshold: z.string().or(z.number()).optional(),
  alertEmails: z.string().optional(),
  alertsEnabled: z.boolean().optional(),
});
const blacklistSchema = z.object({
  type: z.enum(["USER", "IP", "ACCOUNT", "DEVICE"]),
  value: z.string().min(1),
  reason: z.string().optional(),
  expiresAt: z.string().optional(),
});

// ── Developer portal ─────────────────────────────────────────────
const createAppSchema = z.object({
  appName: z.string().min(2).max(100),
  description: z.string().max(500).optional(),
  websiteUrl: z.string().url().optional(),
});
const webhookCreateSchema = z.object({
  url: z.string().url(),
  subscribedEvents: z.array(z.string()).min(1),
});

// ── Registry (method path -> ZodSchema) ─────────────────────────

type SchemaMap = Record<string, z.ZodTypeAny>;

export const REQUEST_BODY_SCHEMAS: SchemaMap = {
  // Auth
  "post /auth/register": registerSchema,
  "post /auth/login": loginSchema,
  "post /auth/send-verify-code": sendVerifyCodeSchema,
  "post /auth/forgot-password": forgotPasswordSchema,
  "post /auth/reset-password": resetPasswordSchema,
  "post /auth/forgot-username": forgotUsernameSchema,
  "post /auth/refresh": refreshSchema,

  // User
  "put /user/profile": profileUpdateSchema,
  "put /user/settings/notifications": z.object({
    isEmailAlert: z.boolean().optional(),
    isTransactionAlert: z.boolean().optional(),
    isLoginAlert: z.boolean().optional(),
    isReceiveMarketingNews: z.boolean().optional(),
    isReceiveSmsMessage: z.boolean().optional(),
    preferredLanguage: z.string().optional(),
    timeZone: z.string().optional(),
  }),
  "put /user/settings/preferences": z.object({
    preferredLanguage: z.string().optional(),
    timeZone: z.string().optional(),
  }),
  "put /user/settings/update-password": passwordChangeSchema,
  "post /user/2fa/toggle": twoFactorToggleSchema,

  // Wallet
  "post /wallet": z.object({ baseCurrency: z.string().default("NGN") }),
  "post /wallet/transfer": transferSchema,
  "patch /wallet/balance": adminAdjustSchema,
  "post /wallet/refund": refundSchema,
  "post /wallet/internal/maintenance/debit": internalDebitSchema,
  "post /wallet/internal/investment/debit": internalDebitSchema,
  "post /wallet/internal/investment/credit": internalDebitSchema,
  "post /wallet/internal/savings/debit": internalDebitSchema,
  "post /wallet/internal/savings/credit": internalDebitSchema,

  // Deposit / Withdraw
  "post /deposit/initiate": initiateSchema,
  "post /deposit/verify": verifySchema,
  "post /withdrawals/user": userWithdrawSchema,
  "post /withdrawals/bank": bankWithdrawSchema,

  // Bank
  "post /bank": addBankSchema,
  "delete /bank": bankBulkDelete,

  // Beneficiaries
  "post /beneficiaries/create": createBeneficiarySchema,
  "delete /beneficiaries/bulk": beneficiaryBulkDelete,

  // Bills
  "post /bills/airtime": airtimeSchema,
  "post /bills/data": dataSchema,
  "post /bills/cabletv": cableTvSchema,
  "post /bills/electricity": electricitySchema,
  "post /bills/betting": bettingSchema,
  "post /bills/shopping": shoppingSchema,

  // Investments
  "post /investments/calculate": investmentCalculateSchema,
  "post /investments/create": investmentCreateSchema,

  // Virtual cards
  "post /virtual-cards": issueCardSchema,
  "patch /virtual-cards/{cardId}/balance": fundCardSchema,

  // Support & Tickets
  "post /support/tickets": createTicketSchema,
  "post /support/chat": z.object({
    sessionId: z.string().optional(),
    message: z.string().min(1),
  }),
  "post /tickets": createTicketSchema,
  "post /tickets/{ticketId}/reply": z.object({ message: z.string().min(1) }),

  // Developer portal
  "post /developer/apps": createAppSchema,
  "put /developer/apps/{appId}": z.object({
    appName: z.string().optional(),
    description: z.string().optional(),
    websiteUrl: z.string().optional(),
  }),

  // Admin - users
  "post /admin/users": createStaffSchema,
  "put /admin/users/{userId}": adminUpdateUserSchema,
  "post /admin/users/{userId}/block": adminLockSchema,
  "post /admin/users/{userId}/unblock": adminLockSchema,
  "post /admin/users/{userId}/lock": adminLockSchema,
  "post /admin/users/{userId}/unlock": adminLockSchema,

  // Admin - wallets
  "post /admin/wallets/user/{userId}/pin": adminWalletPinSchema,

  // Admin - transactions
  "patch /admin/transactions/{txnId}/note": adminTxnNoteSchema,
  "patch /admin/transactions/{txnId}/flag": adminTxnFlagSchema,

  // Admin - tickets
  "post /admin/tickets": z.object({
    userId: z.number(),
    subject: z.string(),
    description: z.string(),
    category: z.string().optional(),
    priority: z.string().optional(),
  }),
  "post /admin/tickets/{ticketId}/reply": replySchema,

  // Admin - super
  "post /admin/super/staff": createStaffSchema,
  "put /admin/super/staff/{staffId}": z.object({
    email: z.string().email().optional(),
    username: z.string().optional(),
    enabled: z.boolean().optional(),
  }),
  "patch /admin/super/staff/{staffId}/role": z.object({
    role: z.enum(["ADMIN", "CUSTOMER_SERVICE", "EDITOR"]),
  }),

  // Admin - liquidity
  "post /admin/liquidity/paystack/topup": liquidityTopupSchema,
  "post /admin/liquidity/flutterwave/topup": liquidityTopupSchema,
  "put /admin/liquidity/paystack/config": liquidityConfigSchema,
  "put /admin/liquidity/flutterwave/config": liquidityConfigSchema,

  // Admin - maintenance
  "post /admin/maintenance/fee-configs": adminFeeConfigSchema,
  "put /admin/maintenance/fee-configs/{id}": adminFeeConfigSchema,
  "patch /admin/maintenance/fee-configs/{id}/amount": z.object({
    feeAmount: z.string().or(z.number()),
  }),
  "post /admin/maintenance/transactions/waive": adminWaiveSchema,
  "post /admin/maintenance/batch/trigger": z.object({
    limit: z.number().optional(),
  }),

  // Admin - developer
  "post /admin/developer/apps/{appId}/webhooks": webhookCreateSchema,
  "post /admin/developer/apps/{appId}/live/approve": z.object({}),

  // Admin - card fees
  "put /admin/virtual-cards/fees/{id}": z.object({
    feeAmount: z.string().or(z.number()).optional(),
    description: z.string().optional(),
  }),
  "patch /admin/virtual-cards/fees/{id}/amount": z.object({
    feeAmount: z.string().or(z.number()),
  }),

  // Blacklist
  "post /blacklist": blacklistSchema,

  // Admin currencies
  "post /admin/currencies": z.object({
    code: z.string().min(2).max(10),
    name: z.string().min(1),
    symbol: z.string().min(1),
    exchangeRate: z.string().or(z.number()),
    decimalPlaces: z.number().int().default(2),
    countryCode: z.string().optional(),
    defaultEligible: z.boolean().optional(),
  }),

  // KYC
  "post /kyc/submit/{tier}": z.object({}),
  "post /kyc/admin/{verificationId}/approve": z.object({}),
  "post /kyc/admin/{verificationId}/reject": z.object({
    reason: z.string().min(1),
  }),
};
