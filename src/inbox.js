import "dotenv/config";
import { authorize, getGmail } from "./auth.js";
import {
  initDb,
  closeDb,
  getSender,
  upsertSender,
  addSample,
  logClassification,
  getExistingAddresses,
  getSamplesForSender,
  getSampleCount,
  markSenderTagged,
  markSenderArchived,
} from "./db.js";
import {
  initClassifier,
  classifySendersBatch,
  classifySender,
  sleep,
  MODELS,
  getModelName,
} from "./classifier.js";
import { matchPattern, matchPatternsBatch } from "./patterns.js";
import { syncDbToRulesYaml } from "./scan.js";
import { readFileSync, realpathSync } from "fs";
import { writeFile } from "fs/promises";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import YAML from "yaml";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = join(__dirname, "..");
const RULES_PATH = join(ROOT, "rules.yaml");

const PROMOTION_THRESHOLD = 0.85;
const DEEP_EVAL_THRESHOLD = 0.80;
const FLASH_BATCH_SIZE = 50;

function chunk(arr, size) {
  const chunks = [];
  for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size));
  return chunks;
}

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

function loadSettings() {
  try {
    const raw = readFileSync(RULES_PATH, "utf-8");
    const doc = YAML.parse(raw);
    return { settings: doc.settings || {}, labels: doc.labels || {} };
  } catch (err) {
    console.error(`  Warning: failed to read rules.yaml settings: ${err.message}`);
    return { settings: {}, labels: {} };
  }
}

async function ensureLabel(gmail, labelName, labelCache) {
  if (labelCache.has(labelName)) return labelCache.get(labelName);
  const res = await gmail.users.labels.list({ userId: "me" });
  const existing = res.data.labels.find((l) => l.name === labelName);
  if (existing) {
    labelCache.set(labelName, existing.id);
    return existing.id;
  }
  if (labelName.includes("/")) {
    const parent = labelName.split("/")[0];
    await ensureLabel(gmail, parent, labelCache);
  }
  const created = await gmail.users.labels.create({
    userId: "me",
    requestBody: { name: labelName, labelListVisibility: "labelShow", messageListVisibility: "show" },
  });
  labelCache.set(labelName, created.data.id);
  console.log(`    Created label "${labelName}" (id: ${created.data.id})`);
  return created.data.id;
}

async function fetchAllInboxMessageIds(gmail) {
  const ids = [];
  let pageToken = undefined;

  do {
    const res = await gmail.users.messages.list({
      userId: "me",
      labelIds: ["INBOX"],
      maxResults: 500,
      pageToken,
    });

    if (res.data.messages) {
      ids.push(...res.data.messages.map((m) => m.id));
    }
    pageToken = res.data.nextPageToken;
  } while (pageToken);

  return ids;
}

async function fetchInboxMetadataBatch(gmail, messageIds) {
  const results = [];
  let rateLimitHits = 0;
  let processed = 0;

  for (const group of chunk(messageIds, 10)) {
    let retries = 0;

    while (retries < 3) {
      try {
        const messages = await Promise.all(
          group.map((id) =>
            gmail.users.messages
              .get({
                userId: "me",
                id,
                format: "metadata",
                metadataHeaders: ["From", "Subject", "Date"],
              })
              .catch((err) => {
                if (err.message && err.message.includes("Quota")) {
                  throw err;
                }
                console.error(`    Skipping message ${id}: ${err.message}`);
                return null;
              })
          )
        );

        for (const msg of messages) {
          if (!msg) continue;
          const headers = msg.data.payload?.headers || [];
          const from = getHeader(headers, "From");
          if (!from) continue;

          const address = extractAddress(from);
          if (!address.includes("@")) continue;

          results.push({
            id: msg.data.id,
            address,
            subject: getHeader(headers, "Subject"),
            snippet: msg.data.snippet || "",
            date: getHeader(headers, "Date"),
            from,
            internalDate: parseInt(msg.data.internalDate || "0", 10),
          });
        }

        break;
      } catch (err) {
        if (err.message && err.message.includes("Quota") && retries < 2) {
          rateLimitHits++;
          const waitSec = 15 * (retries + 1);
          process.stdout.write(` [rate limited, waiting ${waitSec}s]`);
          await sleep(waitSec * 1000);
          retries++;
          continue;
        }

        console.error(`\n    Metadata batch failed: ${err.message.slice(0, 120)}`);
        break;
      }
    }

    processed += group.length;
    process.stdout.write(`\r  Reading metadata: ${Math.min(processed, messageIds.length)}/${messageIds.length}`);
    await sleep(200);
  }

  process.stdout.write("\n");
  if (rateLimitHits > 0) {
    console.log(`  Rate limit hits: ${rateLimitHits} (recovered with backoff)`);
  }

  return { metadata: results, rateLimitHits };
}

