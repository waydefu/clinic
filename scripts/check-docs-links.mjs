import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { glob } from 'node:fs/promises';
import { posix, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/markdown';

import { isDirectRun } from './direct-run.mjs';

// This project carries more governance documentation than code, and a stale
// cross-reference is as misleading as stale code. Two rules are enforced:
//   1. every relative markdown link resolves to a file that exists;
//   2. every document under docs/ is reachable from the canonical index, which
//      is two pages: what guides current work, and the history. A new document
//      cannot be added without registering it on one of them.
// It also keeps dated evidence and superseded material in their explicit
// sections of the history page, and rejects a short list of facts that are known
// to be obsolete.
//
// The rule evaluation below is pure and exported so it can be tested without a
// repository on disk. Only the I/O at the bottom touches the filesystem: a gate
// that cannot be exercised in isolation is a gate nobody can prove still works.

export const INDEX = 'docs/README.md';

export const HISTORY_INDEX = 'docs/HISTORY.md';

export const LIVE_REVIEW_EXCEPTION = 'docs/reviews/phase-1-approval-gate.md';

// `**/*.md` does not match a dot-directory, so the agent harness under
// `.claude/` needs its own pass. Its rules and skills link into `docs/` and
// `scripts/`; without this the harness is the one place in the repository where
// renaming a document breaks a reference and no gate notices.
export const MARKDOWN_GLOBS = ['**/*.md', '.claude/**/*.md', '.agents/**/*.md'];

// `.claude/worktrees/<name>/` is another session's checkout of this same
// repository, carrying a full second copy of `docs/`. Scanning it would report
// another agent's tree as findings against this one — the same false red that
// `.prettierignore` records for 2026-08-02, where all 16 violations came from a
// parallel checkout.
export function isScannedMarkdown(file) {
  if (file.includes('node_modules')) return false;
  if (file.startsWith('playwright-report/')) return false;
  if (file.startsWith('test-results/')) return false;
  if (file.includes('/.terraform/') || file.startsWith('.terraform/'))
    return false;
  if (file.startsWith('.claude/worktrees/')) return false;
  return true;
}

export const STALE_CLAIMS = [
  [
    'docs/architecture/web-quality-gates-2026-07-24.md',
    /目前沒有 git\s+remote/,
    'the repository now has a Git remote'
  ],
  [
    'docs/runbooks/synthetic-online-preview.md',
    /check-test-only-ui-v2\.mjs/,
    'the active UI guard is scripts/check-web-ui.mjs'
  ],
  [
    'docs/runbooks/synthetic-online-preview.md',
    /Cache-Control:\s*no-store/,
    'Firebase Hosting currently serves stable HTML with no-cache'
  ],
  [
    'scripts/build-web.mjs',
    /Cache-Control:\s*no-store/,
    'build comments must match the no-cache Hosting policy'
  ],
  [
    'docs/architecture/web-quality-gates-2026-07-24.md',
    /CSP 是 `script-src 'self'`，產物必須維持/,
    'CSP does not require a multi-file unbundled module graph'
  ],
  [
    'AGENTS.md',
    /Repository security posture — dated facts/,
    'dated security posture was relocated out of the boot kernel'
  ],
  [
    'AGENTS.md',
    /## Current commands/,
    'command cookbook belongs in README.md, not AGENTS.md'
  ],
  [
    'AGENTS.md',
    /every commit is a publication/,
    'publication safety is visibility-independent; see docs/state/conflicts.md'
  ],
  [
    'SECURITY.md',
    /Private Vulnerability Reporting is enabled/,
    'do not assert the remote PVR setting from a committed file'
  ],
  ['SECURITY.md', /mailto:/i, 'do not publish a personal security contact'],
  [
    'docs/roadmap.md',
    /已由 `DATA-R01\/02`、`ARC-R01` 補齊，PR #23/,
    'PR #23 did not close DATA-R01/02 or ARC-R01; those landed as T1-DATA-01 (#59), T1-DATA-02 (#60), T1-ARC-01 (#67)'
  ],
  [
    'docs/product/current-execution-and-approval-plan.md',
    /`DATA-R01`／`DATA-R02`／\s*`ARC-R01`／`WEB-P0-01\/02\/03` 不受此影響，仍各自待處理/,
    'DATA-R01/02 and ARC-R01 closed 2026-09-06 as T1-DATA-01 (#59), T1-DATA-02 (#60), T1-ARC-01 (#67); only WEB-P0 remains pending in that list'
  ],
  [
    'docs/architecture/firestore-local-baseline.md',
    /Until `DATA-R01` and `DATA-R02` pass/,
    'DATA-R01/02 closed 2026-09-06; keep the adapter unrouted, do not reopen the finding as current'
  ],
  [
    'docs/architecture/calendar-event-id.md',
    /仍有 `DATA-002` 缺口/,
    'DATA-R02 / T1-DATA-02 (#60) closed occurrence identity on 2026-09-06'
  ],
  [
    'docs/architecture/worker-runtime-and-reconciliation-plan-2026-07-24.md',
    /在 `ARC-R01` 完成[^。]*前不得多實例/,
    'ARC-R01 / T1-ARC-01 (#67) closed lease fencing on 2026-09-06; multi-instance cloud runners remain unauthorised'
  ],
  [
    'docs/product/phase-1-decision-register.md',
    /C2～C6 stay `not_granted`/,
    'PR #112 merged C1–C6 granted/completed on the isolated synthetic project; live machine status is stage-2-gate-status.json'
  ],
  [
    'docs/architecture/c0-engineering-recommendations.md',
    /C2～C6 仍 `not_granted`/,
    'PR #112 merged C1–C6 granted/completed; do not instruct agents to treat C2–C6 as not_granted'
  ],
  [
    'docs/roadmap.md',
    /C2～C6 仍 `not_granted`/,
    'PR #112 completed C1–C6 on isolated synthetic staging; live status is stage-2-gate-status.json'
  ],
  [
    'apps/api/README.md',
    /exposes only `GET \/v1\/health`|registers only the health controller/,
    'formal booking is unrouted; CAL-PILOT is a routed synthetic-only exception'
  ],
  [
    'apps/web/README.md',
    /目前只提供\s*`\/v1\/health`/,
    'do not describe the API as health-only; distinguish unrouted booking from CAL-PILOT'
  ],
  [
    'apps/api/unrouted-inventory.json',
    /只掛 \/v1\/health/,
    'unrouted inventory must not claim the API mounts only health'
  ],
  [
    '.cursor/environment.json',
    /Exposes only \/v1\/health/,
    'local API description must distinguish unrouted booking from CAL-PILOT'
  ],
  [
    'scripts/check-architecture.mjs',
    /只掛 \/v1\/health/,
    'architecture-gate comments must not claim the API mounts only health'
  ],
  [
    'docs/architecture/api-v1-contract.md',
    /only the health endpoint is routed|Only health is routed|\/v1\/health` remains the only route/,
    'contract nav must list health, CAL-PILOT, and IP-001 fail-closed booking; public production booking stays unrouted'
  ],
  [
    'docs/architecture/api-v1-contract.md',
    /Schedule publish[\s\S]{0,240}Unrouted Stage 0 schema/,
    'IP-001 fail-closed POST /v1/schedule/publish is routed; D-004 still blocks public production'
  ],
  [
    'docs/architecture/test-strategy.md',
    /只掛 `\/v1\/health`/,
    'no Cloud Functions is true; health-only API surface is not'
  ],
  [
    'docs/phase-0-local-development.md',
    /API skeleton with `GET \/v1\/health` only/,
    'Phase 0 history must not be restated as the current Stage 1 API surface'
  ],
  [
    'README.md',
    /still exposes only\s*`\/v1\/health`|The sole cloud exception is the recorded expiring static Hosting/,
    'README must distinguish unrouted booking, Hosting preview, and CAL-PILOT'
  ],
  [
    'AGENTS.md',
    /Calendar test projection before D-009\./,
    'Remain disabled must name production D-009/D-016 and the register CAL-PILOT exception'
  ],
  [
    'docs/phase-1-execution-plan.md',
    /The static Hosting preview is the sole recorded exception|no\s+Calendar connection exists/,
    'execution Canon must restate the register CAL-PILOT exception without expanding it'
  ],
  [
    'docs/product/current-execution-and-approval-plan.md',
    /真實病患、薪資、Calendar、社群訊息/,
    'current execution plan must not use an unqualified Calendar prohibition'
  ],
  [
    'docs/roadmap.md',
    /尚無 source-routed cloud backend、Authentication、\s*日曆連線/,
    'roadmap must not deny all Calendar connectivity; CAL-PILOT is a register exception'
  ],
  [
    'CONTRIBUTING.md',
    /是私有且唯一的專案權威來源/,
    'GC-001 retired Rule 1; waydefu/clinic is the public canonical record'
  ],
  [
    'AGENTS.md',
    /unretired Rule 1/,
    'GC-001 retired Rule 1; do not restate it as current'
  ],
  [
    'README.md',
    /This access-restricted repository remains/,
    'GC-001: the canonical repository remains public; do not describe it as access-restricted'
  ],
  [
    'docs/product/current-execution-and-approval-plan.md',
    /維持個人私有 repository/,
    'GC-001: canonical repo stays public on the personal account; org-transfer remains deferred'
  ]
];

// 現行規則 is a lookup page over a long decision register. A reader follows each
// rule back to its entry, so in this document a link that names a heading must
// land on one. Elsewhere only the file is checked.
export const CURRENT_RULES = 'docs/product/current-rules.md';
export const REGISTER = 'docs/product/phase-1-decision-register.md';
export const CONFIRM_COMMAND = 'node scripts/confirm-current-rules.mjs';
export const ANCHOR_CHECKED = [CURRENT_RULES];

// Reuse the existing pinned parser; this parses Markdown, never formats it.
// Rendered links count. Code examples, comments and unused definitions do not.
const parseMarkdown = (text) => parsers.markdown.parse(text);

function* markdownNodes(node) {
  yield node;
  for (const child of node.children ?? []) yield* markdownNodes(child);
}

function markdownLinks(tree) {
  const nodes = [...markdownNodes(tree)];
  const definitions = new Map();
  for (const node of nodes)
    if (node.type === 'definition' && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);

  const links = [];
  for (const node of nodes) {
    let destination;
    if (node.type === 'link' || node.type === 'image') destination = node.url;
    if (node.type === 'linkReference' || node.type === 'imageReference')
      destination = definitions.get(node.identifier);
    if (!destination || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(destination))
      continue;
    const [target, fragment] = destination.split('#');
    if (target)
      links.push({ target, fragment, offset: node.position.start.offset });
  }
  return links;
}

export function linksIn(text) {
  return markdownLinks(parseMarkdown(text)).map(({ target }) => target);
}

// Which register sections the page cites, and on which lines.
export function citedSections(page) {
  const cited = new Map();
  for (const { target, fragment, offset } of markdownLinks(
    parseMarkdown(page)
  )) {
    if (!fragment || resolveLink(CURRENT_RULES, target) !== REGISTER) continue;
    const anchor = decodeURIComponent(fragment);
    const line = page.slice(0, offset).split('\n').length;
    cited.set(anchor, (cited.get(anchor) ?? new Set()).add(line));
  }
  return cited;
}

function markdownText(node) {
  return node.value ?? node.children?.map(markdownText).join('') ?? '';
}

// The anchors GitHub gives a document's headings: lower case, punctuation
// dropped, spaces to hyphens, and -1, -2… for a repeated heading.
function anchoredHeadings(text) {
  const used = new Map();
  const headings = [];
  for (const node of markdownNodes(parseMarkdown(text))) {
    if (node.type !== 'heading') continue;
    const title = markdownText(node);
    const slug = title
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '')
      .replaceAll(' ', '-');
    const repeat = used.get(slug) ?? 0;
    used.set(slug, repeat + 1);
    headings.push({
      title,
      anchor: repeat === 0 ? slug : `${slug}-${repeat}`,
      depth: node.depth,
      line: node.position.start.line
    });
  }
  return headings;
}

export function headingAnchors(text) {
  return new Set(anchoredHeadings(text).map(({ anchor }) => anchor));
}

// The 現行規則 page is held to the decision register: a register section that
// changed after the page was last checked against it is a failure.
// The page records, in one HTML comment, which wording of each register section
// it was checked against: `<code> <anchor>`, one line per section, sorted by
// anchor. One line each, rather than one hash for the whole register, is what
// lets the gate name the sections and lets two branches that both edited the
// register merge without redoing each other's work.
const RECORD_START = '<!-- 登記簿核對紀錄';
const RECORD_END = '-->';
const RECORD_NOTE = `不要手改。每行是一個登記簿段落核對時的內容代碼；用 ${CONFIRM_COMMAND} 更新。`;

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const codeOf = (text) =>
  createHash('sha256').update(text).digest('hex').slice(0, 12);

// A section runs to the next heading of depth 1 to 3; deeper headings are part
// of it, and so is anything above the first heading. Line endings and trailing
// blanks are not content.
export function registerSections(register) {
  const lines = register.replace(/^\uFEFF/, '').split(/\r?\n/);
  const headings = anchoredHeadings(lines.join('\n')).filter(
    ({ depth }) => depth <= 3
  );
  return headings.map(({ title, anchor, line }, index) => {
    const body = lines
      .slice(
        index === 0 ? 0 : line - 1,
        (headings[index + 1]?.line ?? lines.length + 1) - 1
      )
      .map((text) => text.trimEnd())
      .join('\n')
      .trimEnd();
    return { title, anchor, line, code: codeOf(body) };
  });
}

// The page's one record, or undefined. `broken` is a record that lost its first
// or last line, or is there twice: rewriting that could eat part of the page.
function findRecord(page) {
  const start = page.indexOf(RECORD_START);
  if (start === -1)
    return page.includes(RECORD_NOTE) ? { broken: true } : undefined;
  const end = page.indexOf(RECORD_END, start);
  if (end === -1 || page.includes(RECORD_START, start + 1))
    return { broken: true };
  return { start, end: end + RECORD_END.length };
}

const BROKEN_RECORD =
  '「登記簿核對紀錄」的開頭或結尾不見了，或有兩份；先從主分支還原那一段';

/**
 * Compare the page's record with the register.
 * @returns `pending`: sections to read again, each `新增`, `改過` or `不見了`;
 *   `problems`: what is wrong with the record itself; `recorded`: the entries
 *   that still hold; `entries`: every code found for each section.
 */
export function compareCurrentRules(register, page) {
  const problems = [];
  const entries = new Map();
  const record = findRecord(page);
  if (!record) problems.push('頁面找不到「登記簿核對紀錄」');
  else if (record.broken) problems.push(BROKEN_RECORD);
  else {
    const firstLine = page.slice(0, record.start).split('\n').length;
    const block = page.slice(record.start, record.end).split(/\r?\n/);
    for (const [index, line] of block.slice(1, -1).entries()) {
      if (line === RECORD_NOTE || line.trim() === '') continue;
      const entry = /^([0-9a-f]{12}) (\S+)$/.exec(line);
      if (!entry) {
        problems.push(
          `核對紀錄第 ${firstLine + index + 1} 行看不懂（可能是合併衝突留下的標記）`
        );
        continue;
      }
      const [, code, anchor] = entry;
      entries.set(anchor, [...(entries.get(anchor) ?? []), code]);
    }
  }

  const pending = [];
  const recorded = new Map();
  const present = new Set();
  for (const section of registerSections(register)) {
    if (section.anchor === '' || present.has(section.anchor))
      problems.push(
        `登記簿第 ${section.line} 行的標題和別的標題分不開，請換一個標題`
      );
    present.add(section.anchor);
    const codes = entries.get(section.anchor);
    // Keeping both sides of a merge leaves two lines for one section. One of
    // them being the present wording is enough: that side did read it. The
    // other must still go, or undoing the change later would pass unread.
    if (codes?.includes(section.code)) {
      recorded.set(section.anchor, section.code);
      if (codes.length > 1)
        problems.push(`核對紀錄裡同一段有兩行：${section.title}`);
    } else pending.push({ ...section, change: codes ? '改過' : '新增' });
  }
  for (const [anchor, codes] of entries)
    if (!present.has(anchor))
      pending.push({
        title: anchor,
        anchor,
        code: codeOf(`${anchor}\n${codes.join('\n')}`),
        change: '不見了'
      });
  return { pending, problems, recorded, entries };
}

export function renderRecord(recorded) {
  return [
    RECORD_START,
    RECORD_NOTE,
    ...[...recorded]
      .sort(([a], [b]) => byCodeUnit(a, b))
      .flatMap(([anchor, codes]) =>
        [codes].flat().map((code) => `${code} ${anchor}`)
      ),
    RECORD_END
  ].join('\n');
}

export function withRecord(page, recorded) {
  const found = findRecord(page);
  if (found?.broken) throw new Error(BROKEN_RECORD);
  const record = renderRecord(recorded);
  if (!found) return `${page.trimEnd()}\n\n${record}\n`;
  return page.slice(0, found.start) + record + page.slice(found.end);
}

export const describeSection = ({ change, title, line }) =>
  `${change}：${title}${line === undefined ? '' : `（登記簿第 ${line} 行）`}`;

function reviewCurrentRules(documents) {
  const register = documents.get(REGISTER);
  if (register === undefined) return [];
  const page = documents.get(CURRENT_RULES);
  if (page === undefined)
    return [`有決策登記簿，卻沒有現行規則頁：${CURRENT_RULES}`];
  const { pending, problems } = compareCurrentRules(register, page);
  if (pending.length === 0 && problems.length === 0) return [];
  return [
    [
      `登記簿改了，現行規則頁還沒跟著確認（${CURRENT_RULES}）`,
      ...[...problems, ...pending.map(describeSection)].map(
        (detail) => `    ${detail}`
      ),
      `  怎麼處理：跑 ${CONFIRM_COMMAND}，它會列出要看的段落與下一步。`,
      '  合併衝突：核對紀錄兩邊的行都留下、只刪衝突標記，再跑同一條指令。'
    ].join('\n')
  ];
}

function sectionRange(tree, heading) {
  const headings = tree.children.filter((node) => node.type === 'heading');
  const start = headings.findIndex(
    (node) => node.depth === 2 && markdownText(node) === heading
  );
  if (start === -1) return undefined;
  const next = headings.slice(start + 1).find((node) => node.depth <= 2);
  return {
    start: headings[start].position.end.offset,
    end: next?.position.start.offset ?? tree.position.end.offset
  };
}

export function sectionText(markdown, heading) {
  const range = sectionRange(parseMarkdown(markdown), heading);
  if (!range) return '';
  return markdown.slice(range.start, range.end).replace(/^\r?\n/, '');
}

// Resolve a link the way a reader would: relative to the file it appears in,
// then expressed back as a repository-relative path with forward slashes.
export function resolveLink(fromFile, target) {
  return posix.normalize(
    posix.join(posix.dirname(fromFile), decodeURIComponent(target))
  );
}

/**
 * @param documents Map of repository-relative markdown path to its text.
 *   Must include both index pages.
 * @param fileExists Predicate over repository-relative paths, used for link
 *   targets that are not markdown (scripts, JSON, images).
 * @param otherTexts Map of non-markdown path to text, for the stale-claim scan.
 */
export function reviewDocumentation({
  documents,
  fileExists,
  otherTexts = new Map(),
  indexPath = INDEX,
  historyPath = HISTORY_INDEX,
  staleClaims = STALE_CLAIMS,
  liveReviewException = LIVE_REVIEW_EXCEPTION
}) {
  const failures = [];

  for (const [file, text] of documents)
    for (const target of linksIn(text)) {
      const resolved = resolveLink(file, target);
      if (!fileExists(resolved))
        failures.push(`Broken link in ${file}: ${target}`);
    }

  // Parse each page once so section links can use definitions from elsewhere in
  // that same document, without counting the definitions as links.
  const cataloguePage = (page) => {
    const tree = parseMarkdown(documents.get(page) ?? '');
    const pageLinks = markdownLinks(tree);
    return (heading) => {
      const range = heading ? sectionRange(tree, heading) : undefined;
      const links = heading
        ? pageLinks.filter(
            ({ offset }) => range && offset >= range.start && offset < range.end
          )
        : pageLinks;
      return new Set(links.map(({ target }) => resolveLink(page, target)));
    };
  };

  const historyPage = cataloguePage(historyPath);
  const indexedAsCurrent = cataloguePage(indexPath)();
  const indexedAsHistory = historyPage();
  const indexedInReview = historyPage('Review record');
  const indexedAsSuperseded = historyPage('Superseded');

  for (const file of documents.keys()) {
    if (!file.startsWith('docs/')) continue;
    if (file === indexPath) continue;
    if (!indexedAsCurrent.has(file) && !indexedAsHistory.has(file))
      failures.push(
        `Document is not listed in ${indexPath} or ${historyPath}: ${file}`
      );

    if (
      file.startsWith('docs/reviews/') &&
      file !== liveReviewException &&
      !indexedInReview.has(file)
    )
      failures.push(
        `Dated review is not listed in the Review record section of ${historyPath}: ${file}`
      );

    if (file.startsWith('docs/archive/') && !indexedAsSuperseded.has(file))
      failures.push(
        `Archived document is not listed in the Superseded section of ${historyPath}: ${file}`
      );

    if (file.startsWith('docs/archive/') && indexedAsCurrent.has(file))
      failures.push(
        `Archived document is listed as current in ${indexPath}: ${file}`
      );
  }

  for (const [file, pattern, correction] of staleClaims) {
    const text = documents.get(file) ?? otherTexts.get(file);
    if (text !== undefined && pattern.test(text))
      failures.push(`Stale claim in ${file}: ${correction}`);
  }

  const anchorsOf = new Map();
  for (const file of ANCHOR_CHECKED)
    for (const { target, fragment } of markdownLinks(
      parseMarkdown(documents.get(file) ?? '')
    )) {
      const linked = resolveLink(file, target);
      if (!fragment || !documents.has(linked)) continue;
      if (!anchorsOf.has(linked))
        anchorsOf.set(linked, headingAnchors(documents.get(linked)));
      if (!anchorsOf.get(linked).has(decodeURIComponent(fragment)))
        failures.push(`Broken anchor in ${file}: ${target}#${fragment}`);
    }

  failures.push(...reviewCurrentRules(documents));

  return failures;
}

async function main() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const scanFailures = [];
  const scanFailure = (operation, error) => {
    const detail =
      error?.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
        ? 'invalid UTF-8'
        : /^[A-Z][A-Z0-9_]+$/.test(error?.code ?? '')
          ? error.code
          : 'unreadable';
    scanFailures.push(`Scan failure ${operation}: ${detail}`);
  };
  const readText = async (file) => {
    try {
      const bytes = await readFile(resolve(root, file));
      // Keep the previous BOM behavior, but never replace invalid byte sequences.
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        bytes
      );
    } catch (error) {
      scanFailure(`reading ${file}`, error);
      return undefined;
    }
  };
  const discovered = new Set();
  for (const pattern of MARKDOWN_GLOBS) {
    try {
      for await (const entry of glob(pattern, { cwd: root }))
        discovered.add(entry.split(sep).join('/'));
    } catch (error) {
      scanFailure(`discovering markdown (${pattern})`, error);
    }
  }
  const markdownFiles = [...discovered].filter(isScannedMarkdown);
  for (const page of [INDEX, HISTORY_INDEX])
    if (!discovered.has(page))
      scanFailure(`reading ${page}`, { code: 'ENOENT' });

  const documents = new Map(
    (
      await Promise.all(
        markdownFiles.map(async (file) => [file, await readText(file)])
      )
    ).filter(([, text]) => text !== undefined)
  );

  const otherTexts = new Map(
    (
      await Promise.all(
        staleClaimSources(documents).map(async (file) => [
          file,
          await readText(file)
        ])
      )
    ).filter(([, text]) => text !== undefined)
  );

  // The link check must be able to see every file, not only markdown, because
  // documents legitimately link to scripts and configuration.
  const existence = new Map();
  const fileExists = (candidate) => {
    if (documents.has(candidate)) return true;
    return existence.get(candidate) === true;
  };
  const candidates = new Set();
  for (const [file, text] of documents)
    for (const target of linksIn(text))
      candidates.add(resolveLink(file, target));
  await Promise.all(
    [...candidates].map(async (candidate) => {
      if (documents.has(candidate)) return;
      try {
        await stat(resolve(root, candidate));
        existence.set(candidate, true);
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR')
          scanFailure(`stating ${candidate}`, error);
        existence.set(candidate, false);
      }
    })
  );

  const failures = [
    ...scanFailures.sort(),
    ...reviewDocumentation({ documents, fileExists, otherTexts })
  ];

  if (failures.length > 0) {
    console.error('Documentation check failed:');
    for (const failure of failures) console.error(`- ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(
      `Documentation check passed (${markdownFiles.length} files, links/index/lifecycle checks passed).`
    );
  }
}

function staleClaimSources(documents) {
  return [...new Set(STALE_CLAIMS.map(([file]) => file))].filter(
    (file) => !documents.has(file)
  );
}

if (isDirectRun(import.meta.url)) await main();
