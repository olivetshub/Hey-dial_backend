import crypto from "crypto";
import fetch from "node-fetch";

/**
 * EasyPaisa (Telenor Microfinance Bank) hosted checkout — mobile account /
 * wallet payments, the other major Pakistani mobile-money provider alongside
 * JazzCash. Field names/endpoint come from your EasyPaisa merchant
 * onboarding pack; this wraps the common shape (merchant id/store id +
 * HMAC secret, server-to-server session init then redirect) so you only
 * need to swap in the values your onboarding gives you.
 */

export async function initEasyPaisaSession(amountCents, txnRefId) {
  const storeId = process.env.EASYPAISA_STORE_ID;
  const accountNum = process.env.EASYPAISA_ACCOUNT_NUM;
  const secretKey = process.env.EASYPAISA_SECRET_KEY;
  if (!storeId || !accountNum || !secretKey) {
    throw new Error("EasyPaisa credentials are not set — add them to backend/.env");
  }

  const payload = {
    storeId,
    accountNum,
    orderId: txnRefId,
    amount: (amountCents / 100).toFixed(2), // EasyPaisa expects a decimal PKR amount
    postBackURL: process.env.EASYPAISA_RETURN_URL,
  };
  payload.signature = signPayload(payload, secretKey);

  const res = await fetch(`${process.env.EASYPAISA_BASE_URL}/easypay/Index.jsf`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`EasyPaisa session init failed (${res.status}): ${detail}`);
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

export function verifyEasyPaisaCallback(fields) {
  const secretKey = process.env.EASYPAISA_SECRET_KEY;
  const { signature, ...rest } = fields;
  const expected = signPayload(rest, secretKey);
  return expected === signature && fields.status === "success";
}