import { Router } from "express";
import { v4 as uuid } from "uuid";
import { db } from "../db.js";
import { requireAuth } from "../middleware/auth.js";
import { deleteAgent as deleteElevenLabsAgent } from "../services/elevenlabs.js";

export const businessRouter = Router();
businessRouter.use(requireAuth);

businessRouter.get("/", (req, res) => {
  const rows = db.prepare("SELECT * FROM businesses WHERE user_id = ? ORDER BY created_at DESC").all(req.userId);
  res.json(rows);
});

businessRouter.post("/", (req, res) => {
  const { name, display_name, company_type, description, product_or_service, brand_voice, custom_instructions } = req.body;
  if (!name) return res.status(400).json({ error: "name is required" });
  if (display_name && display_name.length > 15) {
    return res.status(400).json({ error: "display_name must be 15 characters or fewer" });
  }

  const id = uuid();
  db.prepare(
    `INSERT INTO businesses (id, user_id, name, display_name, company_type, description, product_or_service, brand_voice, custom_instructions)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, req.userId, name, display_name || null, company_type || null, description || null, product_or_service || null, brand_voice || null, custom_instructions || null);

  const business = db.prepare("SELECT * FROM businesses WHERE id = ?").get(id);
  res.status(201).json(business);
});

// Change which ElevenLabs plan tier a business is billed under — used by
// the Billing page's "Upgrade" buttons.
businessRouter.patch("/:id/plan", (req, res) => {
  const business = db.prepare("SELECT * FROM businesses WHERE id = ? AND user_id = ?").get(req.params.id, req.userId);
  if (!business) return res.status(404).json({ error: "Not found" });

  const { plan_tier } = req.body;
  const validTiers = ["free", "starter", "creator", "pro", "scale", "business"];
  if (!validTiers.includes(plan_tier)) {
    return res.status(400).json({ error: `plan_tier must be one of: ${validTiers.join(", ")}` });
  }

  db.prepare("UPDATE businesses SET plan_tier = ? WHERE id = ?").run(plan_tier, business.id);
  res.json(db.prepare("SELECT * FROM businesses WHERE id = ?").get(business.id));
});

// Permanently delete a business and everything under it: every agent it has
// (deleted from ElevenLabs too, if live), each agent's knowledge base docs,
// crawl jobs, and usage events, then the business row itself. Irreversible.
businessRouter.delete("/:id", async (req, res) => {
  const business = db.prepare("SELECT * FROM businesses WHERE id = ? AND user_id = ?").get(req.params.id, req.userId);
  if (!business) return res.status(404).json({ error: "Not found" });

  const agentsUnderBusiness = db.prepare("SELECT * FROM agents WHERE business_id = ?").all(business.id);

  for (const agent of agentsUnderBusiness) {
    if (agent.elevenlabs_agent_id) {
      try {
        await deleteElevenLabsAgent(agent.elevenlabs_agent_id);
      } catch (err) {
        // Same as the standalone agent-delete route: don't block deleting our
        // own records if ElevenLabs already doesn't have it.
        console.error(`Failed to delete ElevenLabs agent ${agent.elevenlabs_agent_id}:`, err.message);
      }
    }
  }

  try {
    const deleteTx = db.transaction(() => {
      for (const agent of agentsUnderBusiness) {
        db.prepare("DELETE FROM knowledge_base_documents WHERE agent_id = ?").run(agent.id);
        db.prepare("DELETE FROM crawl_jobs WHERE agent_id = ?").run(agent.id);
        db.prepare("DELETE FROM usage_events WHERE agent_id = ?").run(agent.id);
      }
      db.prepare("DELETE FROM agents WHERE business_id = ?").run(business.id);
      db.prepare("DELETE FROM businesses WHERE id = ?").run(business.id);
    });
    deleteTx();
  } catch (err) {
    console.error(`Failed to delete business ${business.id}:`, err.message);
    return res.status(500).json({ error: `Failed to delete business: ${err.message}` });
  }

  res.status(204).end();
});

businessRouter.get("/:id", (req, res) => {
  const business = db
    .prepare("SELECT * FROM businesses WHERE id = ? AND user_id = ?")
    .get(req.params.id, req.userId);
  if (!business) return res.status(404).json({ error: "Not found" });
  res.json(business);
});

// Edit the business details that get assembled into the agent's system prompt.
businessRouter.patch("/:id", (req, res) => {
  const business = db.prepare("SELECT * FROM businesses WHERE id = ? AND user_id = ?").get(req.params.id, req.userId);
  if (!business) return res.status(404).json({ error: "Not found" });

  const { name, display_name, company_type, description, product_or_service, brand_voice, custom_instructions } = req.body;
  if (name !== undefined && !name) return res.status(400).json({ error: "name cannot be empty" });
  if (display_name && display_name.length > 15) {
    return res.status(400).json({ error: "display_name must be 15 characters or fewer" });
  }

  db.prepare(
    `UPDATE businesses SET
       name = ?,
       display_name = ?,
       company_type = ?,
       description = ?,
       product_or_service = ?,
       brand_voice = ?,
       custom_instructions = ?
     WHERE id = ?`
  ).run(
    name !== undefined ? name : business.name,
    display_name !== undefined ? display_name : business.display_name,
    company_type !== undefined ? company_type : business.company_type,
    description !== undefined ? description : business.description,
    product_or_service !== undefined ? product_or_service : business.product_or_service,
    brand_voice !== undefined ? brand_voice : business.brand_voice,
    custom_instructions !== undefined ? custom_instructions : business.custom_instructions,
    business.id
  );

  res.json(db.prepare("SELECT * FROM businesses WHERE id = ?").get(business.id));
});