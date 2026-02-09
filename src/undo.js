import "dotenv/config";
import { authorize, getGmail } from "./auth.js";

// ─── Undo: Remove labels from all emails that have them ──────────────────────

async function findLabelId(gmail, labelName) {
  const res = await gmail.users.labels.list({ userId: "me" });
  const label = res.data.labels.find((l) => l.name === labelName);
  return label ? label.id : null;
}

async function getMessageIdsWithLabel(gmail, labelId) {
  const ids = [];
  let pageToken = undefined;

  do {
    const res = await gmail.users.messages.list({
      userId: "me",
      labelIds: [labelId],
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

async function removeLabelFromMessages(gmail, messageIds, labelId) {
  // batchModify supports up to 1000 IDs per call
  for (let i = 0; i < messageIds.length; i += 1000) {
    const batch = messageIds.slice(i, i + 1000);
    await gmail.users.messages.batchModify({
      userId: "me",
      requestBody: {
        ids: batch,
        removeLabelIds: [labelId],
      },
    });
  }
}

async function undoLabel(gmail, labelName) {
  const labelId = await findLabelId(gmail, labelName);
  if (!labelId) {
    console.log(`  Label "${labelName}" not found — skipping.`);
    return 0;
  }

  const ids = await getMessageIdsWithLabel(gmail, labelId);
  if (ids.length === 0) {
    console.log(`  Label "${labelName}" has no emails — skipping.`);
    return 0;
  }

  await removeLabelFromMessages(gmail, ids, labelId);
  console.log(`  Removed "${labelName}" from ${ids.length} emails.`);
  return ids.length;
}

async function main() {
  console.log("╔═══════════════════════════════════════════╗");
  console.log("║   Gmail Safe Cleanup — Undo Labels        ║");
  console.log("╚═══════════════════════════════════════════╝");

  console.log("\n[1/2] Authenticating...");
  const auth = await authorize();
  const gmail = getGmail(auth);

  const profile = await gmail.users.getProfile({ userId: "me" });
  console.log(`  Authenticated as: ${profile.data.emailAddress}`);

  const labelArgs = process.argv.slice(2);
  if (labelArgs.length === 0) {
    console.error("\n  Usage: npm run undo -- LabelName [LabelName2 ...]");
    console.error("  Example: npm run undo -- '#To_Delete_Review' Shopping");
    process.exit(1);
  }

  console.log(`\n[2/2] Removing labels from emails: ${labelArgs.join(", ")}...`);

  let total = 0;
  for (const label of labelArgs) {
    total += await undoLabel(gmail, label);
  }

  console.log(`\n  Done. Removed labels from ${total} emails total.`);
  console.log("  (Labels themselves still exist in Gmail — only removed from emails.)\n");
}

main().catch((err) => {
  console.error("\nFatal error:", err.message);
  process.exit(1);
});
