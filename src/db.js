import Database from "better-sqlite3";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { existsSync, readFileSync } from "fs";
import YAML from "yaml";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = join(__dirname, "..");

const DB_PATH = join(ROOT, "gmail-manager.db");
const SCAN_RESULTS_PATH = join(ROOT, "scan_results.json");
const RULES_PATH = join(ROOT, "rules.yaml");

let db = null;

// ─── Init & Schema ──────────────────────────────────────────────────────────

export function initDb() {
  db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS senders (
      address TEXT PRIMARY KEY,
      display_name TEXT,
      domain TEXT,
      prefix TEXT,
      total_emails INTEGER DEFAULT 0,
      first_seen TEXT,
      last_seen TEXT,
      label TEXT,
      confidence REAL DEFAULT 0,
      method TEXT DEFAULT 'unclassified',
      reasoning TEXT,
      tagged INTEGER DEFAULT 0,
      archived INTEGER DEFAULT 0,
      created_at TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_address TEXT REFERENCES senders(address),
      subject TEXT,
      snippet TEXT,
      date TEXT,
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS classification_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_address TEXT REFERENCES senders(address),
      old_label TEXT,
      new_label TEXT,
      confidence REAL,
      method TEXT,
      reason TEXT,
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS domain_patterns (
      domain TEXT PRIMARY KEY,
      label TEXT,
      confidence REAL,
      source TEXT DEFAULT 'manual',
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS scan_metadata (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_senders_label ON senders(label);
    CREATE INDEX IF NOT EXISTS idx_senders_confidence ON senders(confidence);
    CREATE INDEX IF NOT EXISTS idx_senders_method ON senders(method);
    CREATE INDEX IF NOT EXISTS idx_samples_address ON samples(sender_address);
  `);

  return db;
}

export function getDb() {
  if (!db) throw new Error("Database not initialized. Call initDb() first.");
  return db;
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

// ─── Sender CRUD ─────────────────────────────────────────────────────────────

function extractDomainAndPrefix(address) {
  const parts = address.split("@");
  return {
    prefix: parts[0] || "",
    domain: parts[1] || "",
  };
}

// ─── Address Normalization ────────────────────────────────────────────────────
// Canonical prefix variants so we don't create duplicate DB entries for
// noreply vs no-reply vs no_reply, donotreply vs do-not-reply, etc.

const PREFIX_ALIASES = [
  [/^no[-_.]?reply$/i, "noreply"],
  [/^do[-_.]?not[-_.]?reply$/i, "donotreply"],
];

/**
 * Returns the canonical address for deduplication purposes.
 * e.g. "no-reply@youtube.com" → "noreply@youtube.com"
 * Non-matching addresses are returned as-is (lowercased).
 */
export function canonicalAddress(address) {
  const lower = address.toLowerCase();
  const [prefix, domain] = lower.split("@");
  if (!prefix || !domain) return lower;

  for (const [pattern, canonical] of PREFIX_ALIASES) {
    if (pattern.test(prefix)) {
      return `${canonical}@${domain}`;
    }
  }
  return lower;
}

/**
 * Find an existing sender by address, checking alias variants.
 * Returns the existing row if found under any variant.
 */
function findSenderWithAliases(address) {
  const lower = address.toLowerCase();
  const canonical = canonicalAddress(lower);

  // Check exact match first
  const exact = db.prepare("SELECT * FROM senders WHERE address = ?").get(lower);
  if (exact) return exact;

  // Check canonical form
  if (canonical !== lower) {
    const byCanonical = db.prepare("SELECT * FROM senders WHERE address = ?").get(canonical);
    if (byCanonical) return byCanonical;
  }

  // Check if any other variant exists for this domain+canonical prefix
  const [prefix, domain] = lower.split("@");
  if (!prefix || !domain) return null;

  for (const [pattern] of PREFIX_ALIASES) {
    if (pattern.test(prefix)) {
      // Search for any variant of this prefix at this domain
      const variants = db
        .prepare("SELECT * FROM senders WHERE domain = ? AND address != ?")
        .all(domain, lower);
      for (const v of variants) {
        if (canonicalAddress(v.address) === canonical) return v;
      }
    }
  }

  return null;
}

/**
 * Upsert a sender into the DB. Checks alias variants to avoid duplicates.
 *
 * Returns: { updated: boolean, labelChanged: boolean, oldLabel: string|null, resolvedAddress: string }
 * - updated: whether any field was changed
 * - labelChanged: whether the label/confidence/method was updated
 * - oldLabel: the previous label (if labelChanged is true)
 * - resolvedAddress: the address stored in the DB (may differ from input if alias matched)
 */
export function upsertSender({
  address,
  displayName,
  totalEmails,
  firstSeen,
  lastSeen,
  label,
  confidence,
  method,
  reasoning,
}) {
  const now = new Date().toISOString();
  const { prefix, domain } = extractDomainAndPrefix(address);

  // Check for existing record, including alias variants
  const existing = findSenderWithAliases(address);

  if (existing) {
    const updates = {};
    let labelChanged = false;
    const oldLabel = existing.label;

    if (displayName && !existing.display_name)
      updates.display_name = displayName;
    if (totalEmails !== undefined)
      updates.total_emails = Math.max(
        existing.total_emails || 0,
        totalEmails
      );
    if (firstSeen && (!existing.first_seen || firstSeen < existing.first_seen))
      updates.first_seen = firstSeen;
    if (lastSeen && (!existing.last_seen || lastSeen > existing.last_seen))
      updates.last_seen = lastSeen;

    // Only update classification if new confidence is higher OR method is manual
    if (
      label !== undefined &&
      (method === "manual" ||
        (confidence || 0) > (existing.confidence || 0))
    ) {
      updates.label = label;
      updates.confidence = confidence;
      updates.method = method;
      updates.reasoning = reasoning;
      labelChanged = label !== existing.label || confidence !== existing.confidence;
    }

    const setClauses = Object.entries(updates)
      .map(([k]) => `${k} = @${k}`)
      .join(", ");

    if (setClauses) {
      updates.updated_at = now;
      updates.address = existing.address; // Use the stored address, not the alias
      db.prepare(
        `UPDATE senders SET ${setClauses}, updated_at = @updated_at WHERE address = @address`
      ).run(updates);
    }

    return {
      updated: !!setClauses,
      labelChanged,
      oldLabel: labelChanged ? oldLabel : null,
      resolvedAddress: existing.address,
    };
  } else {
    db.prepare(
      `INSERT INTO senders (address, display_name, domain, prefix, total_emails,
        first_seen, last_seen, label, confidence, method, reasoning,
        tagged, archived, created_at, updated_at)
      VALUES (@address, @display_name, @domain, @prefix, @total_emails,
        @first_seen, @last_seen, @label, @confidence, @method, @reasoning,
        0, 0, @created_at, @updated_at)`
    ).run({
      address: address.toLowerCase(),
      display_name: displayName || null,
      domain,
      prefix,
      total_emails: totalEmails || 0,
      first_seen: firstSeen || now,
      last_seen: lastSeen || now,
      label: label || null,
      confidence: confidence || 0,
      method: method || "unclassified",
      reasoning: reasoning || null,
      created_at: now,
      updated_at: now,
    });

    return {
      updated: true,
      labelChanged: !!label,
      oldLabel: null,
      resolvedAddress: address.toLowerCase(),
    };
  }
}

export function getSender(address) {
  return findSenderWithAliases(address);
}

export function getAllSenders() {
  return db.prepare("SELECT * FROM senders ORDER BY total_emails DESC").all();
}

export function getUnclassifiedSenders(threshold = 0.85) {
  return db
    .prepare(
      `SELECT * FROM senders
       WHERE (confidence < ? OR confidence IS NULL)
         AND method != 'manual'
       ORDER BY total_emails DESC`
    )
    .all(threshold);
}

export function getSendersAboveConfidence(threshold) {
  return db
    .prepare(
      `SELECT * FROM senders WHERE confidence >= ? ORDER BY label, total_emails DESC`
    )
    .all(threshold);
}

export function getSendersByLabel(label) {
  return db
    .prepare(
      "SELECT * FROM senders WHERE label = ? ORDER BY total_emails DESC"
    )
    .all(label);
}

export function getSendersInConfidenceRange(low, high) {
  return db
    .prepare(
      `SELECT * FROM senders WHERE confidence >= ? AND confidence < ? ORDER BY total_emails DESC`
    )
    .all(low, high);
}

export function getExistingAddresses() {
  const rows = db.prepare("SELECT address FROM senders").all();
  return new Set(rows.map((r) => r.address));
}

export function markSenderTagged(address) {
  db.prepare(
    "UPDATE senders SET tagged = 1, updated_at = ? WHERE address = ?"
  ).run(new Date().toISOString(), address);
}

export function markSenderArchived(address) {
  db.prepare(
    "UPDATE senders SET archived = 1, updated_at = ? WHERE address = ?"
  ).run(new Date().toISOString(), address);
}

// ─── Samples ─────────────────────────────────────────────────────────────────

export function addSample(address, subject, snippet, date) {
  const now = new Date().toISOString();

  // Check if we already have this exact subject for this sender
  const existing = db
    .prepare(
      "SELECT id FROM samples WHERE sender_address = ? AND subject = ?"
    )
    .get(address, subject);

  if (!existing) {
    db.prepare(
      `INSERT INTO samples (sender_address, subject, snippet, date, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(address, subject, snippet || null, date || null, now);
  }
}

export function getSamplesForSender(address, limit = 5) {
  return db
    .prepare(
      "SELECT * FROM samples WHERE sender_address = ? ORDER BY id DESC LIMIT ?"
    )
    .all(address, limit);
}

export function getSampleCount(address) {
  const row = db
    .prepare("SELECT COUNT(*) as count FROM samples WHERE sender_address = ?")
    .get(address);
  return row.count;
}

// ─── Classification Log ──────────────────────────────────────────────────────

export function logClassification(
  address,
  oldLabel,
  newLabel,
  confidence,
  method,
  reason
) {
  db.prepare(
    `INSERT INTO classification_log
     (sender_address, old_label, new_label, confidence, method, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    address,
    oldLabel,
    newLabel,
    confidence,
    method,
    reason,
    new Date().toISOString()
  );
}

// ─── Domain Patterns ─────────────────────────────────────────────────────────

export function getDomainPattern(domain) {
  return db
    .prepare("SELECT * FROM domain_patterns WHERE domain = ?")
    .get(domain);
}

export function upsertDomainPattern(domain, label, confidence, source) {
  db.prepare(
    `INSERT OR REPLACE INTO domain_patterns (domain, label, confidence, source, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(domain, label, confidence, source, new Date().toISOString());
}

export function inferDomainPatterns(minSenders = 3) {
  // Find domains where 3+ senders have the same label with confidence > 0.80
  const rows = db
    .prepare(
      `SELECT domain, label, COUNT(*) as cnt, AVG(confidence) as avg_conf
       FROM senders
       WHERE label IS NOT NULL AND confidence > 0.80 AND method != 'unclassified'
       GROUP BY domain, label
       HAVING cnt >= ?`
    )
    .all(minSenders);

  let inferred = 0;
  for (const row of rows) {
    const existing = getDomainPattern(row.domain);
    if (!existing || existing.source === "inferred") {
      // Only create/update inferred patterns, don't overwrite manual ones
      upsertDomainPattern(
        row.domain,
        row.label,
        Math.min(row.avg_conf, 0.90),
        "inferred"
      );
      inferred++;
    }
  }

  return inferred;
}

// ─── Migration ───────────────────────────────────────────────────────────────

export function migrateFromScanResults() {
  if (!existsSync(SCAN_RESULTS_PATH)) return 0;

  let data;
  try {
    data = JSON.parse(readFileSync(SCAN_RESULTS_PATH, "utf-8"));
  } catch {
    return 0;
  }

  if (!data.senders || !Array.isArray(data.senders)) return 0;

  let migrated = 0;
  const insertMany = db.transaction((senders) => {
    for (const s of senders) {
      upsertSender({
        address: s.address,
        totalEmails: s.count,
        label: s.label || s.category || null,
        confidence: s.confidence || 0,
        method: s.confidence > 0 ? "gemini" : "unclassified",
        reasoning: s.reasoning || null,
      });

      // Add samples
      if (s.samples) {
        for (const sample of s.samples) {
          addSample(
            s.address,
            sample.subject,
            sample.snippet || null,
            sample.date || null
          );
        }
      }

      migrated++;
    }
  });

  insertMany(data.senders);
  return migrated;
}

export function syncFromRulesYaml() {
  if (!existsSync(RULES_PATH)) return 0;

  let rules;
  try {
    rules = YAML.parse(readFileSync(RULES_PATH, "utf-8"));
  } catch {
    return 0;
  }

  if (!rules.labels) return 0;

  let synced = 0;

  const syncAll = db.transaction(() => {
    for (const [labelName, config] of Object.entries(rules.labels)) {
      if (!config) continue;

      const addresses = config.addresses || [];
      for (const addr of addresses) {
        const existing = getSender(addr);

        if (!existing) {
          // New sender from rules.yaml — user added manually
          upsertSender({
            address: addr,
            label: labelName,
            confidence: 1.0,
            method: "manual",
            reasoning: "Added manually in rules.yaml",
          });
          synced++;
        } else if (existing.label !== labelName && existing.method !== "manual") {
          // User moved this sender to a different label in rules.yaml
          const oldLabel = existing.label;
          upsertSender({
            address: addr,
            label: labelName,
            confidence: 1.0,
            method: "manual",
            reasoning: `Manually moved from ${oldLabel || "unclassified"} to ${labelName}`,
          });
          logClassification(
            addr,
            oldLabel,
            labelName,
            1.0,
            "manual",
            `User moved from ${oldLabel || "unclassified"} to ${labelName}`
          );
          synced++;
        } else if (existing.method !== "manual" && existing.label === labelName) {
          // Sender was auto-classified and user confirmed by leaving it
          // Upgrade to manual confidence
          db.prepare(
            "UPDATE senders SET method = 'manual', confidence = 1.0, updated_at = ? WHERE address = ?"
          ).run(new Date().toISOString(), addr);
          synced++;
        }
      }

      // Handle subject_routes addresses too
      if (config.subject_routes) {
        for (const route of config.subject_routes) {
          if (route.address) {
            const existing = getSender(route.address);
            if (!existing) {
              upsertSender({
                address: route.address,
                label: labelName,
                confidence: 1.0,
                method: "manual",
              });
              synced++;
            }
          }
        }
      }
    }
  });

  syncAll();
  return synced;
}

// ─── Stats ───────────────────────────────────────────────────────────────────

export function getStats() {
  const total = db
    .prepare("SELECT COUNT(*) as c FROM senders")
    .get().c;
  const classified = db
    .prepare(
      "SELECT COUNT(*) as c FROM senders WHERE label IS NOT NULL AND method != 'unclassified'"
    )
    .get().c;
  const unclassified = db
    .prepare(
      "SELECT COUNT(*) as c FROM senders WHERE label IS NULL OR method = 'unclassified'"
    )
    .get().c;
  const manual = db
    .prepare("SELECT COUNT(*) as c FROM senders WHERE method = 'manual'")
    .get().c;
  const patterns = db
    .prepare("SELECT COUNT(*) as c FROM domain_patterns")
    .get().c;

  const byLabel = db
    .prepare(
      `SELECT label, COUNT(*) as count FROM senders
       WHERE label IS NOT NULL GROUP BY label ORDER BY count DESC`
    )
    .all();

  const byConfidence = {
    high: db
      .prepare("SELECT COUNT(*) as c FROM senders WHERE confidence >= 0.85")
      .get().c,
    medium: db
      .prepare(
        "SELECT COUNT(*) as c FROM senders WHERE confidence >= 0.70 AND confidence < 0.85"
      )
      .get().c,
    low: db
      .prepare(
        "SELECT COUNT(*) as c FROM senders WHERE confidence < 0.70 OR confidence IS NULL"
      )
      .get().c,
  };

  const tagged = db
    .prepare("SELECT COUNT(*) as c FROM senders WHERE tagged = 1")
    .get().c;
  const archived = db
    .prepare("SELECT COUNT(*) as c FROM senders WHERE archived = 1")
    .get().c;

  const byMethod = db
    .prepare(
      "SELECT method, COUNT(*) as count FROM senders GROUP BY method ORDER BY count DESC"
    )
    .all();

  return {
    total,
    classified,
    unclassified,
    manual,
    patterns,
    tagged,
    archived,
    byLabel,
    byConfidence,
    byMethod,
  };
}

// ─── Scan Metadata ────────────────────────────────────────────────────────────

export function getScanMeta(key) {
  const row = db
    .prepare("SELECT value FROM scan_metadata WHERE key = ?")
    .get(key);
  return row ? row.value : null;
}

export function setScanMeta(key, value) {
  db.prepare(
    `INSERT OR REPLACE INTO scan_metadata (key, value, updated_at) VALUES (?, ?, ?)`
  ).run(key, value, new Date().toISOString());
}
