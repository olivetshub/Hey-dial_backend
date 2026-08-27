import { Router } from "express";
import { forecastCost, ELEVENLABS_PLANS } from "../services/costing.js";
import { requireAuth } from "../middleware/auth.js";

export const costingRouter = Router();
costingRouter.use(requireAuth);

// Live budget forecaster — mirrors the Gapifi-style calculator: every
// parameter change re-runs this and the UI updates instantly.
costingRouter.post("/forecast", (req, res) => {
  const { planTier = "creator", avgCallMinutes = 3, callsPerMonth = 100, concurrentOverage = 0, conversionRate = null } = req.body;

  if (!ELEVENLABS_PLANS[planTier]) {
    return res.status(400).json({ error: `Unknown plan tier: ${planTier}`, valid_tiers: Object.keys(ELEVENLABS_PLANS) });
  }

  try {
    const forecast = forecastCost({ planTier, avgCallMinutes, callsPerMonth, concurrentOverage, conversionRate });
    res.json(forecast);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});