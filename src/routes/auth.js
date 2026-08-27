import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import dns from "dns/promises";
import { v4 as uuid } from "uuid";
import { db } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { sendVerificationEmail } from "../services/email.js";

export const authRouter = Router();

const VERIFICATION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// Deliberately conservative RFC-5322-ish check (not the full spec — that regex
// is famously enormous — but enough to catch "bob@", "not-an-email", trailing
// dots, missing TLD, spaces, etc.)
const EMAIL_FORMAT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * Checks the email is well-formed AND that its domain actually has a mail
 * server configured — catches typos like "gmial.com" or made-up domains that
 * pass a regex but could never receive mail. This runs before we create the
 * account or send anything, so signup fails fast with a clear reason instead
 * of silently bouncing a verification email later.
 */
async function validateEmailIsReal(email) {
  if (!EMAIL_FORMAT_RE.test(email)) {
    return "That doesn't look like a valid email address";
  }

  const domain = email.split("@")[1];
  try {
    const mxRecords = await dns.resolveMx(domain);
    if (!mxRecords || mxRecords.length === 0) throw new Error("no MX records");
  } catch {
    // Some domains accept mail via an A/AAAA record with no MX record at all
    // (rare but valid per RFC 5321 §5.1) — fall back to that before rejecting.
    try {
      await dns.resolve(domain);
    } catch {
      return `We couldn't find a mail server for "${domain}" — check the email address for typos`;
    }
  }
  return null; // valid
}

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    full_name: user.full_name,
    phone: user.phone,
    company_name: user.company_name,
    email_verified: !!user.email_verified,
  };
}

function newVerificationToken() {
  return crypto.randomBytes(32).toString("hex");
}

authRouter.post("/signup", async (req, res) => {
  const { email, password, confirmPassword, full_name, phone, company_name } = req.body;
  if (!email || !password) return res.status(400).json({ error: "email and password are required" });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
  if (confirmPassword !== undefined && confirmPassword !== password) {
    return res.status(400).json({ error: "Passwords do not match" });
  }

  const emailError = await validateEmailIsReal(email);
  if (emailError) return res.status(400).json({ error: emailError });

  const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
  if (existing) return res.status(409).json({ error: "An account with that email already exists" });

  const id = uuid();
  const passwordHash = await bcrypt.hash(password, 10);
  const verificationToken = newVerificationToken();
  const expiresAt = new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS).toISOString();

  db.prepare(
    `INSERT INTO users (id, email, password_hash, full_name, phone, company_name, verification_token, verification_token_expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, email, passwordHash, full_name || null, phone || null, company_name || null, verificationToken, expiresAt);
  db.prepare("INSERT INTO wallets (user_id, balance_cents) VALUES (?, 0)").run(id);

  let emailSendError = null;
  try {
    await sendVerificationEmail(email, verificationToken);
  } catch (err) {
    // Don't fail signup just because email sending isn't configured yet —
    // the account still exists and the user can hit "resend" once SMTP is set up.
    console.error("Failed to send verification email:", err.message);
    emailSendError = err.message;
  }

  const token = jwt.sign({ sub: id }, process.env.JWT_SECRET, { expiresIn: "30d" });
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  res.status(201).json({ token, user: publicUser(user), email_send_error: emailSendError });
});

authRouter.post("/login", async (req, res) => {
  const { email, password } = req.body;
  const user = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!user) return res.status(401).json({ error: "Invalid email or password" });

  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) return res.status(401).json({ error: "Invalid email or password" });

  const token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, { expiresIn: "30d" });
  res.json({ token, user: publicUser(user) });
});

// Returns the caller's fresh user record — used by the frontend to pick up
// email_verified flipping to true after they click the verification link,
// without having to log out and back in.
authRouter.get("/me", requireAuth, (req, res) => {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.userId);
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json(publicUser(user));
});

// Update the caller's own profile fields — used by the Settings page.
// Deliberately doesn't allow email/password changes here to keep this
// endpoint simple; those would need re-verification / re-auth flows.
authRouter.patch("/me", requireAuth, (req, res) => {
  const { full_name, phone, company_name } = req.body;
  db.prepare("UPDATE users SET full_name = ?, phone = ?, company_name = ? WHERE id = ?").run(
    full_name ?? null,
    phone ?? null,
    company_name ?? null,
    req.userId
  );
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.userId);
  res.json(publicUser(user));
});

authRouter.post("/verify-email", (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: "Missing verification token" });

  const user = db.prepare("SELECT * FROM users WHERE verification_token = ?").get(token);
  if (!user) return res.status(400).json({ error: "This verification link is invalid or has already been used" });

  if (user.verification_token_expires_at && new Date(user.verification_token_expires_at) < new Date()) {
    return res.status(400).json({ error: "This verification link has expired — request a new one" });
  }

  db.prepare(
    "UPDATE users SET email_verified = 1, verification_token = NULL, verification_token_expires_at = NULL WHERE id = ?"
  ).run(user.id);

  res.json({ verified: true });
});

authRouter.post("/resend-verification", requireAuth, async (req, res) => {
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(req.userId);
  if (!user) return res.status(404).json({ error: "User not found" });
  if (user.email_verified) return res.json({ already_verified: true });

  const verificationToken = newVerificationToken();
  const expiresAt = new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS).toISOString();
  db.prepare("UPDATE users SET verification_token = ?, verification_token_expires_at = ? WHERE id = ?").run(
    verificationToken,
    expiresAt,
    user.id
  );

  try {
    await sendVerificationEmail(user.email, verificationToken);
    res.json({ sent: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});