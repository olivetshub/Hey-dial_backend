import { Router } from "express";
import multer from "multer";
import { v4 as uuid } from "uuid";
import { db } from "../db.js";
import { requireAuth, requireVerifiedEmail } from "../middleware/auth.js";
import {
  createAgent as createElevenLabsAgent,
  updateAgent as updateElevenLabsAgent,
  deleteAgent as deleteElevenLabsAgent,
  uploadKnowledgeBaseFile,
  uploadKnowledgeBaseText,
} from "../services/elevenlabs.js";
import { crawlWebsite } from "../services/crawler.js";
import { forecastCost, ELEVENLABS_PLANS } from "../services/costing.js";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }); // 20MB, matches ElevenLabs' non-enterprise limit

export const agentsRouter = Router();
agentsRouter.use(requireAuth);

function ownedBusiness(businessId, userId) {
  return db.prepare("SELECT * FROM businesses WHERE id = ? AND user_id = ?").get(businessId, userId);
}

function ownedAgent(agentId, userId) {
  const agent = db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId);
  if (!agent) return null;
  const business = ownedBusiness(agent.business_id, userId);
  if (!business) return null;
  return { agent, business };
}

function serializeAgent(row) {
  return {
    ...row,
    additional_languages: row.additional_languages ? JSON.parse(row.additional_languages) : [],
  };
}

// List every agent belonging to the logged-in user, across all their businesses — used by the dashboard
agentsRouter.get("/mine", (req, res) => {
  const rows = db
    .prepare(
      `SELECT agents.*, businesses.name AS business_name
       FROM agents
       JOIN businesses ON businesses.id = agents.business_id
       WHERE businesses.user_id = ?
       ORDER BY agents.created_at DESC`
    )
    .all(req.userId);
  res.json(rows.map(serializeAgent));
});

// List agents for a business
agentsRouter.get("/business/:businessId", (req, res) => {
  const business = ownedBusiness(req.params.businessId, req.userId);
  if (!business) return res.status(404).json({ error: "Business not found" });
  const rows = db.prepare("SELECT * FROM agents WHERE business_id = ?").all(business.id);
  res.json(rows.map(serializeAgent));
});

// Create an agent in draft state (no ElevenLabs call yet, no cost)
agentsRouter.post("/business/:businessId", (req, res) => {
  const business = ownedBusiness(req.params.businessId, req.userId);
  if (!business) return res.status(404).json({ error: "Business not found" });

  const {
    avg_call_minutes = 3,
    calls_per_month = 100,
    custom_prompt = null,
    default_language = "en",
    additional_languages = [],
  } = req.body;

  const id = uuid();
  db.prepare(
    `INSERT INTO agents (id, business_id, status, avg_call_minutes, calls_per_month, custom_prompt, default_language, additional_languages)
     VALUES (?, ?, 'draft', ?, ?, ?, ?, ?)`
  ).run(id, business.id, avg_call_minutes, calls_per_month, custom_prompt, default_language, JSON.stringify(additional_languages));

  res.status(201).json(serializeAgent(db.prepare("SELECT * FROM agents WHERE id = ?").get(id)));
});

// Edit an agent's prompt-related fields. If the agent is already live on
// ElevenLabs, push the change there too so the edit takes effect immediately
// instead of only applying next time it's (re)activated.
agentsRouter.patch("/:id", async (req, res) => {
  const owned = ownedAgent(req.params.id, req.userId);
  if (!owned) return res.status(404).json({ error: "Agent not found" });
  const { agent, business } = owned;

  const { custom_prompt, default_language, additional_languages } = req.body;

  db.prepare(
    `UPDATE agents SET
       custom_prompt = ?,
       default_language = ?,
       additional_languages = ?
     WHERE id = ?`
  ).run(
    custom_prompt !== undefined ? custom_prompt : agent.custom_prompt,
    default_language !== undefined ? default_language : agent.default_language,
    additional_languages !== undefined ? JSON.stringify(additional_languages) : agent.additional_languages,
    agent.id
  );

  const updatedAgent = db.prepare("SELECT * FROM agents WHERE id = ?").get(agent.id);

  if (updatedAgent.status === "active" && updatedAgent.elevenlabs_agent_id) {
    const knowledgeBaseDocs = db.prepare("SELECT * FROM knowledge_base_documents WHERE agent_id = ?").all(agent.id);
    try {
      await updateElevenLabsAgent(updatedAgent.elevenlabs_agent_id, business, serializeAgent(updatedAgent), knowledgeBaseDocs);
    } catch (err) {
      return res.status(502).json({ error: `Saved locally, but failed to sync to ElevenLabs: ${err.message}` });
    }
  }

  res.json(serializeAgent(updatedAgent));
});