function aggregateInboxSenders(messages) {
  const senders = new Map();
  const senderToMessageIds = new Map();

  for (const email of messages) {
    const address = email.address;
    if (!address || !address.includes("@")) continue;

    if (!senders.has(address)) {
      senders.set(address, {
        address,
        displayName: extractDisplayName(email.from),
        count: 0,
        samples: [],
      });
    }

    if (!senderToMessageIds.has(address)) {
      senderToMessageIds.set(address, []);
    }

    const sender = senders.get(address);
    sender.count++;
    senderToMessageIds.get(address).push(email.id);

    if (sender.samples.length < 5) {
      sender.samples.push({
        subject: email.subject,
        snippet: email.snippet,
        date: email.date,
      });
    }
  }

  return {
    senders: [...senders.values()].sort((a, b) => b.count - a.count),
    senderToMessageIds,
  };
}

async function fetchSenderDeepSamples(gmail, address) {
  const res = await gmail.users.messages.list({
    userId: "me",
    q: `from:${address}`,
    maxResults: 15,
  });

  if (!res.data.messages || res.data.messages.length === 0) return [];

  const messages = await Promise.all(
    res.data.messages.map((msg) =>
      gmail.users.messages
        .get({
          userId: "me",
          id: msg.id,
          format: "metadata",
          metadataHeaders: ["Subject", "Date"],
        })
        .catch((err) => {
          console.error(`    Deep sample fetch failed for ${address}: ${err.message}`);
          return null;
        })
    )
  );

  return messages
    .filter((m) => m)
    .map((m) => {
      const headers = m.data.payload?.headers || [];
      return {
        subject: getHeader(headers, "Subject") || "(no subject)",
        snippet: m.data.snippet || "",
        date: getHeader(headers, "Date") || null,
      };
    });
}

function safeLabel(row) {
  if (!row || !row.label) return "Transactional";
  return row.label;
}

