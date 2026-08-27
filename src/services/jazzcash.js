import crypto from "crypto";

/**
 * JazzCash Mobile Account / Card (MPHT) hosted checkout.
 * Reference: JazzCash Merchant Integration Guide (HMAC-SHA256 secure hash).
 * Flow: build a signed form, redirect the user's browser to JazzCash's
 * hosted page, JazzCash redirects back to JAZZCASH_RETURN_URL with the result.
 */

function pad2(n) {
  return String(n).padStart(2, "0");
}

function nowStamp() {
  const d = new Date();
  return (
    d.getFullYear().toString() +
    pad2(d.getMonth() + 1) +
    pad2(d.getDate()) +
    pad2(d.getHours()) +
    pad2(d.getMinutes()) +
    pad2(d.getSeconds())
  );
}

function expiryStamp(minutesFromNow = 60) {
  const d = new Date(Date.now() + minutesFromNow * 60000);
  return (
    d.getFullYear().toString() +
    pad2(d.getMonth() + 1) +
    pad2(d.getDate()) +
    pad2(d.getHours()) +
    pad2(d.getMinutes()) +
    pad2(d.getSeconds())
  );
}

/**
 * Builds the signed field set the client posts (via a redirect form)
 * to JazzCash's hosted checkout.
 * @param {number} amountCents - top-up amount in cents (PKR paisa, i.e. amount * 100)
 * @param {string} txnRefId - your internal wallet_transactions.id
 * @param {"MWALLET"|"MIGS"} [txnType] - "MWALLET" for JazzCash mobile account,
 *   "MIGS" to route through JazzCash's card gateway (Visa/Mastercard) instead.
 */
export function buildJazzCashCheckout(amountCents, txnRefId, txnType = "MWALLET") {
  const merchantId = process.env.JAZZCASH_MERCHANT_ID;
  const password = process.env.JAZZCASH_PASSWORD;
  const salt = process.env.JAZZCASH_INTEGRITY_SALT;
  if (!merchantId || !password || !salt) {
    throw new Error("JazzCash credentials are not set — add them to backend/.env");
  }

  const fields = {
    pp_Version: "1.1",
    pp_TxnType: txnType,
    pp_Language: "EN",
    pp_MerchantID: merchantId,
    pp_Password: password,
    pp_TxnRefNo: txnRefId,
    pp_Amount: String(Math.round(amountCents)), // JazzCash expects amount in paisa, no decimal
    pp_TxnCurrency: "PKR",
    pp_TxnDateTime: nowStamp(),
    pp_TxnExpiryDateTime: expiryStamp(60),
    pp_BillReference: "wallet-topup",
    pp_Description: "Wallet top-up — AI calling agent platform",
    pp_ReturnURL: process.env.JAZZCASH_RETURN_URL,
  };

  fields.pp_SecureHash = signFields(fields, salt);

  return {
    action_url: `${process.env.JAZZCASH_BASE_URL}/CustomerPortal/transactionmanagement/merchantform/`,
    fields,
  };
}

// JazzCash's hash recipe: sort pp_ fields alphabetically by key, join values
// with "&", prefix with the integrity salt, then HMAC-SHA256 with the salt.
function signFields(fields, salt) {
  const sortedKeys = Object.keys(fields)
    .filter((k) => k.startsWith("pp_") && fields[k] !== "" && fields[k] != null)
    .sort();
  const joined = sortedKeys.map((k) => fields[k]).join("&");
  const stringToHash = `${salt}&${joined}`;
  return crypto.createHmac("sha256", salt).update(stringToHash).digest("hex");
}

/** Verifies the callback JazzCash posts back to pp_ReturnURL. */
export function verifyJazzCashCallback(fields) {
  const salt = process.env.JAZZCASH_INTEGRITY_SALT;
  const { pp_SecureHash, ...rest } = fields;
  const expected = signFields(rest, salt);
  return expected === pp_SecureHash && fields.pp_ResponseCode === "000";
}