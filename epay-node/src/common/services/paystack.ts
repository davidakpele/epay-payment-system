import axios from 'axios';
import { createHmac } from 'crypto';
import Decimal from 'decimal.js';

/**
 * Full Paystack client (mirrors PaystackClient + PaystackDepositGateway +
 * PaystackPayoutGateway in the Java code).
 */
const BASE = 'https://api.paystack.co';

function secretKey(): string {
  const k = process.env.PAYSTACK_SECRET_KEY;
  if (!k) throw new Error('PAYSTACK_SECRET_KEY is not configured');
  return k;
}

function client() {
  return axios.create({
    baseURL: BASE,
    timeout: 15000,
    headers: { Authorization: `Bearer ${secretKey()}`, 'Content-Type': 'application/json' },
  });
}

export interface InitializedTxn {
  authorization_url: string;
  access_code: string;
  reference: string;
}

export async function initializeTransaction(opts: {
  reference: string;
  email: string;
  amount: Decimal; // major units
  currency: string;
  callbackUrl?: string;
  metadata?: Record<string, unknown>;
}): Promise<InitializedTxn> {
  const { data } = await client().post('/transaction/initialize', {
    reference: opts.reference,
    email: opts.email,
    amount: Number(opts.amount.times(100).floor()),
    currency: opts.currency,
    ...(opts.callbackUrl ? { callback_url: opts.callbackUrl } : {}),
    ...(opts.metadata ? { metadata: opts.metadata } : {}),
  });
  if (!data?.status || !data?.data) {
    throw new Error('Paystack initialization returned no data for reference ' + opts.reference);
  }
  return {
    authorization_url: data.data.authorization_url,
    access_code: data.data.access_code,
    reference: data.data.reference,
  };
}

export interface PaystackTxn {
  status: string;
  reference: string;
  amount: number; // kobo
  currency: string;
  paid_at?: string;
  customer?: { email?: string };
  id?: number;
}

export async function verifyTransaction(reference: string): Promise<PaystackTxn | null> {
  const { data } = await client().get(`/transaction/verify/${encodeURIComponent(reference)}`);
  return data?.status && data?.data ? data.data : null;
}

export interface TransferResult {
  transfer_code: string;
  reference: string;
  status: string;
}

export async function createTransfer(opts: {
  source: 'balance';
  amount: Decimal; // major units
  recipient: string; // recipient code
  reason?: string;
  reference: string;
  currency?: string;
}): Promise<TransferResult> {
  const { data } = await client().post('/transfer', {
    source: opts.source,
    amount: Number(opts.amount.times(100).floor()),
    recipient: opts.recipient,
    reason: opts.reason,
    reference: opts.reference,
    currency: opts.currency ?? 'NGN',
  });
  return data.data;
}

export async function finalizeTransfer(transferCode: string, otp: string) {
  const { data } = await client().post('/transfer/finalize_transfer', { transfer_code: transferCode, otp });
  return data.data;
}

export async function listBanks(country = 'Nigeria') {
  const { data } = await client().get(`/bank?country=${encodeURIComponent(country)}`);
  return (data.data ?? []) as { name: string; code: string; active: boolean }[];
}

export async function resolveAccountNumber(accountNumber: string, bankCode: string) {
  const { data } = await client().get(
    `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`
  );
  return data.data as { account_number: string; account_name: string };
}

export async function createRecipient(opts: {
  type: 'nuban';
  name: string;
  account_number: string;
  bank_code: string;
  currency?: string;
}) {
  const { data } = await client().post('/transferrecipient', {
    type: opts.type,
    name: opts.name,
    account_number: opts.account_number,
    bank_code: opts.bank_code,
    currency: opts.currency ?? 'NGN',
  });
  return data.data as { recipient_code: string };
}

export async function checkBalance() {
  const { data } = await client().get('/balance');
  return (data.data ?? []) as { currency: string; balance: number }[];
}

/** Verify X-Paystack-Signature (HMAC SHA512 of the raw body with the secret key). */
export function verifyWebhookSignature(rawBody: string, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = createHmac('sha512', secretKey()).update(rawBody).digest('hex');
  return expected === signature;
}
