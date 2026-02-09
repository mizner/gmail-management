import { initDb, closeDb, getStats, getScanMeta } from "./db.js";

// ─── Formatting Helpers ──────────────────────────────────────────────────────

function pad(str, len) {
  return String(str).padEnd(len);
}

function padNum(num, len) {
  return String(num).padStart(len);
}

function bar(count, max, width = 20) {
  if (max === 0) return "";
  const filled = Math.round((count / max) * width);
  return "\u2588".repeat(filled) + "\u2591".repeat(width - filled);
}

function pct(count, total) {
  if (total === 0) return "0%";
  return `${((count / total) * 100).toFixed(1)}%`;
}

// ─── Main ────────────────────────────────────────────────────────────────────

function main() {
  initDb();

  const stats = getStats();
  const lastScanDate = getScanMeta("last_scan_date");
  const lastScanEmails = getScanMeta("last_scan_emails");
  const lastScanMode = getScanMeta("last_scan_mode");

  const maxLabelCount = Math.max(...stats.byLabel.map((l) => l.count), 1);
  const maxMethodCount = Math.max(...stats.byMethod.map((m) => m.count), 1);

  console.log("");
  console.log("\u2554" + "\u2550".repeat(56) + "\u2557");
  console.log("\u2551   Gmail Manager \u2014 Stats Dashboard" + " ".repeat(21) + "\u2551");
  console.log("\u255A" + "\u2550".repeat(56) + "\u255D");

  // ─── Overview ────────────────────────────────────────────────────────────
  console.log("");
  console.log("  OVERVIEW");
  console.log("  " + "\u2500".repeat(50));
  console.log(`  Total senders:       ${padNum(stats.total, 6)}`);
  console.log(`  Classified:          ${padNum(stats.classified, 6)}  (${pct(stats.classified, stats.total)})`);
  console.log(`  Unclassified:        ${padNum(stats.unclassified, 6)}  (${pct(stats.unclassified, stats.total)})`);
  console.log(`  Tagged in Gmail:     ${padNum(stats.tagged, 6)}  (${pct(stats.tagged, stats.total)})`);
  console.log(`  Archived:            ${padNum(stats.archived, 6)}  (${pct(stats.archived, stats.total)})`);
  console.log(`  Domain patterns:     ${padNum(stats.patterns, 6)}`);

  // ─── By Label ────────────────────────────────────────────────────────────
  console.log("");
  console.log("  BY LABEL");
  console.log("  " + "\u2500".repeat(50));

  for (const { label, count } of stats.byLabel) {
    const name = pad(label || "(none)", 22);
    const num = padNum(count, 4);
    const percent = pad(pct(count, stats.total), 6);
    console.log(`  ${name} ${num}  ${percent}  ${bar(count, maxLabelCount)}`);
  }

  // ─── By Method ───────────────────────────────────────────────────────────
  console.log("");
  console.log("  BY METHOD");
  console.log("  " + "\u2500".repeat(50));

  for (const { method, count } of stats.byMethod) {
    const name = pad(method || "(none)", 22);
    const num = padNum(count, 4);
    const percent = pad(pct(count, stats.total), 6);
    console.log(`  ${name} ${num}  ${percent}  ${bar(count, maxMethodCount)}`);
  }

  // ─── Confidence ──────────────────────────────────────────────────────────
  console.log("");
  console.log("  CONFIDENCE DISTRIBUTION");
  console.log("  " + "\u2500".repeat(50));

  const confMax = Math.max(stats.byConfidence.high, stats.byConfidence.medium, stats.byConfidence.low, 1);
  console.log(`  ${pad("High (>= 0.85)", 22)} ${padNum(stats.byConfidence.high, 4)}  ${pad(pct(stats.byConfidence.high, stats.total), 6)}  ${bar(stats.byConfidence.high, confMax)}`);
  console.log(`  ${pad("Medium (0.70-0.84)", 22)} ${padNum(stats.byConfidence.medium, 4)}  ${pad(pct(stats.byConfidence.medium, stats.total), 6)}  ${bar(stats.byConfidence.medium, confMax)}`);
  console.log(`  ${pad("Low (< 0.70)", 22)} ${padNum(stats.byConfidence.low, 4)}  ${pad(pct(stats.byConfidence.low, stats.total), 6)}  ${bar(stats.byConfidence.low, confMax)}`);

  // ─── Last Scan ───────────────────────────────────────────────────────────
  console.log("");
  console.log("  LAST SCAN");
  console.log("  " + "\u2500".repeat(50));

  if (lastScanDate) {
    console.log(`  Date:                ${lastScanDate}`);
    console.log(`  Emails fetched:      ${lastScanEmails || "unknown"}`);
    console.log(`  Mode:                ${lastScanMode || "unknown"}`);
  } else {
    console.log("  No scan metadata recorded yet.");
    console.log("  Run `npm run scan` to populate.");
  }

  console.log("");

  closeDb();
}

main();
