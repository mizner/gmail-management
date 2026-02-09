import "dotenv/config";
import { authorize, getGmail } from "./auth.js";
import { initDb, closeDb, markSenderTagged, markSenderArchived, getSender } from "./db.js";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import YAML from "yaml";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT = join(__dirname, "..");

const RULES_PATH = join(ROOT, "rules.yaml");

// ─── Load Rules ──────────────────────────────────────────────────────────────

function loadRules() {
  try {
    const raw = readFileSync(RULES_PATH, "utf-8");
    return YAML.parse(raw);
  } catch (err) {
    console.error(`  Error reading rules.yaml: ${err.message}`);
    console.error("  Run `npm run scan` first to generate rules.");
    process.exit(1);
  }
}

// ─── Label Management ────────────────────────────────────────────────────────

async function ensureLabel(gmail, labelName, labelCache) {
  // Check cache first
  if (labelCache.has(labelName)) {
    return labelCache.get(labelName);
  }

  // Check Gmail
  const res = await gmail.users.labels.list({ userId: "me" });
  const existing = res.data.labels.find((l) => l.name === labelName);

  if (existing) {
    labelCache.set(labelName, existing.id);
    return existing.id;
  }

  // Create it — but ensure parent exists first for sublabels
  if (labelName.includes("/")) {
    const parent = labelName.split("/")[0];
    await ensureLabel(gmail, parent, labelCache);
  }

  const created = await gmail.users.labels.create({
    userId: "me",
    requestBody: {
      name: labelName,
      labelListVisibility: "labelShow",
      messageListVisibility: "show",
    },
  });

  labelCache.set(labelName, created.data.id);
  console.log(`    Created label "${labelName}" (id: ${created.data.id})`);
  return created.data.id;
}

// ─── Gmail Search ────────────────────────────────────────────────────────────

function buildFromQuery(addresses) {
  // Build: (from:a@x.com OR from:b@y.com)
  if (addresses.length === 1) {
    return `from:${addresses[0]}`;
  }
  return `(${addresses.map((a) => `from:${a}`).join(" OR ")})`;
}

function buildQueries(addresses, subjectMatch, subjectNot) {
  // Gmail queries have a length limit (~1000 chars).
  // Split addresses into batches that fit.
  const MAX_QUERY_LEN = 800; // leave room for subject clause
  const queries = [];
  let current = [];
  let currentLen = 0;

  const subjectClause = subjectMatch
    ? ` subject:"${subjectMatch}"`
    : subjectNot
      ? ` -subject:"${subjectNot}"`
      : "";

  for (const addr of addresses) {
    const term = `from:${addr}`;
    if (currentLen + term.length + 4 > MAX_QUERY_LEN && current.length > 0) {
      const fromPart = current.length === 1
        ? current[0]
        : `(${current.join(" OR ")})`;
      queries.push(`${fromPart}${subjectClause} -in:sent`);
      current = [];
      currentLen = 0;
    }
    current.push(term);
    currentLen += term.length + 4;
  }

  if (current.length > 0) {
    const fromPart = current.length === 1
      ? current[0]
      : `(${current.join(" OR ")})`;
    queries.push(`${fromPart}${subjectClause} -in:sent`);
  }

  return queries;
}

async function searchEmails(gmail, query, limit) {
  const ids = [];
  let pageToken = undefined;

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
  } while (pageToken && ids.length < limit);

  return ids.slice(0, limit);
}

// ─── Metadata for Preview ────────────────────────────────────────────────────

function getHeader(headers, name) {
  const h = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : "(unknown)";
}

function truncate(str, len) {
  if (str.length <= len) return str.padEnd(len);
  return str.slice(0, len - 1) + "…";
}

async function fetchPreviewMetadata(gmail, messageIds, count) {
  const toFetch = messageIds.slice(0, Math.min(count, messageIds.length));
  const results = [];

  for (let i = 0; i < toFetch.length; i += 10) {
    const batch = toFetch.slice(i, i + 10);
    const messages = await Promise.all(
      batch.map((id) =>
        gmail.users.messages
          .get({
            userId: "me",
            id,
            format: "metadata",
            metadataHeaders: ["From", "Subject", "Date"],
          })
          .catch(() => null)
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
        internalDate: parseInt(msg.data.internalDate, 10),
      });
    }
  }

  results.sort((a, b) => a.internalDate - b.internalDate);
  return results;
}

// ─── Apply Labels ────────────────────────────────────────────────────────────

