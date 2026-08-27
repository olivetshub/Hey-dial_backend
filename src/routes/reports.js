import { Router } from "express";
import { db } from "../db.js";
import { requireAuth } from "../middleware/auth.js";

export const reportsRouter = Router();
reportsRouter.use(requireAuth);

// Aggregate usage across every agent the user owns — powers the dashboard
// stat cards (Total calls, Total spent) and the Reports page. usage_events
// rows are written whenever a call completes (see services/elevenlabs.js);
// a fresh account simply has none yet, so these come back as zero rather
// than erroring.
reportsRouter.get("/summary", (req, res) => {
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS total_calls, COALESCE(SUM(minutes), 0) AS total_minutes, COALESCE(SUM(cost_cents), 0) AS total_spent_cents
       FROM usage_events
       JOIN agents ON agents.id = usage_events.agent_id
       JOIN businesses ON businesses.id = agents.business_id
       WHERE businesses.user_id = ?`
    )
    .get(req.userId);

  const byBusiness = db
    .prepare(
      `SELECT businesses.id AS business_id, businesses.name AS business_name,
              COUNT(usage_events.id) AS calls, COALESCE(SUM(usage_events.cost_cents), 0) AS spent_cents
       FROM businesses
       LEFT JOIN agents ON agents.business_id = businesses.id
       LEFT JOIN usage_events ON usage_events.agent_id = agents.id
       WHERE businesses.user_id = ?
       GROUP BY businesses.id
       ORDER BY businesses.created_at DESC`
    )
    .all(req.userId);

  res.json({
    total_calls: totals.total_calls,
    total_minutes: Number(totals.total_minutes.toFixed ? totals.total_minutes.toFixed(2) : totals.total_minutes),
    total_spent_cents: totals.total_spent_cents,
    by_business: byBusiness,
  });
});

// Flat, most-recent-first list of individual call/usage events, joined with
// which business + agent they belong to — powers the Call Logs page.
reportsRouter.get("/call-logs", (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const rows = db
    .prepare(
      `SELECT usage_events.id, usage_events.minutes, usage_events.cost_cents, usage_events.created_at,
              agents.id AS agent_id, businesses.name AS business_name
       FROM usage_events
       JOIN agents ON agents.id = usage_events.agent_id
       JOIN businesses ON businesses.id = agents.business_id
       WHERE businesses.user_id = ?
       ORDER BY usage_events.created_at DESC
       LIMIT ?`
    )
    .all(req.userId, limit);
  res.json(rows);
});
