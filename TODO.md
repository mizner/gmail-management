# Gmail Manager — Next Steps

## Where We Are (updated 2026-02-09)

- **2,184 senders** classified in SQLite — 100% classified, 95.8% high confidence
- **~124,000 emails** labeled + archived across 11 tool labels
- **Inbox zero** achieved — 619 emails classified and archived via `npm run inbox`
- Pipeline fully working: scan → pattern match → Gemini batch classify → rules.yaml → tag
- Legacy label migration complete: 77 → 58 Gmail labels
- No emails deleted. Ever.

---

## Done

- [x] Tag & archive all 428 senders (66,911 emails)
- [x] Manually classify all 35 low-confidence senders
- [x] Fix address normalization bug (noreply/no-reply duplicates)
- [x] Fix classification logging (only log actual label changes)
- [x] Merge 3 duplicate address pairs
- [x] Update tag.js to sync tagged/archived state to DB
- [x] Git init + first commit
- [x] Incremental scan mode (`npm run scan:incremental`)
- [x] Stats dashboard (`npm run stats`)
- [x] scan_metadata table in DB for persisting scan state
- [x] Safety hardening: Gemini failure fallback, dry-run safety, settings validation
- [x] Automation orchestrator (`npm run auto`)
- [x] Deep evaluation pipeline (`npm run evaluate`) — auto-promotes medium/low senders
- [x] Multi-model classification — gemini-2.5-flash bulk, gemini-2.5-pro for borderline
- [x] Label audit + migration (77 → 58 Gmail labels, one-off scripts removed)
- [x] Inbox zero command (`npm run inbox` / `npm run inbox -- --apply`)
  - 3-layer classification: pattern match → Gemini Flash → Gemini Pro escalation
  - Direct batchModify using inbox message IDs (no re-search)
  - 619 inbox emails classified + archived to 0

---

## Next Up

### 1. Set Up Crontab for `npm run auto`
Schedule daily automation: scan:incremental → evaluate → tag:all:archive → report.

### 2. Sender Allowlist
Add to rules.yaml:
```yaml
allowlist:
  - "*@yourdomain.com"    # Never archive your own domain
```
Pattern matching in `tag.js` to skip allowlisted senders.

### 3. Spot-Check Labels in Gmail
After migration, verify:
- **Personal** — now has 4,547 msgs (was 241), check that migrated emails fit
- **Transactional** — now has 33,084 msgs (was 18,003), verify quality
- **#To_Delete_Review** — check that migration fallback classifications are correct

---

## Longer-Term (Nice to Have)

### 4. Unsubscribe Detection
Surface unsubscribe URLs for senders in `#To_Delete_Review`.

### 5. Re-Classification on Manual Edit
When you move a sender in rules.yaml, re-evaluate similar senders from the same domain.

### 6. Web UI
Local web interface for reviewing senders, visual stats, one-click scan + tag.

---

## Architecture Notes

### Current File Structure
```
src/
  auth.js         — OAuth2 (stable)
  db.js           — SQLite layer with address normalization, scan_metadata (stable)
  patterns.js     — Zero-token pattern matching (stable)
  classifier.js   — Gemini batch + single classification, configurable model (stable)
  scan.js         — 10-step scan pipeline, supports --incremental (stable)
  stats.js        — Stats dashboard (stable)
  auto.js         — Automation orchestrator (stable)
  evaluate.js     — Deep re-evaluation with Gemini Pro (stable)
  tag.js          — Label + archive with DB state tracking (stable)
  inbox.js        — Inbox zero: 3-layer classify + archive (stable)
  undo.js         — Label removal (stable)
```
