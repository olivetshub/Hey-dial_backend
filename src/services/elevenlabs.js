import fetch from "node-fetch";

const BASE_URL = "https://api.elevenlabs.io/v1/convai";

// Languages voiceable by ElevenLabs' real-time-agent-capable TTS models.
// There are two tiers, because they map to two different models:
//
// FAST -- Flash v2.5 / Turbo v2.5. Ultra-low latency (~75ms). 32 languages.
export const FAST_TIER_LANGUAGES = new Set([
  "en", "zh", "es", "hi", "pt", "fr", "de", "ja", "ar", "ko", "id", "it", "nl",
  "tr", "pl", "ru", "sv", "tl", "ms", "ro", "uk", "el", "cs", "da", "fi", "bg",
  "hr", "sk", "ta", "vi", "no", "hu", "pt-br", "fil",
]);

// EXPRESSIVE -- Eleven v3 Conversational. Higher latency than Flash, but
// covers 70+ languages, including several -- Urdu among them -- that Flash/
// Turbo don't support at all. This model used to be unusable for live calls
// (ElevenLabs' docs described plain Eleven v3 as "not made for real-time
// applications like Conversational AI"), which is why Urdu used to be
// hard-blocked here. ElevenLabs has since shipped a real-time-optimized
// variant of v3 specifically for ElevenAgents, so that restriction no longer
// applies. Only listing languages we've actually validated on this platform
// so far -- extend as needed.
export const EXPRESSIVE_TIER_LANGUAGES = new Set(["ur"]);

export const ELEVENLABS_SUPPORTED_LANGUAGES = new Set([
  ...FAST_TIER_LANGUAGES,
  ...EXPRESSIVE_TIER_LANGUAGES,
]);

function headers() {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) throw new Error("ELEVENLABS_API_KEY is not set — add it to backend/.env");
  return { "xi-api-key": key, "Content-Type": "application/json" };
}

function fileHeaders() {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) throw new Error("ELEVENLABS_API_KEY is not set — add it to backend/.env");
  // No Content-Type here — fetch sets the multipart boundary automatically
  // when the body is a FormData instance.
  return { "xi-api-key": key };
}

function buildConversationConfig(business, agent, knowledgeBaseDocs = []) {
  const systemPrompt = buildSystemPrompt(business, agent);
  const defaultLanguage = agent.default_language || "en";
  const additionalLanguages = agent.additional_languages || [];

  // Both the default language and any additional/preset languages are limited
  // to what ElevenLabs' real-time-agent TTS models can actually voice — this
  // is the same set for both, it's just that additional languages hit this
  // limit via a different validation error than the default language does.
  const unsupported = [defaultLanguage, ...additionalLanguages].filter(
    (lang) => !ELEVENLABS_SUPPORTED_LANGUAGES.has(lang)
  );
  if (unsupported.length > 0) {
    throw new Error(
      `Language(s) not voiceable by ElevenLabs' real-time agent models: ${unsupported.join(", ")}. ` +
        `(These may still appear as "Default language" options in the ElevenLabs dashboard, but that field ` +
        `accepts a broader list than what the underlying voice model can actually speak in a live call.) ` +
        `Supported languages: ${[...ELEVENLABS_SUPPORTED_LANGUAGES].join(", ")}`
    );
  }

  const promptConfig = { prompt: systemPrompt };
  if (knowledgeBaseDocs.length > 0) {
    promptConfig.knowledge_base = knowledgeBaseDocs.map((doc) => ({
      type: "file",
      id: doc.elevenlabs_document_id,
      name: doc.name,
    }));
  }

  const conversationConfig = {
    agent: {
      prompt: promptConfig,
      first_message: `Hi, thanks for calling ${business.name}. How can I help you today?`,
      language: defaultLanguage,
    },
  };

  // ElevenLabs agents default to eleven_flash_v2, which is English-only.
  // Pick the right multilingual model based on what's actually selected:
  // - If any selected language needs the expressive tier (e.g. Urdu), use
  //   eleven_v3 for the whole agent — v3 covers the fast-tier languages too,
  //   so this is safe even when Urdu is mixed with e.g. English.
  // - Otherwise, Flash v2.5 covers the fast-tier set at real-time latency,
  //   so it's the right default for everything else.
  const allSelectedLanguages = [defaultLanguage, ...additionalLanguages];
  const needsExpressiveTier = allSelectedLanguages.some((lang) => EXPRESSIVE_TIER_LANGUAGES.has(lang));

  if (needsExpressiveTier) {
    conversationConfig.tts = { model_id: "eleven_v3" };
  } else if (defaultLanguage !== "en" || additionalLanguages.length > 0) {
    conversationConfig.tts = { model_id: "eleven_flash_v2_5" };
  }

  // Multi-language support: each additional language is registered as a
  // preset. Leaving overrides empty just makes that language selectable —
  // add first_message/prompt overrides per language here if you want the
  // agent to sound different per language rather than just responding in it.
  if (additionalLanguages.length > 0) {
    conversationConfig.language_presets = Object.fromEntries(
      additionalLanguages.map((lang) => [lang, { overrides: {} }])
    );
  }

  return conversationConfig;
}

