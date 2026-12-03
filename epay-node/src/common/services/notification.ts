import nodemailer, { type Transporter } from "nodemailer";

/**
 * Mirrors the notification module: in-process email publishers.
 * All are fire-and-forget - errors are logged, never thrown.
 */

let transporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  const user = process.env.GMAIL_USERNAME;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.MAIL_HOST ?? "smtp.gmail.com",
      port: Number(process.env.MAIL_PORT ?? 587),
      secure: Number(process.env.MAIL_PORT ?? 587) === 465,
      auth: { user, pass },
    });
  }
  return transporter;
}

const FROM = process.env.MAIL_FROM ?? "ePay <no-reply@epay.com>";

async function send(to: string, subject: string, html: string): Promise<void> {
  try {
    const t = getTransporter();
    if (!t) {
      console.log(`[mail:disabled] would send "${subject}" to ${to}`);
      return;
    }
    await t.sendMail({ from: FROM, to, subject, html });
  } catch (e) {
    console.error("[mail]", (e as Error).message);
  }
}

function wrap(title: string, body: string): string {
  return `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;border:1px solid #eee;border-radius:8px;overflow:hidden">
    <div style="background:#0b5fff;color:#fff;padding:16px 24px;font-size:18px;font-weight:bold">ePay</div>
    <div style="padding:24px"><h2 style="color:#333;font-size:16px">${title}</h2>${body}
    <p style="color:#999;font-size:12px;margin-top:24px">If you did not perform this action, contact support immediately.</p></div>
  </div>`;
}

export const notify = {
  loginAlert(
    to: string,
    fullName: string,
    username: string,
    when: string,
    ip: string,
    device: string,
  ) {
    return send(
      to,
      "New login to your ePay account",
      wrap(
        "New sign-in detected",
        `<p>Hi ${fullName},</p><p>Your account <b>${username}</b> was just signed in.</p>
        <p><b>Time:</b> ${when}<br><b>IP:</b> ${ip}<br><b>Device:</b> ${device}</p>`,
      ),
    );
  },

  debit(
    to: string,
    amount: string,
    currency: string,
    description: string,
    balance: string,
  ) {
    return send(
      to,
      `Debit alert: ${currency} ${amount}`,
      wrap(
        "Debit transaction",
        `<p>${description}</p><p><b>Amount:</b> ${currency} ${amount}<br><b>Balance:</b> ${currency} ${balance}</p>`,
      ),
    );
  },

  credit(
    to: string,
    amount: string,
    currency: string,
    description: string,
    balance: string,
  ) {
    return send(
      to,
      `Credit alert: ${currency} ${amount}`,
      wrap(
        "Credit transaction",
        `<p>${description}</p><p><b>Amount:</b> ${currency} ${amount}<br><b>Balance:</b> ${currency} ${balance}</p>`,
      ),
    );
  },

  deposit(to: string, amount: string, currency: string, reference: string) {
    return send(
      to,
      "Deposit successful",
      wrap(
        "Your wallet has been funded",
        `<p><b>Amount:</b> ${currency} ${amount}<br><b>Reference:</b> ${reference}</p>`,
      ),
    );
  },

  otp(to: string, code: string, purpose: string) {
    return send(
      to,
      `Your ePay verification code: ${code}`,
      wrap(
        purpose,
        `<p>Your code is <b style="font-size:22px">${code}</b>. It expires in 10 minutes.</p>`,
      ),
    );
  },

  passwordReset(to: string, token: string) {
    const url = `${process.env.APP_URL ?? ""}/reset-password?token=${token}`;
    return send(
      to,
      "Reset your ePay password",
      wrap(
        "Password reset",
        `<p>Click below to reset your password. The link expires in 30 minutes.</p><p><a href="${url}">Reset password</a></p>`,
      ),
    );
  },

  walletPin(to: string, action: string) {
    return send(
      to,
      `Transaction PIN ${action}`,
      wrap(
        `PIN ${action}`,
        `<p>Your transaction PIN was ${action} on your ePay wallet.</p>`,
      ),
    );
  },

  maintenanceDebt(to: string, amount: string, currency: string) {
    return send(
      to,
      "Maintenance fee due",
      wrap(
        "Maintenance fee",
        `<p>A maintenance fee of ${currency} ${amount} is due on your wallet. It will be recovered from your next funding.</p>`,
      ),
    );
  },

  statement(to: string, html: string) {
    return send(to, "Your ePay account statement", html);
  },
};

// ── Twilio port (TwilioConfig / TwilioProperties) ─────────────────
// SMS / WhatsApp via the Twilio REST API — no SDK, serverless-safe.

import axios from "axios";

function twilioConfigured(): boolean {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_PHONE_NUMBER,
  );
}

async function twilioSend(
  to: string,
  body: string,
  whatsapp = false,
): Promise<boolean> {
  const sid = process.env.TWILIO_ACCOUNT_SID!;
  const token = process.env.TWILIO_AUTH_TOKEN!;
  const from = whatsapp
    ? `whatsapp:${process.env.TWILIO_WHATSAPP_NUMBER ?? process.env.TWILIO_PHONE_NUMBER}`
    : process.env.TWILIO_PHONE_NUMBER!;
  const dest = whatsapp ? `whatsapp:${to}` : to;

  if (!twilioConfigured()) {
    console.log(
      `[twilio:disabled] would send ${whatsapp ? "WhatsApp" : "SMS"} to ${to}`,
    );
    return false;
  }
  try {
    const params = new URLSearchParams({ To: dest, From: from, Body: body });
    await axios.post(
      `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
      params,
      {
        auth: { username: sid, password: token },
        timeout: 10000,
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      },
    );
    return true;
  } catch (e) {
    console.error("[twilio]", (e as Error).message);
    return false;
  }
}

export const sms = {
  send(to: string, message: string) {
    return twilioSend(to, message, false);
  },
  sendWhatsApp(to: string, message: string) {
    return twilioSend(to, message, true);
  },
  /** OTP helper: tries WhatsApp first when a number is WhatsApp-capable flag is set, else SMS. */
  async sendOtp(to: string, code: string, channel: "sms" | "whatsapp" = "sms") {
    const message = `Your ePay verification code is ${code}. It expires in 10 minutes. Do not share this code.`;
    if (channel === "whatsapp") {
      const ok = await twilioSend(to, message, true);
      if (ok) return true;
    }
    return twilioSend(to, message, false);
  },
};
