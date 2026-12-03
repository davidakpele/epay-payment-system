import axios from 'axios';
import Decimal from 'decimal.js';

const BASE = 'https://api.flutterwave.com/v3';

function secretKey(): string {
  const k = process.env.FLUTTERWAVE_SECRET_KEY;
  if (!k) throw new Error('FLUTTERWAVE_SECRET_KEY is not configured');
  return k;
}

function client() {
  return axios.create({
    baseURL: BASE,
    timeout: 15000,
    headers: { Authorization: `Bearer ${secretKey()}`, 'Content-Type': 'application/json' },
  });
}

export async function initializePayment(opts: {
  tx_ref: string;
  amount: Decimal;
  currency: string;
  redirect_url?: string;
  customer: { email: string; name?: string; phonenumber?: string };
  metadata?: Record<string, unknown>;
}) {
  const { data } = await client().post('/payments', {
    tx_ref: opts.tx_ref,
    amount: Number(opts.amount),
    currency: opts.currency,
    redirect_url: opts.redirect_url,
    customer: opts.customer,
    ...(opts.metadata ? { meta: opts.metadata } : {}),
  });
  if (!data?.status || !data?.data?.link) {
    throw new Error('Flutterwave initialization failed for ' + opts.tx_ref);
  }
  return { link: data.data.link as string, tx_ref: opts.tx_ref };
}

export async function verifyTransaction(txRef: string) {
  const { data } = await client().get(`/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`);
  return data.data as {
    id: number;
    tx_ref: string;
    status: string;
    amount: number;
    currency: string;
    customer?: { email?: string };
    created_at?: string;
  };
}

export async function checkBalance(currency = 'NGN') {
  const { data } = await client().get(`/balances?currency=${encodeURIComponent(currency)}`);
  return data.data as { currency: string; available_balance: number; ledger_balance: number }[];
}
