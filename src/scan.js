import "dotenv/config";
import { authorize, getGmail } from "./auth.js";
import { initClassifier, classifySendersBatch, sleep } from "./classifier.js";
import { matchPatternsBatch } from "./patterns.js";
import {
  initDb,
  closeDb,
  migrateFromScanResults,
  syncFromRulesYaml,
  upsertSender,
  addSample,
  getSender,
  getUnclassifiedSenders,
  getSamplesForSender,
  getSampleCount,
  getSendersAboveConfidence,
  getSendersInConfidenceRange,
  getExistingAddresses,
  inferDomainPatterns,
  logClassification,
  getStats,
  getScanMeta,
  setScanMeta,
} from "./db.js";
import { writeFile } from "fs/promises";
import { existsSync, readFileSync, realpathSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import YAML from "yaml";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = join(__dirname, "..");

const RULES_PATH = join(ROOT, "rules.yaml");

// ─── Defaults ────────────────────────────────────────────────────────────────

const DEFAULT_SETTINGS = {
  dry_run_preview: 10,
  apply_batch_size: 50,
  scan_limit: 10000,
  scan_sample_rate: 5,
  scan_enabled: true,
  confidence_threshold: 0.85,
  review_threshold: 0.70,
  max_senders_per_batch: 75,
  domain_pattern_min_senders: 3,
};

// ─── Gmail Helpers ───────────────────────────────────────────────────────────

function getHeader(headers, name) {
  const h = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
}

function extractAddress(fromHeader) {
  const match = fromHeader.match(/<([^>]+)>/);
  if (match) return match[1].toLowerCase();
  return fromHeader.toLowerCase().trim();
}

function extractDisplayName(fromHeader) {
  const match = fromHeader.match(/^"?([^"<]+)"?\s*</);
  if (match) return match[1].trim();
  return null;
}

async function fetchMessageIds(gmail, limit, extraQuery = "") {
  const ids = [];
  let pageToken = undefined;
  const query = `-in:sent -in:drafts ${extraQuery}`.trim();

  process.stdout.write(`  Fetching up to ${limit} email IDs...`);

  do {
    const remaining = limit - ids.length;
    const res = await gmail.users.messages.list({
      userId: "me",
      q: query,
      maxResults: Math.min(500, remaining),
      pageToken,
    });

    if (res.data.messages) {
      ids.push(...res.data.messages.map((m) => m.id));
    }
    pageToken = res.data.nextPageToken;

    process.stdout.write(`\r  Fetching email IDs: ${ids.length}/${limit}...`);
  } while (pageToken && ids.length < limit);

  console.log(`\r  Fetched ${ids.length} email IDs.              `);
  return ids.slice(0, limit);
}

async function fetchMetadataConcurrent(gmail, messageIds, concurrency = 50) {
  const results = [];
  let completed = 0;

  // Process in batches of `concurrency`
  for (let i = 0; i < messageIds.length; i += concurrency) {
    const batch = messageIds.slice(i, i + concurrency);
    const messages = await Promise.all(
      batch.map((id) =>
        gmail.users.messages
          .get({
            userId: "me",
            id,
            format: "metadata",
            metadataHeaders: ["From", "Subject", "Date"],
          })
          .catch((err) => {
            // Some messages may have been deleted between listing and fetching
            return null;
          })
      )
    );

    for (const msg of messages) {
      if (!msg) continue;
      const headers = msg.data.payload.headers;
      results.push({
        id: msg.data.id,
        from: getHeader(headers, "From"),
        subject: getHeader(headers, "Subject"),
        date: getHeader(headers, "Date"),
        snippet: msg.data.snippet || "",
        internalDate: parseInt(msg.data.internalDate, 10),
      });
    }

    completed += batch.length;
    process.stdout.write(
      `\r  Fetched metadata: ${completed}/${messageIds.length}`
    );
  }

  console.log("");
  return results;
}

// ─── Aggregation ─────────────────────────────────────────────────────────────