async function main() {
  const applyMode = process.argv.includes("--apply");

  console.log("╔═══════════════════════════════════════════╗");
  console.log("║   Gmail Inbox Zero                        ║");
  console.log(`║   Mode: ${(applyMode ? "APPLY" : "DRY RUN (default)").padEnd(33)}║`);
  console.log("╚═══════════════════════════════════════════╝");

  initDb();

  try {
    // [1/6] Init + Discover
    console.log("\n[1/6] Checking inbox...");
    const auth = await authorize();
    const gmail = getGmail(auth);

    const inboxLabel = await gmail.users.labels.get({ userId: "me", id: "INBOX" });
    const initialInboxCount = inboxLabel.data.messagesTotal || 0;
    const initialUnreadCount = inboxLabel.data.messagesUnread || 0;
    console.log(`  Inbox: ${initialInboxCount} messages (${initialUnreadCount} unread)`);

    const { settings, labels } = loadSettings();
    const labelNames = Object.keys(labels);

    // [2/6] Fetch Inbox
    console.log("\n[2/6] Fetching inbox messages...");
    const inboxIds = await fetchAllInboxMessageIds(gmail);
    console.log(`  Fetched ${inboxIds.length} message IDs`);

    if (inboxIds.length === 0) {
      console.log("\n[6/6] Summary");
      console.log("  Inbox already at zero.");
      return;
    }

    const { metadata } = await fetchInboxMetadataBatch(gmail, inboxIds);
    const { senders, senderToMessageIds } = aggregateInboxSenders(metadata);
    console.log(`  Found ${senders.length} unique senders`);

    // [3/6] Classify Unknown Senders
    console.log("\n[3/6] Classifying unknown senders...");

    const existingAddresses = getExistingAddresses();
    const classifications = new Map();
    const knownSenders = [];
    const unknownSenders = [];

    for (const sender of senders) {
      const existing = getSender(sender.address);
      if (existing && existing.label && (existing.confidence || 0) >= PROMOTION_THRESHOLD) {
        knownSenders.push(sender);
        classifications.set(sender.address, {
          label: existing.label,
          confidence: existing.confidence,
          method: existing.method || "existing",
          reasoning: existing.reasoning || "Existing high-confidence DB classification",
          resolvedAddress: existing.address,
        });
      } else {
        unknownSenders.push(sender);
      }
    }

    console.log(`  Known (already in DB): ${knownSenders.length}`);
    console.log(`  Unknown (need classification): ${unknownSenders.length}`);

    const unknownAddresses = unknownSenders.map((s) => s.address);

    // Layer 1: Pattern matching
    const patternMatches = matchPatternsBatch(unknownAddresses);
    for (const sender of unknownSenders) {
      const match = patternMatches.get(sender.address) || matchPattern(sender.address);
      if (!match) continue;

      classifications.set(sender.address, {
        label: match.label,
        confidence: match.confidence,
        method: match.method,
        reasoning: match.reasoning,
      });

      if (applyMode) {
        const upsert = upsertSender({
          address: sender.address,
          displayName: sender.displayName,
          totalEmails: sender.count,
          label: match.label,
          confidence: match.confidence,
          method: match.method,
          reasoning: match.reasoning,
        });
        if (upsert.labelChanged) {
          logClassification(
            upsert.resolvedAddress,
            upsert.oldLabel,
            match.label,
            match.confidence,
            match.method,
            match.reasoning
          );
        }
      }
    }
    console.log(`\n  Layer 1 - Pattern match: ${patternMatches.size} senders`);

    // Layer 2: Gemini Flash
    const flashCandidates = unknownSenders.filter(
      (s) => (classifications.get(s.address)?.confidence || 0) < PROMOTION_THRESHOLD
    );
    const flashBatches = Math.ceil(flashCandidates.length / FLASH_BATCH_SIZE);
    console.log(`  Layer 2 - Gemini Flash: ${flashCandidates.length} senders (${flashBatches} batches)`);

    if (flashCandidates.length > 0) {
      if (!process.env.GEMINI_API_KEY) {
        console.error("  GEMINI_API_KEY missing. Falling back to Transactional for unresolved senders.");
      } else {
        initClassifier(process.env.GEMINI_API_KEY, labelNames, MODELS.flash);
        console.log(`    Model: ${getModelName()}`);
      }

      const flashChunks = chunk(flashCandidates, FLASH_BATCH_SIZE);
      for (let i = 0; i < flashChunks.length; i++) {
        const batch = flashChunks[i];
        let results = [];

        if (process.env.GEMINI_API_KEY) {
          const payload = batch.map((sender) => {
            const dbSamples = getSamplesForSender(sender.address, 5);
            const inboxSamples = sender.samples || [];
            const mergedSamples = [];
            const seen = new Set();

            for (const s of [...inboxSamples, ...dbSamples]) {
              if (!s || !s.subject) continue;
              const key = s.subject.toLowerCase();
              if (seen.has(key)) continue;
              seen.add(key);
              mergedSamples.push({
                subject: s.subject,
                snippet: s.snippet || "",
              });
              if (mergedSamples.length >= 5) break;
            }

            return {
              address: sender.address,
              totalEmails: sender.count + getSampleCount(sender.address),
              samples: mergedSamples,
            };
          });

          try {
            results = await classifySendersBatch(payload);
          } catch (err) {
            console.error(`    Flash batch failed: ${err.message}`);
            results = [];
          }
        }

        const resultMap = new Map(results.map((r) => [r.address.toLowerCase(), r]));

        for (const sender of batch) {
          const current = classifications.get(sender.address);
          const result = resultMap.get(sender.address.toLowerCase()) || {
            label: current?.label || "Transactional",
            confidence: current?.confidence || 0.5,
            reasoning: process.env.GEMINI_API_KEY
              ? "Flash returned no result; using safe fallback"
              : "Gemini unavailable; using safe fallback",
          };

          if (!current || result.confidence >= current.confidence) {
            classifications.set(sender.address, {
              label: result.label,
              confidence: result.confidence,
              method: "gemini",
              reasoning: result.reasoning,
            });
          }

          if (applyMode) {
            const upsert = upsertSender({
              address: sender.address,
              displayName: sender.displayName,
              totalEmails: sender.count,
              label: result.label,
              confidence: result.confidence,
              method: "gemini",
              reasoning: result.reasoning,
            });

            if (upsert.labelChanged) {
              logClassification(
                upsert.resolvedAddress,
                upsert.oldLabel,
                result.label,
                result.confidence,
                "gemini",
                result.reasoning
              );
            }
          }
        }

        if (i < flashChunks.length - 1) {
          await sleep(2000);
        }
      }
    }

    // Layer 3: Gemini Pro escalation
    const proCandidates = unknownSenders.filter(
      (s) => (classifications.get(s.address)?.confidence || 0) < PROMOTION_THRESHOLD
    );
    console.log(`  Layer 3 - Gemini Pro escalation: ${proCandidates.length} senders (below 0.85 after Flash)`);

    const forceArchivedBelowThreshold = [];

    if (proCandidates.length > 0 && process.env.GEMINI_API_KEY) {
      initClassifier(process.env.GEMINI_API_KEY, labelNames, MODELS.pro);
      console.log(`    Model: ${getModelName()}`);

      for (let i = 0; i < proCandidates.length; i++) {
        const sender = proCandidates[i];
        const current = classifications.get(sender.address) || {
          label: "Transactional",
          confidence: 0.5,
          method: "fallback",
          reasoning: "Default fallback",
        };

        let deepSamples = [];
        try {
          deepSamples = await fetchSenderDeepSamples(gmail, sender.address);
        } catch (err) {
          console.error(`    Deep sample list failed for ${sender.address}: ${err.message}`);
        }

        const modelSamples = deepSamples.length > 0 ? deepSamples : sender.samples;
        const result = modelSamples.length > 0
          ? await classifySender(sender.address, modelSamples)
          : null;

        if (result) {
          const newConf = result.confidence;
          const newLabel = result.label;
          const shouldPromote =
            newConf >= PROMOTION_THRESHOLD ||
            (newConf >= DEEP_EVAL_THRESHOLD && newLabel === current.label);

          if (shouldPromote) {
            const effectiveConf = Math.max(newConf, PROMOTION_THRESHOLD);
            classifications.set(sender.address, {
              label: newLabel,
              confidence: effectiveConf,
              method: "gemini",
              reasoning: `Pro escalation: ${result.reasoning}`,
            });

            if (applyMode) {
              const upsert = upsertSender({
                address: sender.address,
                displayName: sender.displayName,
                totalEmails: sender.count,
                label: newLabel,
                confidence: effectiveConf,
                method: "gemini",
                reasoning: `Pro escalation: ${result.reasoning}`,
              });
              if (upsert.labelChanged) {
                logClassification(
                  upsert.resolvedAddress,
                  upsert.oldLabel,
                  newLabel,
                  effectiveConf,
                  "gemini",
                  `Pro escalation: ${result.reasoning}`
                );
              }
            }
          } else {
            const best = newConf >= current.confidence
              ? {
                  label: newLabel,
                  confidence: newConf,
                  method: "gemini",
                  reasoning: `Pro best-guess (needs review): ${result.reasoning}`,
                }
              : current;

            classifications.set(sender.address, best);

            if (applyMode && newConf >= current.confidence) {
              const upsert = upsertSender({
                address: sender.address,
                displayName: sender.displayName,
                totalEmails: sender.count,
                label: best.label,
                confidence: best.confidence,
                method: "gemini",
                reasoning: best.reasoning,
              });
              if (upsert.labelChanged) {
                logClassification(
                  upsert.resolvedAddress,
                  upsert.oldLabel,
                  best.label,
                  best.confidence,
                  "gemini",
                  best.reasoning
                );
              }
            }

            if (best.confidence < PROMOTION_THRESHOLD) {
              forceArchivedBelowThreshold.push({
                address: sender.address,
                label: best.label,
                confidence: best.confidence,
              });
            }
          }
        } else if (current.confidence < PROMOTION_THRESHOLD) {
          forceArchivedBelowThreshold.push({
            address: sender.address,
            label: current.label,
            confidence: current.confidence,
          });
        }

        if (i < proCandidates.length - 1) {
          await sleep(1000);
        }
      }
    }

    // Guarantee every sender has a label for archiving stage.
    for (const sender of senders) {
      if (!classifications.has(sender.address)) {
        classifications.set(sender.address, {
          label: "Transactional",
          confidence: 0.5,
          method: "fallback",
          reasoning: "No classification available; safe fallback",
        });
      }
    }

    if (applyMode) {
      for (const sender of unknownSenders) {
        const finalClass = classifications.get(sender.address);
        if (!finalClass) continue;

        const upsert = upsertSender({
          address: sender.address,
          displayName: sender.displayName,
          totalEmails: sender.count,
          label: safeLabel(finalClass),
          confidence: finalClass.confidence || 0,
          method: finalClass.method || "gemini",
          reasoning: finalClass.reasoning || "Inbox Zero classification",
        });

        const wasExisting =
          existingAddresses.has(sender.address.toLowerCase()) ||
          existingAddresses.has((upsert.resolvedAddress || sender.address).toLowerCase());

        if (!wasExisting) {
          const currentSampleCount = getSampleCount(upsert.resolvedAddress);
          const remaining = Math.max(0, 5 - currentSampleCount);
          for (const sample of sender.samples.slice(0, remaining)) {
            addSample(upsert.resolvedAddress, sample.subject, sample.snippet, sample.date);
          }
        }
      }
    }

    // [4/6] Sync rules
    console.log("\n[4/6] Syncing to rules.yaml...");
    if (applyMode) {
      const { settings: latestSettings } = loadSettings();
      const yamlContent = syncDbToRulesYaml(latestSettings);
      await writeFile(RULES_PATH, yamlContent);
      console.log("  Written.");
    } else {
      console.log("  [dry-run] Would sync DB classifications to rules.yaml");
    }

    // [5/6] Archive
    console.log("\n[5/6] Archiving inbox...");

    const labelToMessageIds = new Map();
    const labelToAddresses = new Map();

    for (const [address, ids] of senderToMessageIds) {
      const classified = classifications.get(address);
      const labelName = safeLabel(classified);

      if (!labelToMessageIds.has(labelName)) labelToMessageIds.set(labelName, []);
      if (!labelToAddresses.has(labelName)) labelToAddresses.set(labelName, new Set());

      labelToMessageIds.get(labelName).push(...ids);
      labelToAddresses.get(labelName).add(address);
    }

    if (!applyMode) {
      console.log(
        `  [dry-run] Would archive ${inboxIds.length} messages across ${labelToMessageIds.size} labels`
      );
    } else {
      const labelCache = new Map();
      let archivedCount = 0;

      for (const [labelName, ids] of labelToMessageIds) {
        const toolLabelId = await ensureLabel(gmail, labelName, labelCache);
        for (const group of chunk(ids, 1000)) {
          await gmail.users.messages.batchModify({
            userId: "me",
            requestBody: { ids: group, addLabelIds: [toolLabelId], removeLabelIds: ["INBOX"] },
          });
          archivedCount += group.length;
          await sleep(500);
        }

        const addrs = [...(labelToAddresses.get(labelName) || [])];
        for (const addr of addrs) {
          const sender = getSender(addr);
          if (!sender) continue;
          markSenderTagged(sender.address);
          markSenderArchived(sender.address);
        }
      }

      console.log(`  Archived ${archivedCount} messages across ${labelToMessageIds.size} labels`);
    }

    // [6/6] Report
    console.log("\n[6/6] Summary");

    if (applyMode) {
      const finalInboxLabel = await gmail.users.labels.get({ userId: "me", id: "INBOX" });
      const finalInboxCount = finalInboxLabel.data.messagesTotal || 0;
      console.log(`  Inbox: ${initialInboxCount} → ${finalInboxCount} messages`);
    } else {
      console.log(`  Inbox: ${initialInboxCount} messages (unchanged — dry run)`);
    }
    console.log(`  New senders classified: ${unknownSenders.length}`);

    console.log("  Label distribution:");
    const sortedLabels = [...labelToMessageIds.entries()].sort((a, b) => b[1].length - a[1].length);
    for (const [label, ids] of sortedLabels) {
      console.log(`    ${label.padEnd(24)} ${ids.length}`);
    }

    if (forceArchivedBelowThreshold.length === 0) {
      for (const sender of unknownSenders) {
        const row = classifications.get(sender.address);
        if (row && (row.confidence || 0) < PROMOTION_THRESHOLD) {
          forceArchivedBelowThreshold.push({
            address: sender.address,
            label: safeLabel(row),
            confidence: row.confidence || 0,
          });
        }
      }
    }

    if (forceArchivedBelowThreshold.length > 0) {
      console.log("\n  Review warning: these senders were archived below 0.85 confidence:");
      for (const item of forceArchivedBelowThreshold.slice(0, 25)) {
        console.log(`    ${(item.confidence || 0).toFixed(2)}  ${item.label.padEnd(18)} ${item.address}`);
      }
      if (forceArchivedBelowThreshold.length > 25) {
        console.log(`    ... and ${forceArchivedBelowThreshold.length - 25} more`);
      }
    }

    if (!applyMode) {
      console.log("\n  Run with --apply to classify, label, and archive inbox emails.");
    }
  } finally {
    closeDb();
  }
}

const isDirectRun = (() => {
  try {
    if (!process.argv[1]) return false;
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch (err) {
    console.error(`Failed to determine direct-run mode: ${err.message}`);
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
