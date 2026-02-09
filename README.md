# Gmail Manager

A local CLI tool that scans your Gmail, classifies senders using AI, and organizes your inbox with labels and archiving. Never deletes emails.

## How It Works

1. **Scan** your Gmail for unique senders
2. **Classify** each sender into a label using a 3-layer system:
   - Pattern matching (zero cost, instant)
   - Gemini Flash batch classification (cheap, fast)
   - Gemini Pro escalation for borderline cases (accurate)
3. **Label + Archive** emails by sender, removing them from your inbox
4. **Repeat** incrementally as new emails arrive

All classifications are stored in a local SQLite database. A `rules.yaml` file is generated as the human-readable policy layer -- you can edit it to override any classification.

## Prerequisites

- **Node.js** 18+
- A **Google Cloud** project with the Gmail API enabled
- A **Gemini API key** from [Google AI Studio](https://aistudio.google.com/apikey)

## Setup

### 1. Clone and install

```bash
git clone https://github.com/youruser/gmail-manager.git
cd gmail-manager
npm install
```

### 2. Google Cloud credentials

You need OAuth2 credentials for the Gmail API:

1. Go to the [Google Cloud Console](https://console.cloud.google.com/)
2. Create a project (or use an existing one)
3. Enable the **Gmail API**
4. Go to **Credentials** > **Create Credentials** > **OAuth client ID**
5. Application type: **Desktop app**
6. Download the JSON file
7. Save it as `credentials.json` in the project root

See `sample/credentials.json` for the expected format.

### 3. Gemini API key

1. Get an API key from [Google AI Studio](https://aistudio.google.com/apikey)
2. Create a `.env` file in the project root:

```bash
cp sample/example.env .env
```

3. Replace the placeholder with your real key:

```
GEMINI_API_KEY=your_actual_key_here
```

### 4. Private notes (optional)

Create a `PRIVATE.md` for personal context (gitignored):

```bash
cp sample/PRIVATE.md PRIVATE.md
```

Edit it with your email, domain, and Google Cloud project details. This keeps personal info out of the repo while staying accessible to you and any AI agents working on the codebase.

### 5. First run

```bash
npm run scan
```

This will:
- Open your browser for Gmail OAuth consent (one-time, grants `gmail.modify` scope)
- Save the auth token to `token.json` (auto-refreshes)
- Scan 10,000 emails, classify senders, and generate `rules.yaml`

## Usage

### Quick start (full pipeline)

```bash
# Scan, classify, evaluate borderline senders, then label + archive everything
npm run auto
```

### Step by step

```bash
# 1. Scan and classify senders
npm run scan                # Full scan (10,000 emails)
npm run scan:incremental    # Only new emails since last scan

# 2. Review rules.yaml
#    - Move senders between labels if needed
#    - Check the needs_review section

# 3. Tag and archive
npm run tag                 # Dry-run preview
npm run tag:apply           # Label emails (no archive)
npm run tag:all:archive     # Label + archive all matching emails
```

### Inbox zero

```bash
npm run inbox               # Dry-run: scan inbox, classify unknowns, show report
npm run inbox -- --apply    # Apply: classify + label + archive all inbox emails
```

The inbox command is standalone -- it discovers senders that the broad scan missed and uses Gemini Pro escalation to resolve confidence before archiving.

### Other commands

```bash
npm run evaluate            # Re-evaluate medium/low confidence senders with Gemini Pro
npm run stats               # Dashboard: senders, labels, confidence distribution
npm run undo -- LabelName   # Remove a label from all its emails
```

## Label Taxonomy

| Label | What goes here |
|-------|----------------|
| **Culture** | Philosophy, politics, religion, podcasts, news commentary |
| **Tech** | Developer tools, programming, software, AI/ML, GitHub |
| **Shopping** | Retail, deals, e-commerce, product promotions |
| **Social** | LinkedIn, Nextdoor, Discord, Reddit, YouTube notifications |
| **Codeable** | Freelance platform (with /New and /Actionable sublabels) |
| **Receipts** | Payment confirmations, invoices, billing statements |
| **Transactional** | Password resets, shipping updates, account alerts, 2FA |
| **Personal** | Real human correspondence |
| **#To_Delete_Review** | Suspected spam/junk (reviewed before any action) |

Labels are customizable -- edit `rules.yaml` or add new ones. The classifier adapts to whatever labels exist.

## Configuration

Settings live in the `settings:` section of `rules.yaml` (generated on first scan):

```yaml
settings:
  scan_limit: 10000              # Total message IDs to fetch per scan
  scan_sample_rate: 5            # Sample every Nth email for metadata
  confidence_threshold: 0.85     # Auto-add to labels above this
  review_threshold: 0.70         # Flag for review between this and confidence_threshold
  max_senders_per_batch: 75      # Max senders per Gemini API call
  domain_pattern_min_senders: 3  # Min senders to infer a domain pattern
```

## Project Structure

```
gmail-manager/
  src/               Source code (see Architecture below)
  sample/            Example config files for setup
    credentials.json   OAuth client secret template
    example.env        Gemini API key template
    PRIVATE.md         Personal notes template
  AGENTS.md          Project context for AI coding agents
  TODO.md            Living task list and roadmap
  package.json       Dependencies and npm scripts

  # Generated at runtime (gitignored)
  .env               Your Gemini API key
  credentials.json   Your OAuth client secret
  token.json         Gmail auth token (auto-refreshed)
  gmail-manager.db   SQLite database
  rules.yaml         Sender classifications + settings
  PRIVATE.md         Your personal notes
```

## Architecture

```
src/
  auth.js          OAuth2 with Gmail API
  db.js            SQLite schema, CRUD, migrations
  patterns.js      Zero-token deterministic pattern matching
  classifier.js    Gemini AI (Flash + Pro), batch + single-sender modes
  scan.js          10-step scan pipeline with incremental mode
  inbox.js         Inbox zero: 3-layer classify + archive
  tag.js           Label creation, batch label + archive
  evaluate.js      Deep re-evaluation with Gemini Pro
  auto.js          Automation orchestrator
  stats.js         Stats dashboard
  undo.js          Label removal utility
```

### Database

SQLite (`gmail-manager.db`) with 5 tables:

- **senders** -- address, label, confidence, method, reasoning
- **samples** -- up to 5 email subjects per sender
- **classification_log** -- audit trail of all label changes
- **domain_patterns** -- learned domain-to-label mappings
- **scan_metadata** -- scan state persistence

### Classification confidence

- **>= 0.85** -- high confidence, auto-added to `rules.yaml` labels
- **0.70 - 0.84** -- medium, flagged in `needs_review` section
- **< 0.70** -- low, not added to `rules.yaml`, needs manual review

Manual edits in `rules.yaml` always win (`confidence: 1.0, method: manual`).

## Safety

- **Never deletes emails** -- only labels and archives (removes from inbox)
- **Dry-run by default** -- `tag` and `inbox` commands preview before acting
- **Confidence gates** -- won't auto-archive senders below threshold without escalation
- **Undo available** -- `npm run undo -- LabelName` strips a label from all emails
- **Idempotent** -- re-running any command is always safe

## License

ISC
