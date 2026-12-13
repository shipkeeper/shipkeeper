-- Migration 0002 — default LLM preferences
INSERT OR IGNORE INTO preferences (key, value, updated_at) VALUES
  ('llm.platform', 'null', CURRENT_TIMESTAMP),
  ('llm.model',    'null', CURRENT_TIMESTAMP);
