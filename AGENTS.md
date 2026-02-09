# AGENTS.md

> This file is for AI agents working in this codebase. Keep it and TODO.md updated after every significant change.

## Project: Gmail Manager

A local Gmail cleanup agent that scans, classifies, labels, and archives emails using the Gmail API and Gemini AI. See `PRIVATE.md` (gitignored) for user-specific details.

## Core Principles

1. **NEVER delete emails** — only label and archive
2. `rules.yaml` is the human-readable policy file — always keep it clean and well-structured
3. SQLite (`gmail-manager.db`) is the intelligence layer behind it
4. Token efficiency matters — pattern match first (zero cost), only send unknowns to Gemini
5. Confidence-based system:
   - `>= 0.85` — auto-add to rules.yaml labels
   - `0.70 - 0.84` — flag in `needs_review` section
   - `< 0.70` — needs manual review, not added to rules.yaml
6. User's manual edits in rules.yaml are sacred — `method: manual, confidence: 1.0` always wins

## File Conventions

- ES modules (`"type": "module"` in package.json)
- All source code lives in `src/`
- Credentials, tokens, DB, and scan results are gitignored
- Node.js, no TypeScript, no build step

## Key Files to Keep Updated

| File | Purpose | When to Update |
|------|---------|----------------|
| **AGENTS.md** | This file — project context for AI agents | When architecture or conventions change |
| **TODO.md** | Living task list with prioritized next steps | After every significant change or completed task |
| **rules.yaml** | Label taxonomy + sender assignments | Regenerated from DB after scans; also manually editable |

## Architecture

```
src/
  auth.js         — OAuth2 with Gmail API (gmail.modify scope, localhost:3000 redirect)
  db.js           — SQLite schema (5 tables), CRUD, migration from scan_results.json, sync from rules.yaml
  patterns.js     — Zero-token deterministic pattern matching (domain patterns + prefix heuristics)
  classifier.js   — Gemini AI: configurable model, batch mode (50-75 senders/call) + single-sender fallback
  scan.js         — 10-step pipeline with --incremental mode: init DB → fetch IDs → sample → aggregate → pattern match → Gemini → infer patterns → sync rules.yaml → report
  stats.js        — Stats dashboard: senders, labels, methods, confidence distribution, last scan info
  auto.js         — Automation orchestrator: scan:incremental → evaluate → tag:all:archive → report
  evaluate.js     — Deep re-evaluation: fetches more email samples for medium/low confidence senders
  tag.js          — Label creation, Gmail search by sender, batch label + archive (1000/call)
  inbox.js        — Inbox zero: scan inbox, classify unknowns (3-layer: pattern→Flash→Pro), archive
  undo.js         — Label removal utility
```

## Database Schema (SQLite, better-sqlite3)

- **senders** — address, domain, prefix, label, confidence, method, reasoning, tagged, archived
- **samples** — sender_address, subject, snippet, date (up to 5 per sender)
- **classification_log** — audit trail of label changes with old/new label, method, reason
- **domain_patterns** — learned domain → label mappings (inferred when 3+ senders from same domain share a label)
- **scan_metadata** — key/value store for scan state (last_scan_date, last_scan_emails, last_scan_mode)

## Label Taxonomy

| Label | Description |
|-------|-------------|
| Culture | Philosophy, politics, religion, podcasts, news commentary, intellectual discourse |
| Tech | Developer tools, programming, software, AI/ML, GitHub |
| Shopping | Retail, deals, e-commerce, product promotions |
| Social | LinkedIn, Nextdoor, Discord, Reddit, YouTube notifications |
| Codeable | Freelance platform (with /New and /Actionable sublabels routed by subject) |
| Receipts | Payment confirmations, invoices, billing statements |
| Transactional | Password resets, shipping updates, account alerts, 2FA |
| Personal | Real human correspondence |
| #To_Delete_Review | Genuine spam, unwanted junk (reviewed before any action) |

## npm Scripts

```
npm run scan              — Run the 10-step scan pipeline
npm run scan:incremental  — Incremental scan (only new emails since last scan)
npm run tag               — Dry-run preview of tagging
npm run tag:apply         — Label emails (no archive)
npm run tag:all           — Label all emails (no batch limit)
npm run tag:all:archive   — Label + archive all emails
npm run inbox             — Inbox zero dry-run (scan + classify + report)
npm run inbox -- --apply  — Inbox zero apply (classify + label + archive all inbox)
npm run auto              — Full automation: scan:incremental → evaluate → tag:all:archive → report
npm run evaluate          — Deep re-evaluation of medium/low confidence senders
npm run undo -- Label     — Remove a label from all its emails (requires label name arg)
npm run stats             — Stats dashboard
```

## Classification Pipeline (scan.js)

1. Init DB, migrate scan_results.json (first run only), sync rules.yaml manual edits
2. Authenticate via OAuth2
3. Fetch N message IDs from Gmail (default: 10,000)
4. Sample every Mth message for metadata (default: every 5th = 2,000 emails)
5. Aggregate senders, upsert into DB with sample subjects
6. **Layer 1:** Pattern matching — domain patterns from DB + prefix heuristics (zero tokens)
7. **Layer 2:** Batch Gemini classification — 50-75 senders per API call, tiered samples
8. Infer new domain patterns (conservative: 3+ senders from same domain)
9. Sync DB → rules.yaml (high confidence to labels, medium to needs_review)
10. Print stats report

## Settings (in rules.yaml)

```yaml
settings:
  scan_limit: 10000              # Total message IDs to fetch
  scan_sample_rate: 5            # Sample every Nth email for metadata
  confidence_threshold: 0.85     # Auto-add to labels above this
  review_threshold: 0.70         # Flag for review between this and confidence_threshold
  max_senders_per_batch: 75      # Max senders per Gemini API call
  domain_pattern_min_senders: 3  # Min senders to infer a domain pattern
  apply_batch_size: 50           # Emails per label in non-all mode
  dry_run_preview: 10            # Emails to show in dry-run preview
```

## Key Implementation Details

- **Address normalization:** `db.js` canonicalizes `noreply`/`no-reply`/`no_reply` and `donotreply`/`do-not-reply` variants to prevent duplicate sender entries. Both variants are kept in `rules.yaml` for Gmail search.
- **upsertSender returns status:** Returns `{ updated, labelChanged, oldLabel, resolvedAddress }` so callers can log only actual changes.
- **tag.js syncs to DB:** After labeling/archiving, marks senders as `tagged`/`archived` in the DB.

## Current State (last updated: 2026-02-09)

- 2,184 senders in DB, 100% classified (95.8% high confidence)
- 67 domain patterns inferred
- Inbox zero achieved: 619 inbox emails classified + archived
- 3-layer classification: pattern match → Gemini Flash → Gemini Pro escalation
- Tag run total: ~124,000 emails labeled + archived across 11 labels
- Git repo initialized
- Incremental scan mode, stats dashboard, and automation orchestrator added
- Deep evaluation: auto-promotes medium/low senders by fetching more email samples
- Safety hardening: Gemini failure fallback, dry-run safety, settings validation
- Legacy label migration complete: 77 → 58 Gmail labels
  - 11 empty labels deleted, 10 category-duplicate labels stripped
  - 30 context labels migrated to `External/` sublabels with AI classification
  - ~50,000 emails from old labels now tagged with tool labels

- Inbox zero command: `npm run inbox` for dry-run, `npm run inbox -- --apply` to execute
