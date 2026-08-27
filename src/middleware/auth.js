import jwt from "jsonwebtoken";
import { db } from "../db.js";

export function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Missing auth token" });

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.userId = payload.sub;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

// Use after requireAuth on routes that move money or make real ElevenLabs
// calls (wallet top-ups, agent activation) — signed-up-but-unverified
// accounts can still browse, create draft businesses/agents, etc.
export function requireVerifiedEmail(req, res, next) {
  const user = db.prepare("SELECT email_verified FROM users WHERE id = ?").get(req.userId);
  if (!user) return res.status(404).json({ error: "User not found" });
  if (!user.email_verified) {
    return res.status(403).json({ error: "Please verify your email address before doing this — check your inbox or resend the verification email." });
  }
  next();
}
