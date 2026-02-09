import { authorize, getGmail } from "./auth.js";
import {
  initDb,
  closeDb,
  getSendersInConfidenceRange,
  getSender,
  upsertSender,
  logClassification,
  addSample,
  getSampleCount,
} from "./db.js";
import { initClassifier, classifySender, sleep, MODELS, getModelName } from "./classifier.js";
import { syncDbToRulesYaml } from "./scan.js";
import dotenv from "dotenv";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import YAML from "yaml";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = join(__dirname, "..");
const RULES_PATH = join(ROOT, "rules.yaml");

const DEEP_SAMPLE_COUNT = 15;
const PROMOTION_THRESHOLD = 0.85;
const DEEP_EVAL_THRESHOLD = 0.80; // Lower bar after deep evaluation with stronger model

function loadSettings() {
  try {
    const raw = readFileSync(RULES_PATH, "utf-8");
    const doc = YAML.parse(raw);
    return doc.settings || {};
  } catch {
    return {};
  }
}

async function fetchSenderEmails(gmail, address, maxResults = 15) {
  const res = await gmail.users.messages.list({
    userId: "me",
    q: `from:${address}`,
    maxResults,
  });

  if (!res.data.messages) return [];

  const messages = await Promise.all(
    res.data.messages.map((msg) =>
      gmail.users.messages
        .get({
          userId: "me",
          id: msg.id,
          format: "metadata",
          metadataHeaders: ["Subject", "Date"],
        })
        .catch(() => null)
    )
  );

  return messages
    .filter((m) => m)
    .map((m) => {
      const headers = m.data.payload.headers;
      const subject =
        headers.find((h) => h.name === "Subject")?.value || "(no subject)";
      const snippet = m.data.snippet || "";
      const date =
        headers.find((h) => h.name === "Date")?.value || null;
      return { subject, snippet, date };
    });
}

async function main() {
  initDb();

  const settings = loadSettings();
  const reviewThreshold = settings.review_threshold || 0.70;

  const medium = getSendersInConfidenceRange(reviewThreshold, PROMOTION_THRESHOLD);
  const low = getSendersInConfidenceRange(0, reviewThreshold);
  const toReview = [...low, ...medium];

  if (toReview.length === 0) {
    console.log("\n  All senders at high confidence. Nothing to re-evaluate.\n");
    closeDb();
    return;
  }

  console.log(
    `\n  ${toReview.length} sender(s) below ${PROMOTION_THRESHOLD} confidence`
  );
  console.log("  Fetching deeper email samples and re-classifying...\n");

  const auth = await authorize();
  const gmail = getGmail(auth);

  if (!process.env.GEMINI_API_KEY) {
    console.error("  GEMINI_API_KEY not set in .env\n");
    closeDb();
    process.exit(1);
  }

  const evalModel = process.env.GEMINI_EVAL_MODEL || MODELS.pro;
  initClassifier(process.env.GEMINI_API_KEY, null, evalModel);
  console.log(`  Using model: ${getModelName()}\n`);

  let promoted = 0;
  let improved = 0;
  let unchanged = 0;
  let failed = 0;

  for (let i = 0; i < toReview.length; i++) {
    const sender = toReview[i];
    const currentConf = (sender.confidence || 0).toFixed(2);
    const currentLabel = sender.label || "?";
    process.stdout.write(
      `  [${i + 1}/${toReview.length}] ${sender.address} (${currentConf} ${currentLabel}) → `
    );

    const samples = await fetchSenderEmails(gmail, sender.address, DEEP_SAMPLE_COUNT);

    if (samples.length === 0) {
      console.log("no emails found, skipping");
      unchanged++;
      continue;
    }

    // Store deeper samples in DB for future scans
    const existingSampleCount = getSampleCount(sender.address);
    if (existingSampleCount < 5) {
      for (const s of samples.slice(0, 5 - existingSampleCount)) {
        addSample(sender.address, s.subject, s.snippet, s.date);
      }
    }

    const result = await classifySender(sender.address, samples);

    if (!result) {
      console.log("classification failed, skipping");
      failed++;
      continue;
    }

    const newConf = result.confidence;
    const newLabel = result.label;

    const shouldPromote =
      newConf >= PROMOTION_THRESHOLD ||
      (newConf >= DEEP_EVAL_THRESHOLD && newLabel === sender.label);

    if (shouldPromote) {
      const effectiveConf = Math.max(newConf, PROMOTION_THRESHOLD);
      const upsertResult = upsertSender({
        address: sender.address,
        label: newLabel,
        confidence: effectiveConf,
        method: "gemini",
        reasoning: `Deep eval [${evalModel}] (${samples.length} samples): ${result.reasoning}`,
      });

      if (upsertResult.labelChanged) {
        logClassification(
          upsertResult.resolvedAddress,
          upsertResult.oldLabel,
          newLabel,
          effectiveConf,
          "gemini",
          `Deep eval: ${result.reasoning}`
        );
      }

      const tag = newConf >= PROMOTION_THRESHOLD ? "" : " (label confirmed by deep eval)";
      console.log(`PROMOTED → ${newLabel} (${newConf.toFixed(2)})${tag}`);
      promoted++;
    } else if (newConf > sender.confidence) {
      upsertSender({
        address: sender.address,
        label: newLabel,
        confidence: newConf,
        method: "gemini",
        reasoning: `Deep eval [${evalModel}] (${samples.length} samples): ${result.reasoning}`,
      });
      console.log(`improved → ${newLabel} (${newConf.toFixed(2)}) — still needs review`);
      improved++;
    } else {
      console.log(`held at ${currentConf} (${currentLabel})`);
      unchanged++;
    }

    if (i < toReview.length - 1) {
      await sleep(1000);
    }
  }

  console.log("\n  ─────────────────────────────────────────────");
  console.log(`  Promoted to high confidence:  ${promoted}`);
  console.log(`  Improved (still needs review): ${improved}`);
  console.log(`  Unchanged:                     ${unchanged}`);
  console.log(`  Failed:                        ${failed}`);
  console.log(`  Total reviewed:                ${toReview.length}`);

  if (promoted > 0) {
    console.log(`\n  Syncing ${promoted} promoted sender(s) to rules.yaml...`);
    const yamlContent = syncDbToRulesYaml(settings);
    const { writeFileSync } = await import("fs");
    writeFileSync(RULES_PATH, yamlContent);
    console.log("  rules.yaml updated.");
  }

  console.log("");
  closeDb();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
