import { execSync } from "child_process";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import {
  initDb,
  closeDb,
  getStats,
  getSendersInConfidenceRange,
  getScanMeta,
} from "./db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = join(__dirname, "..");

const SEP = "═".repeat(60);

function stage(cmd, label) {
  console.log(`\n╔${SEP}╗`);
  console.log(`║  ${label.padEnd(58)}║`);
  console.log(`╚${SEP}╝\n`);
  try {
    execSync(cmd, { stdio: "inherit", cwd: ROOT, env: process.env });
    return true;
  } catch {
    console.error(`\n  FAILED: ${label}\n`);
    return false;
  }
}

function snapshot() {
  initDb();
  const stats = getStats();
  const medium = getSendersInConfidenceRange(0.70, 0.85);
  const low = getSendersInConfidenceRange(0, 0.70);
  const lastScan = getScanMeta("last_scan_date");
  const lastMode = getScanMeta("last_scan_mode");
  closeDb();
  return { stats, medium, low, lastScan, lastMode };
}

function printReview(senders, label) {
  if (senders.length === 0) return;
  console.log(`\n  ${label} (${senders.length}):`);
  for (const s of senders.slice(0, 15)) {
    const conf = (s.confidence || 0).toFixed(2);
    const lbl = (s.label || "?").padEnd(20);
    console.log(`    ${conf}  ${lbl}  ${s.address}`);
  }
  if (senders.length > 15) {
    console.log(`    ... and ${senders.length - 15} more (see rules.yaml needs_review)`);
  }
}

// ─── Main ────────────────────────────────────────────────────────────────────

const before = snapshot();

// Stage 1: Scan
const scanOk = stage("node src/scan.js --incremental", "Stage 1: Incremental Scan");
if (!scanOk) {
  console.error("Scan failed — stopping. No emails were modified.\n");
  process.exit(1);
}

const afterScan = snapshot();
const newSenders = afterScan.stats.total - before.stats.total;
const newHighConf = afterScan.stats.byConfidence.high - before.stats.byConfidence.high;

// Stage 2: Evaluate medium/low confidence senders with deeper sampling
const reviewCount = afterScan.medium.length + afterScan.low.length;

if (reviewCount > 0) {
  console.log(`\n  ${reviewCount} sender(s) below high confidence — running deep evaluation...`);
  stage("node src/evaluate.js", "Stage 2: Deep Evaluation");
}

const afterEval = reviewCount > 0 ? snapshot() : afterScan;
const promotedCount = afterEval.stats.byConfidence.high - afterScan.stats.byConfidence.high;

console.log(`\n╔${SEP}╗`);
console.log(`║  ${"Stage 3: Pre-Tag Assessment".padEnd(58)}║`);
console.log(`╚${SEP}╝`);

console.log(`\n  Senders:           ${afterEval.stats.total} (${newSenders >= 0 ? "+" : ""}${newSenders} new)`);
console.log(`  High confidence:   ${afterEval.stats.byConfidence.high} (${newHighConf + promotedCount >= 0 ? "+" : ""}${newHighConf + promotedCount} since start)`);
console.log(`  Medium confidence: ${afterEval.medium.length}`);
console.log(`  Low confidence:    ${afterEval.low.length}`);
if (promotedCount > 0) {
  console.log(`  Promoted by eval:  ${promotedCount}`);
}
console.log(`  Already tagged:    ${afterEval.stats.tagged}/${afterEval.stats.total}`);

const untagged = afterEval.stats.total - afterEval.stats.tagged;

// Stage 4: Tag (only high-confidence senders are in rules.yaml labels — always safe)
if (untagged > 0) {
  console.log(`\n  → ${untagged} untagged sender(s) in rules.yaml labels — proceeding to tag.`);

  const tagOk = stage("node src/tag.js --apply --all --archive", "Stage 4: Tag + Archive");
  if (!tagOk) {
    console.error("Tagging failed — some emails may have been partially labeled.\n");
    console.error("Re-running is safe (Gmail labeling is idempotent).\n");
    process.exit(1);
  }
} else {
  console.log("\n  → All senders already tagged. Skipping tag stage.");
}

// Stage 5: Summary
const after = snapshot();
const newlyTagged = after.stats.tagged - before.stats.tagged;
const remainingReview = after.medium.length + after.low.length;

console.log(`\n╔${SEP}╗`);
console.log(`║  ${"Summary".padEnd(58)}║`);
console.log(`╚${SEP}╝`);

console.log(`\n  Scan date:         ${after.lastScan}`);
console.log(`  Total senders:     ${after.stats.total}`);
console.log(`  Newly tagged:      ${newlyTagged}`);
console.log(`  Total tagged:      ${after.stats.tagged}/${after.stats.total}`);
console.log(`  Domain patterns:   ${after.stats.patterns}`);
if (promotedCount > 0) {
  console.log(`  Promoted by eval:  ${promotedCount} (from needs_review → high confidence)`);
}

if (remainingReview > 0) {
  console.log(`\n  ⚠  ${remainingReview} sender(s) still need manual review after deep evaluation`);
  printReview(after.medium, "Medium confidence (0.70–0.84) — in rules.yaml needs_review");
  printReview(after.low, "Low confidence (< 0.70) — not in rules.yaml");
  console.log("\n  These senders resisted automatic promotion. To resolve:");
  console.log("  edit rules.yaml, move to correct labels, then run `npm run auto` again.");
} else {
  console.log("\n  All senders classified with high confidence. Nothing to review.");
}

console.log("");
