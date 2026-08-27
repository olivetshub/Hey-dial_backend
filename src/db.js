import Database from "better-sqlite3";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const db = new Database(path.join(__dirname, "..", "data.sqlite"));

db.pragma("journal_mode = WAL");

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  full_name TEXT,
  phone TEXT,
  company_name TEXT,
  email_verified INTEGER NOT NULL DEFAULT 0,
  verification_token TEXT,
  verification_token_expires_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS wallets (
  user_id TEXT PRIMARY KEY,
  balance_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'PKR',
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,              -- 'topup' | 'debit' | 'refund'
  amount_cents INTEGER NOT NULL,
  provider TEXT,                   -- 'jazzcash' | 'jazzcash_card' | 'paypak' | 'easypaisa' | null for debits
  provider_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'completed' | 'failed'
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS businesses (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  display_name TEXT,
  company_type TEXT,
  description TEXT,
  product_or_service TEXT,
  brand_voice TEXT,
  custom_instructions TEXT,
  plan_tier TEXT NOT NULL DEFAULT 'free',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(user_id) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  elevenlabs_agent_id TEXT,
  status TEXT NOT NULL DEFAULT 'draft', -- 'draft' | 'active' | 'suspended'
  avg_call_minutes REAL NOT NULL DEFAULT 3,
  calls_per_month INTEGER NOT NULL DEFAULT 100,
  custom_prompt TEXT,
  default_language TEXT NOT NULL DEFAULT 'en',
  additional_languages TEXT, -- JSON array of language codes, e.g. ["ur","ar"]
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(business_id) REFERENCES businesses(id)
);

CREATE TABLE IF NOT EXISTS knowledge_base_documents (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  elevenlabs_document_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(agent_id) REFERENCES agents(id)
);

CREATE TABLE IF NOT EXISTS crawl_jobs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  base_url TEXT NOT NULL,
  max_depth INTEGER NOT NULL DEFAULT 2,
  max_pages INTEGER NOT NULL DEFAULT 30,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'crawling' | 'uploading' | 'completed' | 'failed'
  pages_found INTEGER NOT NULL DEFAULT 0,
  pages_uploaded INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(agent_id) REFERENCES agents(id)
);

CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  minutes REAL NOT NULL,
  cost_cents INTEGER NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY(agent_id) REFERENCES agents(id)
);
`);

// --- Migrations for columns added after the initial CREATE TABLE was written ---
// CREATE TABLE IF NOT EXISTS above is a no-op once the table already exists,
// so any new columns need to be added by hand here for existing databases.
const agentColumns = db.prepare("PRAGMA table_info(agents)").all().map((c) => c.name);
if (!agentColumns.includes("default_language")) {
  db.exec("ALTER TABLE agents ADD COLUMN default_language TEXT NOT NULL DEFAULT 'en'");
}
if (!agentColumns.includes("additional_languages")) {
  db.exec("ALTER TABLE agents ADD COLUMN additional_languages TEXT");
}

const userColumns = db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
if (!userColumns.includes("email_verified")) {
  db.exec("ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0");
}
if (!userColumns.includes("verification_token")) {
  db.exec("ALTER TABLE users ADD COLUMN verification_token TEXT");
}
if (!userColumns.includes("verification_token_expires_at")) {
  db.exec("ALTER TABLE users ADD COLUMN verification_token_expires_at TEXT");
}

const businessColumns = db.prepare("PRAGMA table_info(businesses)").all().map((c) => c.name);
if (!businessColumns.includes("display_name")) {
  // The public-facing name shown in lists/UI; `name` remains the actual
  // registered business name shown on the detail/manage page.
  db.exec("ALTER TABLE businesses ADD COLUMN display_name TEXT");
}