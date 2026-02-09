import { GoogleGenerativeAI } from "@google/generative-ai";

const LABEL_DESCRIPTIONS = {
  Culture:
    "Editorial content, philosophy, politics, religion, podcasts, news commentary, intellectual discourse, Substack newsletters with cultural/political/philosophical focus",
  Tech: "Developer tools, programming newsletters, software updates, coding resources, tech products, AI/ML tools, GitHub notifications",
  Shopping:
    "Product promotions, deals, retail marketing, e-commerce, product recommendations, store newsletters",
  Social:
    "Social media notifications, connection requests, social platform digests, messaging alerts (LinkedIn, Facebook, etc.)",
  Codeable:
    "Freelance platform notifications, task alerts, project updates from Codeable",
  Receipts:
    "Payment confirmations, invoices, billing statements, subscription payments, order receipts",
  Transactional:
    "Account verification, security alerts, service notifications, password resets, shipping updates, 2FA codes, account activity",
  Personal:
    "Real human correspondence, direct messages, personal tone, replies in a conversation thread",
  "#To_Delete_Review":
    "Genuine spam, unwanted marketing with zero value, junk mail, promotional ads the user never signed up for",
};

let model = null;
let activeLabels = [];
let currentModelName = "gemini-2.0-flash";

export const MODELS = {
  flash: "gemini-2.5-flash",
  pro: "gemini-2.5-pro",
  thinking: "gemini-2.5-flash",
};

export function initClassifier(apiKey, labelNames, modelName) {
  const genAI = new GoogleGenerativeAI(apiKey);

  activeLabels = labelNames || Object.keys(LABEL_DESCRIPTIONS);
  currentModelName = modelName || MODELS.flash;

  model = genAI.getGenerativeModel({
    model: currentModelName,
    generationConfig: {
      responseMimeType: "application/json",
    },
  });
}

export function getModelName() {
  return currentModelName;
}

function buildBatchSystemPrompt() {
  const topLevelLabels = activeLabels.filter((l) => !l.includes("/"));

  const labelList = topLevelLabels
    .map((l) => {
      const desc = LABEL_DESCRIPTIONS[l] || "User-defined category";
      return `- ${l}: ${desc}`;
    })
    .join("\n");

  return `You are an email classifier. You will receive a batch of senders with sample email subjects.
For EACH sender, classify them into the best label.

Available labels:
${labelList}

Rules:
- Only use #To_Delete_Review for genuinely unwanted junk mail with zero value
- When in doubt between Personal and any other category, lean toward Personal (safer)
- Marketing subdomains (email., e., mail., news.) suggest non-personal automated senders
- Prefixes like noreply@, no-reply@, deals@, shop@, team@ suggest automated senders
- A real person's name as the local part with personal tone suggests Personal
- If ALL samples for a sender look the same type, confidence should be high (0.85+)
- Newsletters with cultural, philosophical, political, or religious content go to Culture, not #To_Delete_Review
- Developer-focused content goes to Tech
- Product deals and retail marketing go to Shopping
- Platform notifications from social networks (LinkedIn, Facebook, Twitter/X) go to Social
- Payment confirmations and invoices go to Receipts
- System emails (password reset, verification, shipping) go to Transactional
- If you cannot confidently classify a sender, set label to "#To_Delete_Review" with low confidence (< 0.5)

Respond with a JSON array. Each element must have:
- "address": the exact sender email address
- "label": one of the available labels
- "confidence": 0.0 to 1.0
- "reasoning": one sentence explaining why`;
}

function buildSingleSystemPrompt() {
  const topLevelLabels = activeLabels.filter((l) => !l.includes("/"));

  const labelList = topLevelLabels
    .map((l) => {
      const desc = LABEL_DESCRIPTIONS[l] || "User-defined category";
      return `- ${l}: ${desc}`;
    })
    .join("\n");

  return `You are an email classifier. Given email samples from a single sender, suggest which label best fits.

Available labels:
${labelList}

Rules:
- Only use #To_Delete_Review for genuinely unwanted junk mail with zero value
- When in doubt between Personal and any other category, lean toward Personal (safer)
- Marketing subdomains (email., e., mail., news.) suggest non-personal automated senders
- Prefixes like noreply@, no-reply@, deals@, shop@, team@ suggest automated senders
- A real person's name as the local part with personal tone suggests Personal
- If ALL samples look the same type, confidence should be high (0.85+)
- Newsletters with cultural, philosophical, political, or religious content go to Culture, not #To_Delete_Review
- Developer-focused content goes to Tech
- Product deals and retail marketing go to Shopping

Respond with a JSON object:
- "label": one of the available labels
- "confidence": 0.0 to 1.0
- "reasoning": one sentence explaining why
- "match_subject" (optional): if the sender sends different types of emails, suggest a subject keyword pattern for routing`;
}

// ─── Retry Logic ─────────────────────────────────────────────────────────────

const MAX_RETRIES = 3;

