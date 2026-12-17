---
name: "ui-art"
description: "Review or direct the art and layout of the booking page, staff workbench and calendar review, phone first, against docs/design/art-layout-standard.md - hierarchy, Traditional Chinese typography, spacing, colour roles and themes, cross-surface component consistency, iconography, density, craft, breakpoints, sticky regions, touch reach, safe areas, virtual keyboard, landscape, scroll containers and text zoom - and brief or accept the clinic official site against docs/design/official-site-standard.md. Every criterion gets PASS, PARTIAL or FAIL with measured or screenshot evidence and a P1-P3 severity; never a single score. Use ui-check for gates, ui-content for wording and medical-advertising copy, ui-motion for motion. When asked to review how a Phase-1 surface looks or is laid out, to check a UI change on phones, to set visual direction for a change under apps/web, or to accept official-site work from the vendor."
metadata:
  generated: "true"
  generator: "scripts/generate-agent-skills.mjs"
  source: ".claude/skills/ui-art/SKILL.md"
---
# Art and layout review, phone first

## 1. What this skill is

The standards live in [`docs/design/art-layout-standard.md`](../../../docs/design/art-layout-standard.md)
(booking page, staff workbench, calendar review) and
[`docs/design/official-site-standard.md`](../../../docs/design/official-site-standard.md)
(official site). This skill is only the procedure for applying them. The rules
R-1 to R-26 in [`ui-ux-rules.md`](../../../docs/design/ui-ux-rules.md) still
win on any conflict; nothing here relaxes them.

## 2. Before you look

Write the brief first: who uses the surface, on what device, and the core task
(standard section 1). Record the commit, port, theme and data set. Confirm the
data is synthetic.

## 3. Run the matrix, phones first

Use the viewport cells and tiers of standard 4.1, the state list of 4.3 and
the extreme data of 4.4. Browsers are heavy: queue them as the machine rules
require, one at a time.

## 4. Measure, then judge

`AUTO` criteria use the snippets in
[`reference/measurements.md`](../../../.claude/skills/ui-art/reference/measurements.md). `JUDGE` criteria must
be tied to the anchor the standard names. Look at every screenshot before you
trust the number beside it. Device items you did not do are `NOT_RUN`.

## 5. Report

Use the finding fields of standard 3.5. Phones before desktop. For a known item,
write the re-check result rather than a new finding. Surface verdicts follow
3.4. Never give a single score.

## 6. Directing a change

Start from the direction the owner chose (standard section 14.1). Read it before
proposing a look, and do not reopen it on a reviewer's suggestion alone; the host
choices in 14.2 may change as that section says. Check the decision register for
recorded product decisions too.

Before changing a screen, name the criteria the change will touch. For a new
layout or visual direction only, also list every operation and state the shipped
code has, and offer choices as clickable variants on the real screen with long
synthetic data; recommend one and remove the others once one is picked. A small
fix needs neither.

After the change, re-measure the affected cells, including each text against
its own box. When the change adds or moves an action, follow it past the click as
standard 14.3 describes, and report a gap as a gap.

## 7. Official site

Accept vendor work with the acceptance list of the official-site standard.
Any failure in its medical-advertising section is P1. This is not legal advice.

## 8. Boundaries

This skill does not authorise deployment, does not edit frozen files
(`apps/web/public/clinic-site.css`) and does not change the rules book. Gates
belong to [ui-check](../ui-check/SKILL.md), wording and medical-advertising
copy to [ui-content](../ui-content/SKILL.md), motion to
[ui-motion](../ui-motion/SKILL.md).
