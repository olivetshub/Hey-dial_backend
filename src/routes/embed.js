import { Router } from "express";
import { db } from "../db.js";
import { requireAuth } from "../middleware/auth.js";

export const embedRouter = Router();
embedRouter.use(requireAuth);

function agentForUser(agentId, userId) {
  return db
    .prepare(
      `SELECT agents.* FROM agents
       JOIN businesses ON businesses.id = agents.business_id
       WHERE agents.id = ? AND businesses.user_id = ?`
    )
    .get(agentId, userId);
}

// Plain HTML/JS snippet — works on any site, WordPress included.
embedRouter.get("/:agentId/html", (req, res) => {
  const agent = agentForUser(req.params.agentId, req.userId);
  if (!agent) return res.status(404).json({ error: "Agent not found" });
  if (!agent.elevenlabs_agent_id) return res.status(400).json({ error: "Agent is not active yet" });

  const snippet = `<script src="https://unpkg.com/@elevenlabs/convai-widget-embed" async></script>
<elevenlabs-convai agent-id="${agent.elevenlabs_agent_id}"></elevenlabs-convai>`;

  res.json({ snippet });
});

// A minimal WordPress plugin that drops the same widget into wp_footer.
embedRouter.get("/:agentId/wordpress-plugin", (req, res) => {
  const agent = agentForUser(req.params.agentId, req.userId);
  if (!agent) return res.status(404).json({ error: "Agent not found" });
  if (!agent.elevenlabs_agent_id) return res.status(400).json({ error: "Agent is not active yet" });

  const pluginPhp = `<?php
/**
 * Plugin Name: AI Calling Agent Widget
 * Description: Embeds your AI calling agent on every page.
 * Version: 1.0.0
 */

if (!defined('ABSPATH')) { exit; }

function aicap_render_widget() {
    $agent_id = '${agent.elevenlabs_agent_id}';
    echo '<script src="https://unpkg.com/@elevenlabs/convai-widget-embed" async></script>';
    echo '<elevenlabs-convai agent-id="' . esc_attr($agent_id) . '"></elevenlabs-convai>';
}
add_action('wp_footer', 'aicap_render_widget');
`;

  res.setHeader("Content-Type", "application/php");
  res.setHeader("Content-Disposition", "attachment; filename=ai-calling-agent-widget.php");
  res.send(pluginPhp);
});