function parseRetryDelay(errorMessage) {
  const match = errorMessage.match(/retryDelay[":\s]+(\d+)s/);
  if (match) return parseInt(match[1], 10) * 1000;

  const match2 = errorMessage.match(/retry in (\d+(?:\.\d+)?)s/i);
  if (match2) return Math.ceil(parseFloat(match2[1])) * 1000;

  return null;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Batch Classification ────────────────────────────────────────────────────

/**
 * Classify multiple senders in a single Gemini call.
 *
 * @param {Array<{ address: string, samples: Array<{ subject: string, snippet?: string }> }>} senders
 *   Each sender has an address and an array of sample emails.
 * @returns {Promise<Array<{ address: string, label: string, confidence: number, reasoning: string }>>}
 */
export async function classifySendersBatch(senders) {
  if (!model) throw new Error("Classifier not initialized. Call initClassifier() first.");
  if (senders.length === 0) return [];

  // If only 1 sender, use single-sender mode for better accuracy
  if (senders.length === 1) {
    const result = await classifySender(senders[0].address, senders[0].samples);
    if (!result) return [];
    return [{ address: senders[0].address, ...result }];
  }

  const systemPrompt = buildBatchSystemPrompt();

  // Build sender list with tiered samples:
  //   10+ emails in DB → show 3 subjects
  //   3-9 emails → show 2 subjects
  //   1-2 emails → show 1 subject
  const senderLines = senders.map((s, i) => {
    const sampleCount = s.totalEmails >= 10 ? 3 : s.totalEmails >= 3 ? 2 : 1;
    const selectedSamples = s.samples.slice(0, sampleCount);
    const subjects = selectedSamples
      .map((sample) => `"${sample.subject}"`)
      .join(", ");
    return `${i + 1}. ${s.address} (${s.totalEmails || "?"} emails) — Subjects: ${subjects}`;
  });

  const prompt = `${systemPrompt}

Classify these ${senders.length} senders:

${senderLines.join("\n")}`;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const result = await model.generateContent(prompt);
      const text = result.response.text();
      const parsed = JSON.parse(text);

      // Normalize: could be an array or { results: [...] }
      const results = Array.isArray(parsed) ? parsed : parsed.results || parsed.classifications || [];

      // Validate and normalize each result
      const validLabels = new Set(activeLabels.filter((l) => !l.includes("/")));
      const normalized = [];

      for (const r of results) {
        if (!r.address || !r.label) continue;
        normalized.push({
          address: r.address.toLowerCase(),
          label: validLabels.has(r.label) ? r.label : "#To_Delete_Review",
          confidence: Math.min(1, Math.max(0, r.confidence || 0)),
          reasoning: r.reasoning || "No reasoning provided",
        });
      }

      // Log any senders missed by Gemini (don't assign labels — preserve existing)
      const returnedAddresses = new Set(normalized.map((r) => r.address));
      const missed = senders.filter((s) => !returnedAddresses.has(s.address.toLowerCase()));
      if (missed.length > 0) {
        console.warn(`\n  Warning: Gemini missed ${missed.length} sender(s) in batch — skipping them (existing labels preserved)`);
      }

      return normalized;
    } catch (err) {
      const is429 = err.message && err.message.includes("429");
      const isRateLimit = is429 || (err.message && err.message.includes("quota"));

      if (isRateLimit && attempt < MAX_RETRIES - 1) {
        const delay = parseRetryDelay(err.message) || 60000;
        const delaySec = Math.ceil(delay / 1000);
        process.stdout.write(` [rate limited, waiting ${delaySec}s]`);
        await sleep(delay + 1000);
        continue;
      }

      if (attempt < MAX_RETRIES - 1) {
        // Generic retry for parse errors etc.
        console.warn(`  Batch attempt ${attempt + 1} failed: ${err.message.slice(0, 100)}`);
        await sleep(3000);
        continue;
      }

      // Final failure — return empty array so existing classifications are preserved
      console.error(`\n  Batch classification failed after ${MAX_RETRIES} attempts: ${err.message.slice(0, 150)}`);
      console.error(`  Skipping ${senders.length} senders (existing labels preserved).`);
      return [];
    }
  }
}

// ─── Single Sender Classification (kept for fallback / small batches) ────────

/**
 * Classify a single sender. Used as fallback and for the 1-sender case.
 *
 * @param {string} address
 * @param {Array<{ subject: string, snippet?: string }>} samples
 * @returns {Promise<{ label: string, confidence: number, reasoning: string, matchSubject?: string }>}
 */
export async function classifySender(address, samples) {
  if (!model) throw new Error("Classifier not initialized. Call initClassifier() first.");

  const sampleText = samples
    .map((s, i) => `${i + 1}. Subject: "${s.subject}"\n   Preview: "${s.snippet || ""}"`)
    .join("\n");

  const systemPrompt = buildSingleSystemPrompt();

  const prompt = `${systemPrompt}

Classify this sender: ${address}

Email samples:
${sampleText}`;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      const result = await model.generateContent(prompt);
      const text = result.response.text();
      const parsed = JSON.parse(text);

      return {
        label: parsed.label,
        confidence: Math.min(1, Math.max(0, parsed.confidence)),
        reasoning: parsed.reasoning,
        matchSubject: parsed.match_subject || null,
      };
    } catch (err) {
      const is429 = err.message && err.message.includes("429");
      const isRateLimit = is429 || (err.message && err.message.includes("quota"));

      if (isRateLimit && attempt < MAX_RETRIES - 1) {
        const delay = parseRetryDelay(err.message) || 60000;
        const delaySec = Math.ceil(delay / 1000);
        process.stdout.write(` [rate limited, waiting ${delaySec}s]`);
        await sleep(delay + 1000);
        continue;
      }

      if (attempt === MAX_RETRIES - 1) {
        console.error(`\n  Single classification failed for ${address}: ${err.message.slice(0, 100)}`);
        return null;
      }
    }
  }
}