async function batchLabelAndArchive(gmail, messageIds, labelId, archive) {
  for (let i = 0; i < messageIds.length; i += 1000) {
    const batch = messageIds.slice(i, i + 1000);
    const requestBody = {
      ids: batch,
      addLabelIds: [labelId],
    };

    // Archive = remove from inbox (email stays in Gmail under its label)
    if (archive) {
      requestBody.removeLabelIds = ["INBOX"];
    }

    await gmail.users.messages.batchModify({
      userId: "me",
      requestBody,
    });
  }
}

// ─── Build Tag Jobs ──────────────────────────────────────────────────────────
// Parse the rules.yaml labels block into an ordered list of "tag jobs".
// Each job has: labelName, queries to run, and priority for ordering.

function buildTagJobs(labels) {
  const jobs = [];

  for (const [labelName, config] of Object.entries(labels)) {
    if (!config) continue;

    const addresses = config.addresses || [];

    // Handle subject_routes (e.g., NYT Wirecutter → Shopping, else → #To_Delete_Review)
    if (config.subject_routes && Array.isArray(config.subject_routes)) {
      for (const route of config.subject_routes) {
        // Positive match → this label
        jobs.push({
          labelName,
          addresses: [route.address],
          matchSubject: route.match_subject || null,
          matchSubjectNot: null,
          priority: 1, // subject routes first
          description: `${labelName} (${route.address} subject:${route.match_subject})`,
        });

        // Else → different label
        if (route.else_label) {
          jobs.push({
            labelName: route.else_label,
            addresses: [route.address],
            matchSubject: null,
            matchSubjectNot: route.match_subject,
            priority: 2, // else routes second
            description: `${route.else_label} (${route.address} NOT subject:${route.match_subject})`,
          });
        }
      }
    }

    // Handle match_subject (e.g., Codeable/New with [New task])
    if (config.match_subject) {
      if (addresses.length > 0) {
        jobs.push({
          labelName,
          addresses,
          matchSubject: config.match_subject,
          matchSubjectNot: null,
          priority: 1,
          description: `${labelName} (subject:"${config.match_subject}")`,
        });
      }
      continue; // Don't also create a plain job for this label
    }

    // Handle match_subject_not (e.g., Codeable/Actionable NOT [New task])
    if (config.match_subject_not) {
      if (addresses.length > 0) {
        jobs.push({
          labelName,
          addresses,
          matchSubject: null,
          matchSubjectNot: config.match_subject_not,
          priority: 2,
          description: `${labelName} (NOT subject:"${config.match_subject_not}")`,
        });
      }
      continue;
    }

    // Plain label — no subject filtering
    if (addresses.length > 0) {
      jobs.push({
        labelName,
        addresses,
        matchSubject: null,
        matchSubjectNot: null,
        priority: 3, // plain labels last
        description: labelName,
      });
    }
  }

  // Sort by priority: subject matches first, then negations, then plain
  jobs.sort((a, b) => a.priority - b.priority);

  return jobs;
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const applyMode = process.argv.includes("--apply");
  const archiveMode = process.argv.includes("--archive");
  const allMode = process.argv.includes("--all");

  const modeStr = applyMode
    ? archiveMode
      ? "APPLY + ARCHIVE"
      : "APPLY (labeling)"
    : "DRY RUN (preview)";

  console.log("╔═══════════════════════════════════════════╗");
  console.log("║   Gmail Safe Cleanup — Tagger v2          ║");
  console.log(`║   Mode: ${modeStr.padEnd(33)}║`);
  console.log("╚═══════════════════════════════════════════╝");

  // Step 0: Init DB for tracking
  initDb();

  // Step 1: Load rules
  console.log("\n[1/5] Loading rules...");
  const rules = loadRules();
  const settings = rules.settings || {};
  const previewCount = settings.dry_run_preview || 10;
  const batchSize = settings.apply_batch_size || 50;
  const labels = rules.labels || {};

  const labelNames = Object.keys(labels);
  console.log(`  Found ${labelNames.length} labels in rules.yaml`);

  // Step 2: Authenticate
  console.log("\n[2/5] Authenticating...");
  const auth = await authorize();
  const gmail = getGmail(auth);

  const profile = await gmail.users.getProfile({ userId: "me" });
  console.log(`  Authenticated as: ${profile.data.emailAddress}`);

  // Step 3: Load existing labels (create missing ones only in apply mode)
  console.log("\n[3/5] Loading labels...");
  const labelCache = new Map();

  const allLabels = await gmail.users.labels.list({ userId: "me" });
  for (const l of allLabels.data.labels) {
    labelCache.set(l.name, l.id);
  }

  const allLabelNames = new Set(labelNames);
  for (const config of Object.values(labels)) {
    if (config && config.subject_routes) {
      for (const route of config.subject_routes) {
        if (route.else_label) allLabelNames.add(route.else_label);
      }
    }
  }

  if (applyMode) {
    for (const name of allLabelNames) {
      await ensureLabel(gmail, name, labelCache);
    }
    console.log(`  ${labelCache.size} labels ready.`);
  } else {
    const missing = [...allLabelNames].filter((n) => !labelCache.has(n));
    console.log(`  ${labelCache.size} labels found in Gmail.`);
    if (missing.length > 0) {
      console.log(`  Note: ${missing.length} label(s) will be created on apply: ${missing.join(", ")}`);
    }
  }

  // Step 4: Build tag jobs and search
  console.log("\n[4/5] Searching for emails...");
  const jobs = buildTagJobs(labels);

  const jobResults = [];

  for (const job of jobs) {
    const queries = buildQueries(
      job.addresses,
      job.matchSubject,
      job.matchSubjectNot
    );

    const allIds = new Set();
    for (const q of queries) {
      const ids = await searchEmails(gmail, q, 10000);
      ids.forEach((id) => allIds.add(id));
    }

    const labelId = labelCache.get(job.labelName);
    jobResults.push({
      ...job,
      ids: [...allIds],
      labelId,
    });

    if (allIds.size > 0) {
      console.log(`  ${job.description.padEnd(50)} ${allIds.size} emails`);
    }
  }

  const totalFound = jobResults.reduce((sum, j) => sum + j.ids.length, 0);

  if (totalFound === 0) {
    console.log("\n  No emails found matching your rules.");
    return;
  }

  console.log(`\n  Total tag operations: ${totalFound}`);

  // Step 5: Preview or Apply
  if (!applyMode) {
    console.log(`\n[5/5] Preview (oldest ${previewCount} per label):`);

    for (const job of jobResults) {
      if (job.ids.length === 0) continue;

      const preview = await fetchPreviewMetadata(
        gmail,
        job.ids,
        previewCount
      );

      console.log(
        `\n  -- ${job.description} (${job.ids.length} total) --`
      );

      for (let i = 0; i < preview.length; i++) {
        const e = preview[i];
        const date = new Date(e.internalDate).toISOString().slice(0, 10);
        const from = truncate(e.from, 30);
        const subject = truncate(e.subject, 38);
        console.log(
          `  ${String(i + 1).padStart(3)}  ${date}  ${from}  ${subject}`
        );
      }
    }

    console.log("\n" + "-".repeat(55));
    console.log(`  Total tag operations: ${totalFound}`);
    console.log(`  Batch size per label: ${batchSize}`);
    console.log(`\n  Run \`npm run tag:apply\` to label these emails.`);
    console.log("");
  } else {
    // Apply mode
    const actionWord = archiveMode ? "Labeling + archiving" : "Labeling";
    console.log(`\n[5/5] ${actionWord}...`);

    let totalLabeled = 0;
    const effectiveBatchSize = allMode ? Infinity : batchSize;

    for (const job of jobResults) {
      if (job.ids.length === 0) continue;

      const toLabel = allMode ? job.ids : job.ids.slice(0, effectiveBatchSize);

      // Process in chunks of 1000 (Gmail API limit per batchModify call)
      await batchLabelAndArchive(gmail, toLabel, job.labelId, archiveMode);
      totalLabeled += toLabel.length;

      // Mark senders as tagged/archived in DB
      for (const addr of job.addresses) {
        try {
          markSenderTagged(addr);
          if (archiveMode) markSenderArchived(addr);
        } catch {
          // Sender may not be in DB (e.g., from manual rules.yaml entry) — skip
        }
      }

      const archiveNote = archiveMode ? " + archived" : "";
      console.log(
        `  ${job.description.padEnd(50)} labeled${archiveNote} ${toLabel.length}/${job.ids.length}`
      );
    }

    console.log("\n" + "-".repeat(55));
    console.log(`  Labeled ${totalLabeled} emails total.`);
    if (archiveMode) {
      console.log("  All labeled emails have been archived (removed from inbox).");
    }
    console.log(`  Check your labels in Gmail to review.`);
    console.log("");
  }

  closeDb();
}

main().catch((err) => {
  console.error("\nFatal error:", err.message);
  console.error(err.stack);
  closeDb();
  process.exit(1);
});
