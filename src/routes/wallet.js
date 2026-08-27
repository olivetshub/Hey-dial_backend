import { Router } from "express";
import { v4 as uuid } from "uuid";
import { db } from "../db.js";
import { requireAuth, requireVerifiedEmail } from "../middleware/auth.js";
import { buildJazzCashCheckout, verifyJazzCashCallback } from "../services/jazzcash.js";
import { initPayPakSession, verifyPayPakCallback } from "../services/paypak.js";
import { initEasyPaisaSession, verifyEasyPaisaCallback } from "../services/easypaisa.js";

export const walletRouter = Router();

walletRouter.get("/", requireAuth, (req, res) => {
  const wallet = db.prepare("SELECT * FROM wallets WHERE user_id = ?").get(req.userId);
  const transactions = db
    .prepare("SELECT * FROM wallet_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 50")
    .all(req.userId);
  res.json({ wallet, transactions });
});

// --- JazzCash ---

walletRouter.post("/jazzcash/topup", requireAuth, requireVerifiedEmail, (req, res) => {
  const { amountCents, method = "wallet" } = req.body; // method: 'wallet' | 'card'
  if (!amountCents || amountCents <= 0) return res.status(400).json({ error: "amountCents must be positive" });

  const txnId = uuid();
  db.prepare(
    "INSERT INTO wallet_transactions (id, user_id, type, amount_cents, provider, status) VALUES (?, ?, 'topup', ?, ?, 'pending')"
  ).run(txnId, req.userId, amountCents, method === "card" ? "jazzcash_card" : "jazzcash");

  try {
    const checkout = buildJazzCashCheckout(amountCents, txnId, method === "card" ? "MIGS" : "MWALLET");
    // Frontend auto-submits this as a POST form redirect to JazzCash's hosted page.
    res.json(checkout);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// JazzCash posts the result back here (form POST, not JSON)
walletRouter.post("/jazzcash/callback", (req, res) => {
  const fields = req.body;
  const txn = db.prepare("SELECT * FROM wallet_transactions WHERE id = ?").get(fields.pp_TxnRefNo);
  if (!txn) return res.status(404).send("Unknown transaction");

  const ok = verifyJazzCashCallback(fields);
  if (ok) {
    db.prepare("UPDATE wallet_transactions SET status = 'completed', provider_ref = ? WHERE id = ?").run(
      fields.pp_RetreivalReferenceNo || null,
      txn.id
    );
    db.prepare("UPDATE wallets SET balance_cents = balance_cents + ? WHERE user_id = ?").run(txn.amount_cents, txn.user_id);
  } else {
    db.prepare("UPDATE wallet_transactions SET status = 'failed' WHERE id = ?").run(txn.id);
  }
  res.redirect(`${process.env.FRONTEND_URL}/wallet?status=${ok ? "success" : "failed"}`);
});

// --- PayPak ---

walletRouter.post("/paypak/topup", requireAuth, requireVerifiedEmail, async (req, res) => {
  const { amountCents } = req.body;
  if (!amountCents || amountCents <= 0) return res.status(400).json({ error: "amountCents must be positive" });

  const txnId = uuid();
  db.prepare(
    "INSERT INTO wallet_transactions (id, user_id, type, amount_cents, provider, status) VALUES (?, ?, 'topup', ?, 'paypak', 'pending')"
  ).run(txnId, req.userId, amountCents);

  try {
    const session = await initPayPakSession(amountCents, txnId);
    res.json(session); // { redirect_url, session_id }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

walletRouter.post("/paypak/callback", (req, res) => {
  const fields = req.body;
  const txn = db.prepare("SELECT * FROM wallet_transactions WHERE id = ?").get(fields.order_id);
  if (!txn) return res.status(404).send("Unknown transaction");

  const ok = verifyPayPakCallback(fields);
  if (ok) {
    db.prepare("UPDATE wallet_transactions SET status = 'completed', provider_ref = ? WHERE id = ?").run(
      fields.session_id || null,
      txn.id
    );
    db.prepare("UPDATE wallets SET balance_cents = balance_cents + ? WHERE user_id = ?").run(txn.amount_cents, txn.user_id);
  } else {
    db.prepare("UPDATE wallet_transactions SET status = 'failed' WHERE id = ?").run(txn.id);
  }
  res.redirect(`${process.env.FRONTEND_URL}/wallet?status=${ok ? "success" : "failed"}`);
});

// --- EasyPaisa ---

walletRouter.post("/easypaisa/topup", requireAuth, requireVerifiedEmail, async (req, res) => {
  const { amountCents } = req.body;
  if (!amountCents || amountCents <= 0) return res.status(400).json({ error: "amountCents must be positive" });

  const txnId = uuid();
  db.prepare(
    "INSERT INTO wallet_transactions (id, user_id, type, amount_cents, provider, status) VALUES (?, ?, 'topup', ?, 'easypaisa', 'pending')"
  ).run(txnId, req.userId, amountCents);

  try {
    const session = await initEasyPaisaSession(amountCents, txnId);
    res.json(session); // { redirect_url, session_id }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

walletRouter.post("/easypaisa/callback", (req, res) => {
  const fields = req.body;
  const txn = db.prepare("SELECT * FROM wallet_transactions WHERE id = ?").get(fields.orderId);
  if (!txn) return res.status(404).send("Unknown transaction");

  const ok = verifyEasyPaisaCallback(fields);
  if (ok) {
    db.prepare("UPDATE wallet_transactions SET status = 'completed', provider_ref = ? WHERE id = ?").run(
      fields.session_id || null,
      txn.id
    );
    db.prepare("UPDATE wallets SET balance_cents = balance_cents + ? WHERE user_id = ?").run(txn.amount_cents, txn.user_id);
  } else {
    db.prepare("UPDATE wallet_transactions SET status = 'failed' WHERE id = ?").run(txn.id);
  }
  res.redirect(`${process.env.FRONTEND_URL}/wallet?status=${ok ? "success" : "failed"}`);
});