function aggregateSenders(emails) {
  const senders = new Map();

  for (const email of emails) {
    const address = extractAddress(email.from);
    if (!address || !address.includes("@")) continue;

    if (!senders.has(address)) {
      senders.set(address, {
        address,
        displayName: extractDisplayName(email.from),
        count: 0,
        samples: [],
        firstSeen: email.date,
        lastSeen: email.date,
      });
    }

    const sender = senders.get(address);
    sender.count++;

    // Keep up to 5 samples for diversity
    if (sender.samples.length < 5) {
      sender.samples.push({
        subject: email.subject,
        snippet: email.snippet,
        date: email.date,
      });
    }

    // Track date range
    if (email.internalDate) {
      const dateStr = new Date(email.internalDate).toISOString();
      if (!sender.firstSeen || dateStr < sender.firstSeen)
        sender.firstSeen = dateStr;
      if (!sender.lastSeen || dateStr > sender.lastSeen)
        sender.lastSeen = dateStr;
    }
  }

  return [...senders.values()].sort((a, b) => b.count - a.count);
}

// ─── Rules YAML Sync ─────────────────────────────────────────────────────────

function loadExistingRules() {
  if (!existsSync(RULES_PATH)) return null;
  try {
    return YAML.parse(readFileSync(RULES_PATH, "utf-8"));
  } catch {
    return null;
  }
}

export function syncDbToRulesYaml(settings) {
  const existingRules = loadExistingRules();
  const existingLabels = existingRules?.labels || {};

  const confThreshold = settings.confidence_threshold || 0.85;
  const reviewThreshold = settings.review_threshold || 0.70;

  // Get senders at different confidence levels
  const highConfidence = getSendersAboveConfidence(confThreshold);
  const mediumConfidence = getSendersInConfidenceRange(
    reviewThreshold,
    confThreshold
  );

  // Build labels from DB — merge with existing rules
  const labels = {};

  // Start with existing labels structure (preserving match_subject, subject_routes, etc.)
  for (const [name, config] of Object.entries(existingLabels)) {
    labels[name] = JSON.parse(JSON.stringify(config));
  }

  // Add high-confidence senders to their labels
  for (const sender of highConfidence) {
    if (!sender.label) continue;

    const labelName = sender.label;

    if (!labels[labelName]) {
      labels[labelName] = { addresses: [] };
    }
    if (!labels[labelName].addresses) {
      labels[labelName].addresses = [];
    }

    // Don't add if already present (may be in subject_routes or special config)
    const existingAddrs = new Set(
      (labels[labelName].addresses || []).map((a) => a.toLowerCase())
    );

    // Also check subject_routes
    if (labels[labelName].subject_routes) {
      for (const route of labels[labelName].subject_routes) {
        if (route.address) existingAddrs.add(route.address.toLowerCase());
      }
    }

    if (!existingAddrs.has(sender.address.toLowerCase())) {
      labels[labelName].addresses.push(sender.address);
    }
  }

  // Build needs_review list from medium-confidence senders
  const needsReview = [];

  for (const sender of mediumConfidence) {
    needsReview.push({
      address: sender.address,
      suggested_label: sender.label,
      confidence: Math.round(sender.confidence * 100) / 100,
      reasoning: sender.reasoning,
    });
  }

  // Preserve existing needs_review entries that are still valid
  if (existingRules?.needs_review) {
    const newAddresses = new Set(needsReview.map((n) => n.address));
    for (const item of existingRules.needs_review) {
      const addr = typeof item === "string" ? item : item.address;
      if (addr && !newAddresses.has(addr)) {
        // Check if this sender is now classified with high confidence
        const sender = getSender(addr);
        if (!sender || sender.confidence < confThreshold) {
          needsReview.push(typeof item === "string" ? { address: item } : item);
        }
      }
    }
  }

  // Build final document
  const doc = { settings, labels };
  if (needsReview.length > 0) {
    doc.needs_review = needsReview;
  }

  const yamlLines = [
    "# Gmail Safe Cleanup Rules",
    `# Generated: ${new Date().toISOString().slice(0, 10)}`,
    "# Review, then run: npm run tag",
    "",
    YAML.stringify(doc, { lineWidth: 120 }),
  ];

  return yamlLines.join("\n");
}

// ─── Main Pipeline ───────────────────────────────────────────────────────────

