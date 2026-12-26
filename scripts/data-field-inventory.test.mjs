import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PATIENT_COLLECTIONS } from '../apps/api/src/patients/patient-directory.ts';
import { BUSINESS_EXPORT_FIELDS } from '../packages/domain/src/business-delivery-export.ts';
import { sectionText } from './check-docs-links.mjs';

const SECTION = '3. Local Firestore/contract baseline';
// Every collection the API, the worker and the packages use: check:populations
// fails on one that is missing there, so this list cannot fall behind the code.
const REGISTRY = './population-checks/collection-registry.json';

// A fenced code sample (``` or ~~~, CommonMark rules: up to three spaces of
// indent, closed by the same character at least as long, or by the end of the
// section) can show a table row without documenting a collection.
function withoutFencedCode(markdown) {
  const kept = [];
  let fence;
  for (const line of markdown.split('\n')) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence === undefined) {
      if (marker && !(marker[1][0] === '`' && marker[2].includes('`')))
        fence = marker[1];
      else kept.push(line);
    } else if (
      marker &&
      marker[1][0] === fence[0] &&
      marker[1].length >= fence.length &&
      marker[2].trim() === ''
    )
      fence = undefined;
  }
  return kept.join('\n');
}

function collectionTableValues(section) {
  return [
    ...withoutFencedCode(section).matchAll(
      // A row for keys added later does not say what the collection holds.
      /^\|[ \t]*`([^`]+)`(?:[ \t]*\((?!additional key)[^|]*\))?[ \t]*\|/gm
    )
  ].map(([, name]) => name);
}

function missingCollections(required, section) {
  const documented = new Set(collectionTableValues(section));
  return [...new Set(required)].filter((name) => !documented.has(name));
}

describe('data-field inventory collection baseline', () => {
  it('documents every registered collection', () => {
    const registered = Object.keys(
      JSON.parse(readFileSync(new URL(REGISTRY, import.meta.url), 'utf8'))
    );
    // The code no longer uses the first lookup index, but its rows are kept.
    const required = [...registered, PATIENT_COLLECTIONS.legacyLookupIndex];
    const inventory = readFileSync(
      new URL(
        '../docs/security/data-classification-and-field-inventory-2026-07-29.md',
        import.meta.url
      ),
      'utf8'
    );

    expect(registered.length).toBeGreaterThan(0);
    expect(
      missingCollections(required, sectionText(inventory, SECTION))
    ).toEqual([]);
  });

  it.each(['patients', 'bd_milestone_acknowledgement_log'])(
    'does not count prose mentioning %s as a table row',
    (collection) => {
      const fixtureWithRow = `## ${SECTION}\n\n| \`collection\` | Purpose |\n| --- | --- |\n| \`${collection}\` | registry |\n| \`appointments\` | registry |\n`;
      const fixtureWithoutRow = fixtureWithRow.replace(
        `| \`${collection}\` | registry |\n`,
        ''
      );
      const fixture = `${fixtureWithoutRow}\nThe prose still mentions ${collection}.\n`;
      const section = sectionText(fixture, SECTION);

      expect(missingCollections([collection], section)).toEqual([collection]);
    }
  );

  it.each([
    ['```', '```'],
    ['~~~~ md', '~~~~'],
    ['  ```markdown', '````']
  ])('does not count a row inside a %s fence', (open, close) => {
    const row = '| `sample_collection` | example |';
    const section = `| \`appointments\` | registry |\n${open}\n${row}\n${close}\n| \`patients\` | registry |\n`;
    expect(collectionTableValues(section)).toEqual([
      'appointments',
      'patients'
    ]);
    expect(missingCollections(['sample_collection'], section)).toEqual([
      'sample_collection'
    ]);
  });

  it('reads a row whose name is followed by a decision in brackets', () => {
    expect(
      collectionTableValues(
        '| `takeovers` (DECISION-2026-12-14) | x |\n| `slots` and `rows` | x |\n'
      )
    ).toEqual(['takeovers']);
  });

  it('does not take a row of later keys for the row of the collection', () => {
    const section =
      '| `patients` (additional key, 2026-12-17) | x |\n| `states` (additional keys, 2026-12-17) | x |\n';
    expect(missingCollections(['patients', 'states'], section)).toEqual([
      'patients',
      'states'
    ]);
  });

  it('keeps rows after a fence closed only by a matching marker', () => {
    const section =
      '~~~\n| `in_tilde` | x |\n```\n| `still_in_tilde` | x |\n~~~\n| `after` | x |\n';
    expect(collectionTableValues(section)).toEqual(['after']);
  });

  it('aligns the engineering nationality row with the approved export amendment', () => {
    const draft = readFileSync(
      new URL(
        '../docs/legal/privacy-engineering-review-draft-2026-10-29.md',
        import.meta.url
      ),
      'utf8'
    );
    const rows = draft
      .split(/\r?\n/)
      .filter((line) => /^\|\s*國籍\s*\|/.test(line));
    expect(rows).toHaveLength(1);
    expect(BUSINESS_EXPORT_FIELDS).toContain('nationality');
    expect(rows[0]).toContain('2026-09-29');
    expect(rows[0]).toContain('ADR-0009');
    expect(rows[0]).not.toContain('不進身分比對、Calendar 或匯出');
  });
});
