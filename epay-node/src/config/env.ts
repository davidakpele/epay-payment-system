import dotenv from 'dotenv';
import path from 'path';

// On Vercel, env vars are injected; locally load .env from epay-node root.
if (!process.env.VERCEL) {
  dotenv.config({ path: path.resolve(__dirname, '../../.env') });
}

function required(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return v;
}

function opt(name: string, fallback = ''): string {
  return process.env[name] ?? fallback;
}

export const env = {
  nodeEnv: opt('NODE_ENV', 'development'),
  isProduction: opt('NODE_ENV') === 'production',

  databaseUrl: process.env.DATABASE_URL ?? '',

  redisUrl: opt('REDIS_URL'),

  jwt: {
    secret: process.env.JWT_SECRET ?? '',
    issuer: opt('JWT_ISSUER', 'https://auth.epay.com'),
    audience: opt('JWT_AUDIENCE', 'Unified Dynamic Systems'),
    accessExpirationMinutes: Number(opt('JWT_ACCESS_MINUTES', '30')),
    refreshExpirationDays: Number(opt('JWT_REFRESH_DAYS', '7')),
    maxTokensPerUser: 5,
  },

  cors: {
    origins: opt('CORS_ALLOWED_ORIGINS', 'http://localhost:3000,http://localhost:8000')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },

  cronSecret: opt('CRON_SECRET'),
  internalServiceSecret: opt('INTERNAL_SERVICE_SECRET'),

  paystack: {
    secretKey: opt('PAYSTACK_SECRET_KEY'),
    publicKey: opt('PAYSTACK_PUBLIC_KEY'),
    baseUrl: 'https://api.paystack.co',
  },

  flutterwave: {
    secretKey: opt('FLUTTERWAVE_SECRET_KEY'),
    publicKey: opt('FLUTTERWAVE_PUBLIC_KEY'),
    encryptionKey: opt('FLUTTERWAVE_ENCRYPTION_KEY'),
    baseUrl: 'https://api.flutterwave.com/v3',
  },

  mail: {
    host: opt('MAIL_HOST', 'smtp.gmail.com'),
    port: Number(opt('MAIL_PORT', '587')),
    user: opt('GMAIL_USERNAME'),
    pass: opt('GMAIL_APP_PASSWORD'),
    from: opt('MAIL_FROM', 'ePay <no-reply@epay.com>'),
  },

  twilio: {
    accountSid: opt('TWILIO_ACCOUNT_SID'),
    authToken: opt('TWILIO_AUTH_TOKEN'),
    phoneNumber: opt('TWILIO_PHONE_NUMBER'),
    whatsappNumber: opt('TWILIO_WHATSAPP_NUMBER'),
  },

  superAdmin: {
    email: opt('SUPER_ADMIN_EMAIL'),
    password: opt('SUPER_ADMIN_PASSWORD'),
    username: opt('SUPER_ADMIN_USERNAME', 'superadmin'),
  },

  appUrl: opt('APP_URL'),
  bankingServiceEmail: opt('BANKING_SERVICE_EMAIL'),
};

export function assertProductionEnv(): void {
  if (env.nodeEnv === 'production' && !env.jwt.secret) {
    throw new Error('JWT_SECRET must be set in production');
  }
}
