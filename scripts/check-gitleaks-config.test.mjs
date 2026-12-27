import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import { tokenPatterns } from './check-tracked-secrets.mjs';
import { fixtureCases } from './gitleaks-fixtures.mjs';

const config = await readFile(new URL('../gitleaks.toml', import.meta.url), {
  encoding: 'utf8'
});
const allowlists = config
  .split('[[allowlists]]')
  .slice(1)
  .map((block) => ({
    target: block.match(/regexTarget = "(secret|line)"/)?.[1],
    patterns: [...block.matchAll(/^\s*'''(.*?)''',?\s*$/gm)].map(
      ([, pattern]) => new RegExp(pattern)
    )
  }));
if (allowlists.length !== 2 || allowlists.some(({ target }) => !target)) {
  throw new Error('Expected separate secret and full-line allowlists');
}

// This is a configuration-shape regression only. CI additionally exercises
// these scopes with the actual pinned Go scanner, not JavaScript semantics.
const matchesAllowlist = (line, secret = '') =>
  allowlists.some(({ target, patterns }) =>
    patterns.some((pattern) =>
      pattern.test(target === 'secret' ? secret : line)
    )
  );

// Reconstruct the historically verified synthetic request line without coupling
// this shared config test to the optional web package in other worktrees.
const fixtureKey = ['synthetic', 'key', '1234567890'].join('_');
const fixtureLine = `      body: { idempotencyKey: '${fixtureKey}', format: 'csv' },`;

describe('gitleaks allowlist', () => {
  it('does not path-allowlist whole files', () => {
    expect(config).not.toMatch(/paths\s*=/);
  });

  it('allowlists only documented synthetic and vendor-sha256 shapes', () => {
    expect(config).toContain("'''^payroll-close-key-\\d{4}$'''");
    expect(config).toContain("'''^schedule_publish_\\d{4}$'''");
    expect(config).toContain("'''^schedule_publish_occupancy_\\d{4}$'''");
    expect(config).toContain("'''^schedule-publish-key-\\d{4}$'''");
    expect(config).toContain("'''^booking-idempotency-\\d{4}$'''");
    expect(config).toContain("'''^arrive-idempotency-\\d{4}$'''");
    expect(config).toContain("'''^complete-idempotency-\\d{4}$'''");
    expect(config).toContain("'''^follow-up-idempotency-\\d{4}$'''");
    expect(config).toContain("'''^stagef_c1_schedule_publish_v0$'''");
    expect(config).toContain(
      "'''^\\s*body: \\{ idempotencyKey: 'synthetic[_]key_\\d{10}', format: 'csv' \\},\\s*$'''"
    );
    expect(config).toContain(
      "'''^\\s*\"[A-Za-z0-9.-]+\\.js\": \"[a-f0-9]{64}\",?\\s*$'''"
    );
    expect(config).toContain('regexTarget = "secret"');
    expect(config).toContain('regexTarget = "line"');
  });

  it('only allowlists the complete synthetic export request line', () => {
    expect(matchesAllowlist(fixtureLine)).toBe(true);

    const awsCredentialShape = `AKIA${['Q7M2', 'X9P4', 'N6R3', 'T8V5'].join('')}`;
    const lineWithExtraToken = fixtureLine.replace(
      /\s\},$/,
      `, apiKey: '${awsCredentialShape}' },`
    );
    expect(lineWithExtraToken).not.toBe(fixtureLine);
    expect(matchesAllowlist(lineWithExtraToken)).toBe(false);
    expect(matchesAllowlist(`const apiKey = '${awsCredentialShape}';`)).toBe(
      false
    );
  });

  it('only allowlists documented C1 host lines, never the secret alone', () => {
    const host = 'beauessence-clinic-stg-c1a01.web.app';
    expect(matchesAllowlist('', host)).toBe(false);
    const hostPatterns = allowlists
      .filter(({ target }) => target === 'line')
      .flatMap(({ patterns }) => patterns)
      .filter(({ source }) => source.includes('beauessence-clinic-stg-c1a01'));
    expect(hostPatterns).toHaveLength(5);
    for (const { source } of hostPatterns) {
      expect(source.startsWith('^\\n?[ \\t]*')).toBe(true);
      expect(source.endsWith('$')).toBe(true);
      expect(source).not.toContain('.*');
    }
    for (const value of [
      `prefix_${host}`,
      `${host}_suffix`,
      `${host}.example.com`,
      `https://${host}`,
      'beauessence-clinic-stg-other.web.app',
      'LEAK_CANARY_COMPANION'
    ]) {
      expect(matchesAllowlist(`authDomain: '${value}',`, value)).toBe(false);
    }
    for (const fixture of fixtureCases()) {
      if (!fixture.id.startsWith('c1-host-')) continue;
      // A separate-line canary cannot exempt or invalidate the host's own line,
      // which the scanner reads with the newline before it.
      const lines = fixture.input.split('\n');
      const at = lines.findIndex((line) => line.includes(host));
      const line = `${at === 0 ? '' : '\n'}${lines[at]}`;
      const allowed = !fixture.expected.includes('fixture-c1-host');
      expect(matchesAllowlist(line, host), fixture.id).toBe(allowed);
      // One newline and nothing else may come first.
      expect(matchesAllowlist(`\n\n${lines[at]}`, host)).toBe(false);
      expect(matchesAllowlist(`other\n${lines[at]}`, host)).toBe(false);
    }
  });

  it('does not allowlist any token shape the tracked-secret check knows', () => {
    // Assembled at run time so this file never holds a complete token shape.
    const samples = {
      'AWS access key': [['AKIA', 'Q7'.repeat(8)].join('')],
      'Google API key': [['AIza', 'q7X_z'.repeat(7)].join('')],
      'GitHub token': [...'pousr'].map((kind) =>
        ['gh', kind, '_', 'q7X'.repeat(12)].join('')
      ),
      'Slack token': [...'baprs'].map((kind) =>
        ['xox', kind, '-', 'q7X-z'.repeat(6)].join('')
      )
    };
    // A narrower exemption would not match the samples, so the prefixes are
    // refused in the text as well.
    expect(config).not.toMatch(/AKIA[0-9A-Z]{16}/);
    expect(config).not.toMatch(/ghp_[A-Za-z0-9]/);
    expect(Object.keys(samples)).toEqual(tokenPatterns.map(([label]) => label));
    for (const [label, pattern] of tokenPatterns) {
      for (const value of samples[label]) {
        expect(value.match(pattern)).toEqual([value]);
        expect(matchesAllowlist(`const value = '${value}';`, value)).toBe(
          false
        );
      }
    }
  });
});