async function main() {
  const incrementalMode = process.argv.includes("--incremental");

  console.log("╔═══════════════════════════════════════════╗");
  console.log("║   Gmail Safe Cleanup — Scanner v3          ║");
  console.log(
    incrementalMode
      ? "║   Mode: INCREMENTAL                       ║"
      : "║   SQLite + Pattern Matching + Batch AI     ║"
  );
  console.log("╚═══════════════════════════════════════════╝");

  if (!process.env.GEMINI_API_KEY) {
    console.error("\n  Error: GEMINI_API_KEY not found in .env");
    process.exit(1);
  }

  // ─── Step 1: Init DB, run migrations ─────────────────────────────────────
  console.log("\n[1/10] Initializing database...");
  initDb();

  const migrated = migrateFromScanResults();
  if (migrated > 0) {
    console.log(`  Migrated ${migrated} senders from scan_results.json`);
  }

  const synced = syncFromRulesYaml();
  if (synced > 0) {
    console.log(`  Synced ${synced} senders from rules.yaml (manual edits detected)`);
  }

  const preStats = getStats();
  console.log(
    `  DB: ${preStats.total} senders (${preStats.classified} classified, ${preStats.unclassified} unclassified)`
  );

  // ─── Load settings ──────────────────────────────────────────────────────
  const existingRules = loadExistingRules();
  const settings = { ...DEFAULT_SETTINGS };
  if (existingRules?.settings) {
    for (const [key, val] of Object.entries(existingRules.settings)) {
      settings[key] = val;
    }
  }
  // Ensure new settings exist
  for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
    if (settings[key] === undefined) settings[key] = val;
  }

  if (!settings.scan_enabled) {
    console.log("\n  Scanning is disabled. Set scan_enabled: true in rules.yaml.");
    closeDb();
    return;
  }

  const confThreshold = settings.confidence_threshold;
  const reviewThreshold = settings.review_threshold;
  const maxPerBatch = settings.max_senders_per_batch;
  const domainMinSenders = settings.domain_pattern_min_senders;

  const settingsErrors = [];
  if (confThreshold < 0 || confThreshold > 1) settingsErrors.push(`confidence_threshold must be 0-1, got ${confThreshold}`);
  if (reviewThreshold < 0 || reviewThreshold > 1) settingsErrors.push(`review_threshold must be 0-1, got ${reviewThreshold}`);
  if (reviewThreshold >= confThreshold) settingsErrors.push(`review_threshold (${reviewThreshold}) must be < confidence_threshold (${confThreshold})`);
  if (settings.scan_sample_rate < 1) settingsErrors.push(`scan_sample_rate must be >= 1, got ${settings.scan_sample_rate}`);
  if (maxPerBatch < 1 || maxPerBatch > 100) settingsErrors.push(`max_senders_per_batch must be 1-100, got ${maxPerBatch}`);
  if (settingsErrors.length > 0) {
    console.error("\n  Invalid settings in rules.yaml:");
    for (const e of settingsErrors) console.error(`    - ${e}`);
    closeDb();
    process.exit(1);
  }

  // In incremental mode: smaller scan, fetch only new emails, no sampling
  let scanLimit, sampleRate, extraQuery;

  if (incrementalMode) {
    const lastScanDate = getScanMeta("last_scan_date");
    scanLimit = 2000; // Smaller fetch for incremental
    sampleRate = 1;   // No sampling — fetch metadata for every email
    if (lastScanDate) {
      // Gmail uses YYYY/MM/DD format for after: query
      const afterDate = lastScanDate.replace(/-/g, "/");
      extraQuery = `after:${afterDate}`;
      console.log(`  Incremental: fetching emails after ${lastScanDate}`);
    } else {
      extraQuery = "";
      console.log("  Incremental: no previous scan date found, doing full scan");
      scanLimit = settings.scan_limit;
      sampleRate = settings.scan_sample_rate;
    }
  } else {
    scanLimit = settings.scan_limit;
    sampleRate = settings.scan_sample_rate;
    extraQuery = "";
  }

  // ─── Step 2: Authenticate ───────────────────────────────────────────────
  console.log("\n[2/10] Authenticating...");
  const auth = await authorize();
  const gmail = getGmail(auth);

  const profile = await gmail.users.getProfile({ userId: "me" });
  console.log(`  Authenticated as: ${profile.data.emailAddress}`);

  // ─── Step 3: Fetch message IDs ──────────────────────────────────────────
  console.log(`\n[3/10] Fetching ${scanLimit} email IDs...`);
  const allMessageIds = await fetchMessageIds(gmail, scanLimit, extraQuery);

  if (allMessageIds.length === 0) {
    console.log("  No emails found.");
    closeDb();
    return;
  }

  // ─── Step 4: Sample every Nth message for metadata ──────────────────────
  const sampledIds = [];
  for (let i = 0; i < allMessageIds.length; i += sampleRate) {
    sampledIds.push(allMessageIds[i]);
  }

  console.log(
    `\n[4/10] Sampling ${sampledIds.length} emails (every ${sampleRate}th of ${allMessageIds.length})...`
  );
  console.log(`  Fetching metadata at 50 concurrent requests...`);

  const emails = await fetchMetadataConcurrent(gmail, sampledIds, 50);

  if (emails.length > 0) {
    emails.sort((a, b) => a.internalDate - b.internalDate);
    const oldest = new Date(emails[0].internalDate).toISOString().slice(0, 10);
    const newest = new Date(emails[emails.length - 1].internalDate)
      .toISOString()
      .slice(0, 10);
    console.log(`  Date range: ${oldest} to ${newest}`);
  }

  // ─── Step 5: Aggregate senders, upsert into DB ─────────────────────────
  console.log("\n[5/10] Aggregating senders...");
  const allSenders = aggregateSenders(emails);
  console.log(`  Found ${allSenders.length} unique senders in sample`);

  const knownAddresses = getExistingAddresses();
  let newCount = 0;
  let updatedCount = 0;

  for (const sender of allSenders) {
    const result = upsertSender({
      address: sender.address,
      displayName: sender.displayName,
      totalEmails: sender.count * sampleRate, // Extrapolate from sample
      firstSeen: sender.firstSeen,
      lastSeen: sender.lastSeen,
    });

    // Add samples to DB (use resolved address for alias dedup)
    const sampleAddress = result.resolvedAddress;
    for (const sample of sender.samples) {
      addSample(sampleAddress, sample.subject, sample.snippet, sample.date);
    }

    if (!knownAddresses.has(sender.address) && !knownAddresses.has(result.resolvedAddress)) {
      newCount++;
    } else {
      updatedCount++;
    }
  }

  console.log(`  New senders: ${newCount}, updated: ${updatedCount}`);

  // ─── Step 6: Layer 1 — Pattern matching (zero tokens) ──────────────────
  console.log("\n[6/10] Pattern matching (zero tokens)...");

  const unclassified = getUnclassifiedSenders(confThreshold);
  console.log(`  ${unclassified.length} senders need classification`);

  const unclassifiedAddresses = unclassified.map((s) => s.address);
  const patternMatches = matchPatternsBatch(unclassifiedAddresses);

  let patternCount = 0;
  for (const [address, match] of patternMatches) {
    const result = upsertSender({
      address,
      label: match.label,
      confidence: match.confidence,
      method: match.method,
      reasoning: match.reasoning,
    });

    // Only log when the classification actually changed
    if (result.labelChanged) {
      logClassification(
        result.resolvedAddress,
        result.oldLabel,
        match.label,
        match.confidence,
        match.method,
        match.reasoning
      );
      patternCount++;
    }
  }

  console.log(`  Pattern matched: ${patternCount} senders`);

  // ─── Step 7: Layer 2 — Batch Gemini classification ──────────────────────
  console.log("\n[7/10] Gemini classification...");

  // Re-query unclassified after pattern matching
  const stillUnclassified = getUnclassifiedSenders(confThreshold);
  console.log(`  ${stillUnclassified.length} senders still need Gemini classification`);

  if (stillUnclassified.length > 0) {
    // Get label names for classifier
    const existingLabelNames = existingRules?.labels
      ? Object.keys(existingRules.labels)
      : undefined;

    initClassifier(process.env.GEMINI_API_KEY, existingLabelNames);

    // Prepare batches with tiered samples
    const toClassify = stillUnclassified.map((sender) => {
      const samples = getSamplesForSender(sender.address, 5);
      return {
        address: sender.address,
        totalEmails: sender.total_emails || 0,
        samples: samples.map((s) => ({
          subject: s.subject,
          snippet: s.snippet || "",
        })),
      };
    });

    // Process in batches of maxPerBatch
    let geminiCount = 0;
    let batchNum = 0;

    for (let i = 0; i < toClassify.length; i += maxPerBatch) {
      const batch = toClassify.slice(i, i + maxPerBatch);
      batchNum++;

      process.stdout.write(
        `  Batch ${batchNum}: ${batch.length} senders...`
      );

      const results = await classifySendersBatch(batch);

      for (const result of results) {
        const upsertResult = upsertSender({
          address: result.address,
          label: result.label,
          confidence: result.confidence,
          method: "gemini",
          reasoning: result.reasoning,
        });

        // Only log when the classification actually changed
        if (upsertResult.labelChanged) {
          logClassification(
            upsertResult.resolvedAddress,
            upsertResult.oldLabel,
            result.label,
            result.confidence,
            "gemini",
            result.reasoning
          );
        }

        geminiCount++;
      }

      console.log(` done (${results.length} classified)`);

      // Small delay between batches to be nice to the API
      if (i + maxPerBatch < toClassify.length) {
        await sleep(2000);
      }
    }

    console.log(`  Gemini classified: ${geminiCount} senders`);
  }

  // ─── Step 8: Infer domain patterns ──────────────────────────────────────
  console.log("\n[8/10] Inferring domain patterns...");

  const inferred = inferDomainPatterns(domainMinSenders);
  console.log(
    `  Inferred ${inferred} domain patterns (min ${domainMinSenders} senders/domain)`
  );

  // ─── Step 9: Sync DB → rules.yaml ──────────────────────────────────────
  console.log("\n[9/10] Syncing to rules.yaml...");

  const yamlContent = syncDbToRulesYaml(settings);
  await writeFile(RULES_PATH, yamlContent);
  console.log("  Written: rules.yaml");

  // Save scan date for incremental mode
  const scanDate = new Date().toISOString().slice(0, 10);
  setScanMeta("last_scan_date", scanDate);
  setScanMeta("last_scan_emails", String(allMessageIds.length));
  setScanMeta("last_scan_mode", incrementalMode ? "incremental" : "full");

  // ─── Step 10: Report ────────────────────────────────────────────────────
  console.log("\n[10/10] Final report:");

  const stats = getStats();
  console.log("\n  " + "─".repeat(50));
  console.log(`  Total senders in DB:     ${stats.total}`);
  console.log(`  Classified:              ${stats.classified}`);
  console.log(`  Unclassified:            ${stats.unclassified}`);
  console.log(`  Manual (from rules.yaml): ${stats.manual}`);
  console.log(`  Domain patterns:         ${stats.patterns}`);
  console.log("");
  console.log("  Confidence breakdown:");
  console.log(
    `    High (>= ${confThreshold}):  ${stats.byConfidence.high} — auto-added to rules.yaml`
  );
  console.log(
    `    Medium (${reviewThreshold}-${confThreshold}): ${stats.byConfidence.medium} — flagged for review`
  );
  console.log(
    `    Low (< ${reviewThreshold}):     ${stats.byConfidence.low} — needs manual review`
  );
  console.log("");
  console.log("  By label:");
  for (const { label, count } of stats.byLabel) {
    console.log(`    ${(label || "(none)").padEnd(25)} ${count}`);
  }

  console.log("\n  " + "─".repeat(50));
  console.log("  Next steps:");
  console.log("    1. Review rules.yaml (check needs_review section)");
  console.log("    2. Move senders to correct labels if needed");
  console.log("    3. Run `npm run tag` for a dry-run preview");
  console.log("    4. Run `npm run tag:all:archive` to label and archive");
  console.log("");

  closeDb();
}

const isDirectRun = (() => {
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main().catch((err) => {
    console.error("\nFatal error:", err.message);
    console.error(err.stack);
    closeDb();
    process.exit(1);
  });
}
