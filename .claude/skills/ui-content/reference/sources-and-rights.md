# Sources and rights

Preserve source files, source URLs/hashes, derivative operations, intended
roles and review status. Keep owned masters separate from served derivatives.
An image already visible online is not evidence of an open-source licence.
Record the owner's authority to reuse or selectively redraw assets. Generated
illustrations need their prompt, reference inputs, output and review state.

Every served asset needs a rights record **per file** in
`apps/web/clinic-assets.manifest.json`: the 2026-08-02 confirmation covers
only what was listed then, and each later batch is listed by file in
`additionalLicences` with origin, basis, who confirmed and when. Ask the owner
before adding an image whose basis is unknown; do not extend an older
confirmation to new files. AI-generated images also carry an open item to check
the tool's commercial terms before launch.

All medical statements, comparisons, numbers, instruments, effects,
eligibility, treatment sequences, advantages/disadvantages and postoperative
care need a traceable source plus a review state. A source on the old official
website does not establish medical approval for the redesign. Retain uncertain
material as pending clinic review; do not complete it by guessing or turn a
comparison symbol into a stronger medical assertion.

Keep meaningful information in native HTML. Give complex images a short
description plus readable equivalent/long-description content. Transcribe
comparison/type labels from the identified source, rather than inferring them
from an attractive diagram. Record ambiguities for clinical review.

Maps and other third-party embeds default to something self-hosted. The
homepage map is drawn from OpenStreetMap data (a Produced Work under ODbL): the
page itself shows '地圖資料 © OpenStreetMap 貢獻者' linked to
https://www.openstreetmap.org/copyright, because a cropped image can lose its
own credit. A live Google map is click-to-load only (owner decision
2026-10-12): no request to Google before the click, one exact origin added to
the clinic CSP in `apps/web/csp-policy.mjs`, and `security-headers.test.ts`
proving no other surface gained it.