// Upload a knowledge base file (e.g. a menu or FAQ PDF) for an agent, before or after activation
agentsRouter.post("/:id/knowledge-base", upload.single("file"), async (req, res) => {
  const owned = ownedAgent(req.params.id, req.userId);
  if (!owned) return res.status(404).json({ error: "Agent not found" });
  if (!req.file) return res.status(400).json({ error: "No file uploaded — attach it under the 'file' field" });

  try {
    const doc = await uploadKnowledgeBaseFile(req.file.buffer, req.file.originalname, req.body.name, req.file.mimetype);
    const id = uuid();
    db.prepare(
      "INSERT INTO knowledge_base_documents (id, agent_id, elevenlabs_document_id, name) VALUES (?, ?, ?, ?)"
    ).run(id, owned.agent.id, doc.id, doc.name || req.file.originalname);
    res.status(201).json(db.prepare("SELECT * FROM knowledge_base_documents WHERE id = ?").get(id));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

agentsRouter.get("/:id/knowledge-base", (req, res) => {
  const owned = ownedAgent(req.params.id, req.userId);
  if (!owned) return res.status(404).json({ error: "Agent not found" });
  const rows = db.prepare("SELECT * FROM knowledge_base_documents WHERE agent_id = ?").all(owned.agent.id);
  res.json(rows);
});

const MAX_ALLOWED_PAGES = 100; // matches crawler-service's own hard ceiling

function slugifyFilename(name) {
  const slug = String(name || "page")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "page";
}

/**
 * Kick off a whole-site crawl as a knowledge base source. This has to be
 * async: crawling 30+ pages can take minutes, way past what an HTTP request
 * should block on. We create the job row, return its id immediately, and do
 * the actual crawl + upload work in the background — the frontend polls
 * GET /:id/knowledge-base/crawl/:jobId for progress.
 */
agentsRouter.post("/:id/knowledge-base/crawl", async (req, res) => {
  const owned = ownedAgent(req.params.id, req.userId);
  if (!owned) return res.status(404).json({ error: "Agent not found" });

  // Accept either a single `url` or an array `urls` — useful for sites
  // whose homepage can't be crawled (gated behind a location picker, login,
  // etc.) but have known-good inner pages to seed from directly instead.
  const { url, urls, max_depth = 2, max_pages = 30 } = req.body;
  const rawUrls = (Array.isArray(urls) ? urls : url ? [url] : []).filter(Boolean);
  if (rawUrls.length === 0) return res.status(400).json({ error: "url (or urls) is required" });
  if (rawUrls.length > 20) return res.status(400).json({ error: "Provide at most 20 seed URLs" });

  const parsedUrls = [];
  for (const raw of rawUrls) {
    try {
      const parsed = new URL(raw);
      if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("bad protocol");
      parsedUrls.push(parsed.toString());
    } catch {
      return res.status(400).json({ error: `Not a valid http(s) URL: ${raw}` });
    }
  }

  const maxDepth = Math.min(Math.max(Number(max_depth) || 0, 0), 5);
  const maxPages = Math.min(Math.max(Number(max_pages) || 1, 1), MAX_ALLOWED_PAGES);

  const jobId = uuid();
  db.prepare(
    `INSERT INTO crawl_jobs (id, agent_id, base_url, max_depth, max_pages, status)
     VALUES (?, ?, ?, ?, ?, 'pending')`
  ).run(jobId, owned.agent.id, parsedUrls.join(", "), maxDepth, maxPages);

  // Fire and forget — errors are captured into the job row, not thrown here.
  runCrawlJob(jobId, owned.agent.id, parsedUrls, maxDepth, maxPages).catch((err) => {
    db.prepare("UPDATE crawl_jobs SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(
      err.message,
      jobId
    );
  });

  res.status(202).json(db.prepare("SELECT * FROM crawl_jobs WHERE id = ?").get(jobId));
});

// Poll crawl job progress/result
agentsRouter.get("/:id/knowledge-base/crawl/:jobId", (req, res) => {
  const owned = ownedAgent(req.params.id, req.userId);
  if (!owned) return res.status(404).json({ error: "Agent not found" });
  const job = db
    .prepare("SELECT * FROM crawl_jobs WHERE id = ? AND agent_id = ?")
    .get(req.params.jobId, owned.agent.id);
  if (!job) return res.status(404).json({ error: "Crawl job not found" });
  res.json(job);
});

async function runCrawlJob(jobId, agentId, seedUrls, maxDepth, maxPages) {
  const touch = (fields) => {
    const keys = Object.keys(fields);
    const setClause = keys.map((k) => `${k} = ?`).join(", ");
    db.prepare(`UPDATE crawl_jobs SET ${setClause}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(
      ...keys.map((k) => fields[k]),
      jobId
    );
  };

  touch({ status: "crawling" });
  const result = await crawlWebsite(seedUrls, { maxDepth, maxPages });
  touch({ pages_found: result.page_count });

  if (result.page_count === 0) {
    touch({ status: "failed", error: "No pages were successfully crawled from that URL" });
    return;
  }

  touch({ status: "uploading" });
  const hostname = (() => {
    try {
      return new URL(result.base_url).hostname;
    } catch {
      return "website";
    }
  })();
  const displayName = `${hostname} — website content (${result.page_count} pages)`;

  try {
    const doc = result.pdf
      ? await uploadKnowledgeBaseFile(result.pdf, `${slugifyFilename(hostname)}.pdf`, displayName, "application/pdf")
      : await uploadKnowledgeBaseText(
          // Fallback if PDF rendering itself failed — still upload something
          // rather than losing the whole crawl's worth of content.
          result.pages.map((p) => `# ${p.title || p.url}\n${p.url}\n\n${p.markdown}`).join("\n\n---\n\n"),
          displayName
        );
    const id = uuid();
    db.prepare(
      "INSERT INTO knowledge_base_documents (id, agent_id, elevenlabs_document_id, name) VALUES (?, ?, ?, ?)"
    ).run(id, agentId, doc.id, doc.name || displayName);
    touch({ pages_uploaded: result.page_count });
  } catch (err) {
    touch({ status: "failed", error: `Crawled ${result.page_count} page(s) but failed to upload: ${err.message}` });
    return;
  }

  touch({ status: "completed" });
}

/**
 * Activate an agent: check the wallet can cover the forecasted monthly cost,
 * only THEN call ElevenLabs to actually create the live agent — with its
 * languages and any uploaded knowledge base documents attached.
 */
agentsRouter.post("/:id/activate", requireVerifiedEmail, async (req, res) => {
  const owned = ownedAgent(req.params.id, req.userId);
  if (!owned) return res.status(404).json({ error: "Agent not found" });
  const { agent, business } = owned;

  const wallet = db.prepare("SELECT * FROM wallets WHERE user_id = ?").get(req.userId);
  const forecast = forecastCost({
    planTier: business.plan_tier,
    avgCallMinutes: agent.avg_call_minutes,
    callsPerMonth: agent.calls_per_month,
  });

  if (wallet.balance_cents < forecast.total_cost_cents) {
    return res.status(402).json({
      error: "Wallet balance is below this month's forecasted cost — top up before activating",
      forecast,
      wallet_balance_cents: wallet.balance_cents,
      shortfall_cents: forecast.total_cost_cents - wallet.balance_cents,
    });
  }

  const knowledgeBaseDocs = db.prepare("SELECT * FROM knowledge_base_documents WHERE agent_id = ?").all(agent.id);

  try {
    const elevenLabsAgent = await createElevenLabsAgent(business, serializeAgent(agent), knowledgeBaseDocs);
    db.prepare("UPDATE agents SET elevenlabs_agent_id = ?, status = 'active' WHERE id = ?").run(
      elevenLabsAgent.agent_id,
      agent.id
    );
    res.json({ ...serializeAgent(db.prepare("SELECT * FROM agents WHERE id = ?").get(agent.id)), forecast });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

agentsRouter.post("/:id/suspend", async (req, res) => {
  const owned = ownedAgent(req.params.id, req.userId);
  if (!owned) return res.status(404).json({ error: "Agent not found" });
  const { agent } = owned;

  if (agent.elevenlabs_agent_id) {
    try {
      await deleteElevenLabsAgent(agent.elevenlabs_agent_id);
    } catch (err) {
      return res.status(502).json({ error: err.message });
    }
  }
  db.prepare("UPDATE agents SET status = 'suspended' WHERE id = ?").run(agent.id);
  res.json(serializeAgent(db.prepare("SELECT * FROM agents WHERE id = ?").get(agent.id)));
});

agentsRouter.get("/plans", (_req, res) => {
  res.json(ELEVENLABS_PLANS);
});

// Permanently remove an agent from the dashboard: deletes it on ElevenLabs
// (if it was ever activated), removes every row across tables that reference
// it, then the agent row itself. Unlike /suspend (which keeps the row, just
// marks it suspended so it can be reactivated), this is irreversible.
agentsRouter.delete("/:id", async (req, res) => {
  const owned = ownedAgent(req.params.id, req.userId);
  if (!owned) return res.status(404).json({ error: "Agent not found" });
  const { agent } = owned;

  if (agent.elevenlabs_agent_id) {
    try {
      await deleteElevenLabsAgent(agent.elevenlabs_agent_id);
    } catch (err) {
      // If ElevenLabs already doesn't have it (e.g. deleted manually on their
      // dashboard), don't block deleting our own record over it.
      console.error(`Failed to delete ElevenLabs agent ${agent.elevenlabs_agent_id}:`, err.message);
    }
  }

  try {
    // Every table with a FOREIGN KEY(agent_id) REFERENCES agents(id) has to
    // be cleared first, or SQLite rejects deleting the agent row itself.
    db.prepare("DELETE FROM knowledge_base_documents WHERE agent_id = ?").run(agent.id);
    db.prepare("DELETE FROM crawl_jobs WHERE agent_id = ?").run(agent.id);
    db.prepare("DELETE FROM usage_events WHERE agent_id = ?").run(agent.id);
    db.prepare("DELETE FROM agents WHERE id = ?").run(agent.id);
  } catch (err) {
    console.error(`Failed to delete agent ${agent.id}:`, err.message);
    return res.status(500).json({ error: `Failed to delete agent: ${err.message}` });
  }

  res.status(204).end();
})