import crypto from "crypto";
import fetch from "node-fetch";

/**
 * PayPak (1LINK domestic scheme) merchant checkout.
 * PayPak integrations are issued per-acquirer (your settlement bank), so the
 * exact endpoint path and field names come from your bank's integration
 * pack — this wraps the common shape (merchant id/password + HMAC secret,
 * server-to-server session init then redirect) so you only need to swap in
 * the values your acquirer gives you.
 */

export async function initPayPakSession(amountCents, txnRefId) {
  const merchantId = process.env.PAYPAK_MERCHANT_ID;
  const merchantPassword = process.env.PAYPAK_MERCHANT_PASSWORD;
  const secretKey = process.env.PAYPAK_SECRET_KEY;
  if (!merchantId || !merchantPassword || !secretKey) {
    throw new Error("PayPak credentials are not set — add them to backend/.env");
  }

  const payload = {
    merchant_id: merchantId,
    merchant_password: merchantPassword,
    order_id: txnRefId,
    amount: (amountCents / 100).toFixed(2), // PayPak expects a decimal amount, unlike JazzCash's paisa integer
    currency: "PKR",
    return_url: process.env.PAYPAK_RETURN_URL,
  };
  payload.signature = signPayload(payload, secretKey);

  const res = await fetch(`${process.env.PAYPAK_BASE_URL}/api/v1/session/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`PayPak session init failed (${res.status}): ${detail}`);
  }

  const data = await res.json(); // expected: { redirect_url, session_id }
  return data;
}

function signPayload(payload, secretKey) {
  const ordered = Object.keys(payload)
    .sort()
    .map((k) => `${k}=${payload[k]}`)
    .join("&");
  return crypto.createHmac("sha256", secretKey).update(ordered).digest("hex");
}

export function verifyPayPakCallback(fields) {
  const secretKey = process.env.PAYPAK_SECRET_KEY;
  const { signature, ...rest } = fields;
  const expected = signPayload(rest, secretKey);
  return expected === signature && fields.status === "success";
}
