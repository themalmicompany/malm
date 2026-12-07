# Coverage Gaps

The pending queue. Candidates land here the moment a real design correction
happens; a human promotes or deletes them on review. Nothing here is binding.

Never write directly into `rules.md` from a task — write here first.

## Missing canonical content

- **Design tokens not transcribed.** `interface-quality.md` and
  `marketing-design.md` both reference `packages/design-system/styles` for
  the spacing scale, type scale, and semantic color table without naming the
  actual values. Extract and transcribe them, then delete this entry and the
  matching "Coverage gap" notes in both files.
- **No copy style guide.** `copy.md` holds only the rules that survive
  without a brand voice. A real voice doc would let the copy rules get
  specific.
- **No verified shipped patterns.** `patterns.md` is empty by design until
  Malm-HQ-authored components exist to point at.
- **Surface map is provisional.** `SKILL.md`'s surface table lists
  `apps/studio` as the product app; confirm its role and ports against
  `skills/architecture/SKILL.md`, which does not yet document it.

## Unverified design decisions

_(none yet — add design choices made in Shape mode that haven't shipped)_

## Candidate rules awaiting a second example

- **Narrow evaluation results omit secondary counts** — “we only need to show 94% in the narrow width”; user local run-history review, 2026-10-06. Keep scores visible, retain pass counts on wider screens; complements minimal context, candidate only.
- **Plain search stays borderless while focused** — “Why do we have the focus state here and where is my blinking cursor?” and “I still can see the ring around the input!”; user local directory review, 2026-10-06. Shared plain CommandInput; native caret indicates focus without a ring. Replaces the earlier proposed outside-ring interpretation, candidate only.
- **Evaluation table density includes width** — “Why the table is not rendering all the columns”, “shorten [evaluation run] down into another format”, “Decrease in size actually”; user local browser review, 2026-10-06. Directory and run history; preserve columns and horizontal scrolling while reducing date length, text and cell padding. Candidate only, complements the single-line requirement.
- **Evaluation cells show one line of content** — “all the cells should contain only ... one line” and “only need ... the product name instead of ... the company”; user correction, 2026-10-06. Directory and run history; complements minimal context, not a universal rule for every table.
- **Evaluation tables prioritize visible records over introduction height** — “remove the subtitle”, “always on one line”, borderless search and shorter shared rows; user browser review, 2026-10-06. Public directory and run history; consistent with minimal-context and token rules, not a universal row-height rule.
- Destructive CTA verb+noun convention — see `copy.md`.
- Empty-state copy pattern (what's missing + one primary action) — see
  `copy.md`.
- Never use a middle dot (`·`) to encode field context in a label; use the
  concise field name alone, such as `ARR` instead of `ARR · Currency` — review
  comment `c-5k2nwl`, 2026-08-23. Shared product UI and copy guidance; no
  contradiction found.

## Entry format

```
- **{one-line claim}** — raw artifact (quote, PR link, or session date).
  Which surface it belongs to. Whether it contradicts an existing rule/*.
```
