import { getDomainPattern } from "./db.js";

// ─── Prefix Heuristics ──────────────────────────────────────────────────────
// Maps email local-part prefixes to likely labels.
// These fire at lower confidence (0.60-0.75) since they're heuristic guesses.

const PREFIX_RULES = [
  // Shopping / marketing
  { pattern: /^(shop|deals|offers|promo|sales|marketing|store)@/i, label: "Shopping", confidence: 0.70 },
  { pattern: /^(hello|hi|hey)@.*\.(shop|store|com)$/i, label: "Shopping", confidence: 0.55 },

  // Receipts / billing
  { pattern: /^(receipt|receipts|billing|invoice|payments?|orders?)[@-]/i, label: "Receipts", confidence: 0.75 },
  { pattern: /^payments?-noreply@/i, label: "Receipts", confidence: 0.75 },

  // Transactional / system
  { pattern: /^(noreply|no-reply|donotreply|do-not-reply)@/i, label: "Transactional", confidence: 0.55 },
  { pattern: /^(support|help|info|team|admin|system|security|verify|confirm|account|workspace)[-@]/i, label: "Transactional", confidence: 0.50 },
  { pattern: /^(alert|alerts|notification|notifications)@/i, label: "Transactional", confidence: 0.55 },

  // Social
  { pattern: /^(invitations?|messaging|connections?|network|jobs?-?(?:alerts|listings))[-@]/i, label: "Social", confidence: 0.65 },

  // Newsletters — generic prefix patterns (low confidence, needs Gemini to pick Culture vs Tech)
  { pattern: /^(newsletter|digest|update|updates|weekly|daily|editors?)[-@]/i, label: null, confidence: 0, _hint: "newsletter" },
];

// ─── Domain Keyword Heuristics ───────────────────────────────────────────────
// Subdomains / domain patterns that hint at automated senders

const DOMAIN_HINTS = [
  // Marketing subdomains
  { pattern: /^(e|email|mail|news|promo|marketing|campaigns?)\./i, type: "automated", confidence_boost: 0.05 },
  // Transactional subdomains
  { pattern: /^(notification|alert|noreply|accounts?|services?)\./i, type: "transactional", confidence_boost: 0.10 },
];

// ─── Main Pattern Matcher ────────────────────────────────────────────────────

/**
 * Attempts to classify a sender using zero-token deterministic patterns.
 *
 * Layer 1: Check domain_patterns table (learned patterns from 3+ senders)
 * Layer 2: Prefix heuristics on the email local part
 *
 * @param {string} address - email address
 * @returns {{ label: string, confidence: number, method: string, reasoning: string } | null}
 */
export function matchPattern(address) {
  const lower = address.toLowerCase();
  const [prefix, domain] = lower.split("@");
  if (!prefix || !domain) return null;

  // ── Layer 1: Domain patterns (from DB) ─────────────────────────────────
  // These are high-confidence because they're inferred from 3+ classified senders
  const domainPattern = getDomainPattern(domain);
  if (domainPattern) {
    return {
      label: domainPattern.label,
      confidence: domainPattern.confidence,
      method: "domain_pattern",
      reasoning: `Domain ${domain} pattern → ${domainPattern.label} (source: ${domainPattern.source})`,
    };
  }

  // Also check parent domain if this is a subdomain (e.g., email.chipotle.com → chipotle.com)
  const domainParts = domain.split(".");
  if (domainParts.length > 2) {
    const parentDomain = domainParts.slice(-2).join(".");
    const parentPattern = getDomainPattern(parentDomain);
    if (parentPattern) {
      // Slightly lower confidence for subdomain match
      return {
        label: parentPattern.label,
        confidence: Math.max(parentPattern.confidence - 0.05, 0.50),
        method: "domain_pattern",
        reasoning: `Parent domain ${parentDomain} pattern → ${parentPattern.label} (subdomain: ${domain})`,
      };
    }
  }

  // ── Layer 2: Prefix heuristics ─────────────────────────────────────────
  for (const rule of PREFIX_RULES) {
    if (rule.pattern.test(lower)) {
      if (rule.label === null) {
        // Newsletter hint — we know it's automated but can't determine the label
        // Return null so it goes to Gemini, but the scan pipeline can note the hint
        return null;
      }

      let confidence = rule.confidence;

      // Boost confidence if the domain also looks automated
      for (const hint of DOMAIN_HINTS) {
        const subdomain = domain.split(".").slice(0, -2).join(".");
        if (subdomain && hint.pattern.test(subdomain)) {
          confidence = Math.min(confidence + hint.confidence_boost, 0.85);
          break;
        }
      }

      return {
        label: rule.label,
        confidence,
        method: "pattern",
        reasoning: `Prefix heuristic: ${prefix}@ → ${rule.label}`,
      };
    }
  }

  return null;
}

/**
 * Batch-match multiple addresses. Returns a Map of address → result.
 * Addresses that don't match any pattern are omitted from the map.
 *
 * @param {string[]} addresses
 * @returns {Map<string, { label: string, confidence: number, method: string, reasoning: string }>}
 */
export function matchPatternsBatch(addresses) {
  const results = new Map();
  for (const addr of addresses) {
    const match = matchPattern(addr);
    if (match) {
      results.set(addr, match);
    }
  }
  return results;
}
