// Single source of truth for ElevenLabs Conversational AI cost math.
// Both the "forecast" endpoint (read-only estimate) and the wallet debit
// logic (real usage) call this same function so the numbers never drift.
//
// Pricing reference (update if ElevenLabs changes plans):
// https://elevenlabs.io/pricing/agents

export const ELEVENLABS_PLANS = {
  free:     { label: "Free (Demo)", price_cents: 0,        included_minutes: 15,    concurrent: 4,  overage_cents_per_min: null },
  starter:  { label: "Lite",        price_cents: 250000,   included_minutes: 75,    concurrent: 6,  overage_cents_per_min: null },
  creator:  { label: "Plus",        price_cents: 611300,   included_minutes: 275,   concurrent: 10, overage_cents_per_min: 8 },
  pro:      { label: "Max",         price_cents: 3334500,  included_minutes: 1238,  concurrent: 20, overage_cents_per_min: 8 },
  scale:    { label: "Scale",       price_cents: 9170000,  included_minutes: 3738,  concurrent: 30, overage_cents_per_min: 8 },
  business: { label: "Business",    price_cents: 28205000, included_minutes: 12375, concurrent: 40, overage_cents_per_min: 8 },
  // Usage-based tier for high-volume customers: no flat monthly fee or
  // included-minutes cap. We pass through our wholesale ElevenLabs cost
  // plus a flat margin, rather than fitting a "plan + overage" shape.
  custom:   { label: "Custom", price_cents: null, included_minutes: 0, concurrent: null, overage_cents_per_min: null, custom: true, margin_percent: 3 },
};

// Assumed wholesale rate ElevenLabs charges us per minute at custom/high-volume
// tiers, before our margin is applied. Update if the real negotiated rate differs.
const CUSTOM_WHOLESALE_CENTS_PER_MIN = 8;

const BURST_MULTIPLIER = 2; // ElevenLabs doubles the per-minute rate past the concurrency cap

/**
 * Forecast monthly ElevenLabs cost for a given usage pattern.
 * @param {object} params
 * @param {string} params.planTier - key of ELEVENLABS_PLANS
 * @param {number} params.avgCallMinutes - average call duration in minutes
 * @param {number} params.callsPerMonth
 * @param {number} [params.concurrentOverage] - number of calls/month expected to hit the burst rate
 * @param {number} [params.conversionRate] - 0-1, fraction of calls that convert to a customer, for CAC
 */
export function forecastCost({ planTier, avgCallMinutes, callsPerMonth, concurrentOverage = 0, conversionRate = null }) {
  const plan = ELEVENLABS_PLANS[planTier];
  if (!plan) throw new Error(`Unknown plan tier: ${planTier}`);

  const totalMinutes = avgCallMinutes * callsPerMonth;

  if (plan.custom) {
    const totalCostCents = Math.round(totalMinutes * CUSTOM_WHOLESALE_CENTS_PER_MIN * (1 + plan.margin_percent / 100));
    const costPerCallCents = callsPerMonth > 0 ? totalCostCents / callsPerMonth : 0;
    const costPerAcquisitionCents =
      conversionRate && conversionRate > 0 ? costPerCallCents / conversionRate : null;

    return {
      plan: plan.label,
      plan_price_cents: 0,
      included_minutes: 0,
      total_minutes: Number(totalMinutes.toFixed(2)),
      overage_minutes: Number(totalMinutes.toFixed(2)),
      overage_cost_cents: totalCostCents,
      total_cost_cents: totalCostCents,
      cost_per_call_cents: Number(costPerCallCents.toFixed(2)),
      cost_per_acquisition_cents: costPerAcquisitionCents != null ? Number(costPerAcquisitionCents.toFixed(2)) : null,
      fits_in_plan: true,
    };
  }

  const overMinutes = Math.max(0, totalMinutes - plan.included_minutes);

  let overageCostCents = 0;
  if (overMinutes > 0 && plan.overage_cents_per_min != null) {
    const burstMinutes = Math.min(overMinutes, concurrentOverage * avgCallMinutes);
    const standardMinutes = overMinutes - burstMinutes;
    overageCostCents =
      standardMinutes * plan.overage_cents_per_min +
      burstMinutes * plan.overage_cents_per_min * BURST_MULTIPLIER;
  }

  const totalCostCents = plan.price_cents + Math.round(overageCostCents);
  const costPerCallCents = callsPerMonth > 0 ? totalCostCents / callsPerMonth : 0;
  const costPerAcquisitionCents =
    conversionRate && conversionRate > 0 ? costPerCallCents / conversionRate : null;

  return {
    plan: plan.label,
    plan_price_cents: plan.price_cents,
    included_minutes: plan.included_minutes,
    total_minutes: Number(totalMinutes.toFixed(2)),
    overage_minutes: Number(overMinutes.toFixed(2)),
    overage_cost_cents: Math.round(overageCostCents),
    total_cost_cents: totalCostCents,
    cost_per_call_cents: Number(costPerCallCents.toFixed(2)),
    cost_per_acquisition_cents: costPerAcquisitionCents != null ? Number(costPerAcquisitionCents.toFixed(2)) : null,
    fits_in_plan: overMinutes === 0,
  };
}

/**
 * Cost of a single real call, used to debit the wallet after a call completes.
 * Deliberately reuses forecastCost with callsPerMonth=1 so the per-call math
 * is identical to what the forecaster showed the user.
 */
export function costOfSingleCall({ planTier, callMinutes, isBurst = false }) {
  const result = forecastCost({
    planTier,
    avgCallMinutes: callMinutes,
    callsPerMonth: 1,
    concurrentOverage: isBurst ? 1 : 0,
  });
  return result.total_cost_cents - ELEVENLABS_PLANS[planTier].price_cents; // usage-only cost, plan fee billed separately
}