/**
 * Creates a Conversational AI agent from the business's onboarding form,
 * with the default/additional languages and any attached knowledge base
 * documents wired in.
 * Docs: https://elevenlabs.io/docs/agents-platform/api-reference/agents/create
 *
 * @param {object} business
 * @param {object} agent - includes custom_prompt, default_language, additional_languages (array)
 * @param {Array<{elevenlabs_document_id: string, name: string}>} knowledgeBaseDocs
 */
export async function createAgent(business, agent = {}, knowledgeBaseDocs = []) {
  const conversationConfig = buildConversationConfig(business, agent, knowledgeBaseDocs);

  const res = await fetch(`${BASE_URL}/agents/create`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      name: business.name,
      conversation_config: conversationConfig,
      platform_settings: {
        widget: { variant: "compact" },
      },
    }),
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`ElevenLabs createAgent failed (${res.status}): ${detail}`);
  }
  return res.json(); // { agent_id, ... }
}

/**
 * Pushes edited business/agent details (name, prompt fields, languages) to an
 * already-live ElevenLabs agent, so editing on our side doesn't require
 * deleting and recreating the agent.
 * Docs: https://elevenlabs.io/docs/agents-platform/api-reference/agents/update
 */
export async function updateAgent(elevenlabsAgentId, business, agent = {}, knowledgeBaseDocs = []) {
  const conversationConfig = buildConversationConfig(business, agent, knowledgeBaseDocs);

  const res = await fetch(`${BASE_URL}/agents/${elevenlabsAgentId}`, {
    method: "PATCH",
    headers: headers(),
    body: JSON.stringify({
      name: business.name,
      conversation_config: conversationConfig,
    }),
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`ElevenLabs updateAgent failed (${res.status}): ${detail}`);
  }
  return res.json();
}

export async function getAgent(agentId) {
  const res = await fetch(`${BASE_URL}/agents/${agentId}`, { headers: headers() });
  if (!res.ok) throw new Error(`ElevenLabs getAgent failed (${res.status})`);
  return res.json();
}

export async function deleteAgent(agentId) {
  const res = await fetch(`${BASE_URL}/agents/${agentId}`, { method: "DELETE", headers: headers() });
  if (!res.ok) throw new Error(`ElevenLabs deleteAgent failed (${res.status})`);
  return true;
}

/**
 * Uploads a PDF (or other supported file) as a standalone knowledge base
 * document. Done as a standalone document (no agent_id) because the agent
 * doesn't exist in ElevenLabs yet at draft stage — the returned document id
 * is attached to the agent's prompt.knowledge_base array when the agent is
 * actually created via createAgent() above.
 * Docs: https://elevenlabs.io/docs/api-reference/knowledge-base/create-from-file
 */
export async function uploadKnowledgeBaseFile(buffer, filename, displayName, mimetype) {
  const form = new FormData();
  form.append("file", new Blob([buffer], { type: mimetype || "application/octet-stream" }), filename);
  form.append("name", displayName || filename);

  const res = await fetch(`${BASE_URL}/knowledge-base`, {
    method: "POST",
    headers: fileHeaders(),
    body: form,
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`ElevenLabs knowledge base upload failed (${res.status}): ${detail}`);
  }
  return res.json(); // { id, name, ... }
}

/**
 * Uploads a plain-text/Markdown string as a standalone knowledge base
 * document — used for pages pulled in via the website crawler, so crawled
 * Markdown can be fed straight to ElevenLabs without writing a temp file.
 * Docs: https://elevenlabs.io/docs/api-reference/knowledge-base/create-from-text
 */
export async function uploadKnowledgeBaseText(text, displayName) {
  const res = await fetch(`${BASE_URL}/knowledge-base/text`, {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({ text, name: displayName }),
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`ElevenLabs knowledge base text upload failed (${res.status}): ${detail}`);
  }
  return res.json(); // { id, name, ... }
}

/**
 * Turns the business onboarding form into a structured system prompt.
 * Keeping this templated (rather than letting users write raw prompts)
 * keeps output quality consistent across businesses.
 */
export function buildSystemPrompt(business, agent = {}) {
  return [
    `You are a phone agent representing ${business.name}, a ${business.company_type || "business"}.`,
    business.description ? `About the business: ${business.description}` : "",
    business.product_or_service ? `What they offer: ${business.product_or_service}` : "",
    business.brand_voice ? `Tone and voice: ${business.brand_voice}` : "",
    business.custom_instructions ? `Additional instructions: ${business.custom_instructions}` : "",
    agent.custom_prompt ? `Agent-specific instructions: ${agent.custom_prompt}` : "",
    "Always be concise, helpful, and never invent pricing or policies you were not given.",
  ]
    .filter(Boolean)
    .join("\n");
}