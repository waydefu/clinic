import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  hostingPublicDir,
  listFiles,
  runHostingPayloadCli,
  scanHostingPayload
} from './check-hosting-payload.mjs';

// Built at runtime so this file never carries key material itself.
const fakePrivateKey = [
  '-----BEGIN ' + 'PRIVATE KEY-----',
  'A'.repeat(320),
  '-----END ' + 'PRIVATE KEY-----'
].join('\n');

function sink() {
  let text = '';
  return {
    write: (chunk) => {
      text += chunk;
    },
    get text() {
      return text;
    }
  };
}

const roots = [];
function fixture(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'hosting-payload-'));
  roots.push(root);
  writeFileSync(
    path.join(root, 'firebase.test.json'),
    JSON.stringify({ hosting: { public: 'dist', ignore: ['**/.*'] } })
  );
  for (const [file, content] of Object.entries(files)) {
    const absolute = path.join(root, 'dist', file);
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  return root;
}

afterEach(() => {
  while (roots.length > 0)
    rmSync(roots.pop(), { recursive: true, force: true });
});

describe('hostingPublicDir', () => {
  it('reads a single public directory from object or array hosting config', () => {
    expect(hostingPublicDir({ hosting: { public: 'apps/web/dist' } })).toBe(
      'apps/web/dist'
    );
    expect(
      hostingPublicDir({ hosting: [{ public: 'a' }, { public: 'a' }] })
    ).toBe('a');
  });

  it('refuses a config with no or several public directories', () => {
    expect(() => hostingPublicDir({})).toThrow(/exactly one/);
    expect(() =>
      hostingPublicDir({ hosting: [{ public: 'a' }, { public: 'b' }] })
    ).toThrow(/found 2/);
  });
});

describe('scanHostingPayload', () => {
  it('flags credential-like paths without reading them', () => {
    const read = [];
    const result = scanHostingPayload({
      files: ['index.html', 'keys/site.pem', '.env', 'service-account.json'],
      readSource: (file) => {
        read.push(file);
        return '<p>ok</p>';
      }
    });
    expect(result.scanned).toBe(4);
    expect(result.findings).toEqual([
      'keys/site.pem: credential-like file path',
      '.env: credential-like file path',
      'service-account.json: credential-like file path'
    ]);
    expect(read).toEqual(['index.html']);
  });

  it('flags private key material inside an innocent-looking file', () => {
    const result = scanHostingPayload({
      files: ['assets/app.js'],
      readSource: () => `const x = 1;\n${fakePrivateKey}\n`
    });
    expect(result.findings).toEqual(['assets/app.js: private key material']);
  });
});

describe('runHostingPayloadCli', () => {
  it('passes a clean build, dotfiles included in the walk', () => {
    const root = fixture({
      'index.html': '<!doctype html>',
      'assets/app.js': 'export {};',
      '.well-known/security.txt': 'Contact: x'
    });
    expect(listFiles(path.join(root, 'dist'))).toEqual([
      '.well-known/security.txt',
      'assets/app.js',
      'index.html'
    ]);
    const stdout = sink();
    const stderr = sink();
    const code = runHostingPayloadCli({
      argv: ['--config', 'firebase.test.json'],
      cwd: root,
      stdout,
      stderr
    });
    expect(code).toBe(0);
    expect(stdout.text).toMatch(/PASS: 3 files in dist/);
    expect(stderr.text).toBe('');
  });

  it('fails when a key file sits in the build, even one Hosting would ignore', () => {
    const root = fixture({
      'index.html': '<!doctype html>',
      'vendor/cert.key': 'not really',
      '.env.production': 'X=1'
    });
    const stderr = sink();
    const code = runHostingPayloadCli({
      argv: ['--config', 'firebase.test.json'],
      cwd: root,
      stdout: sink(),
      stderr
    });
    expect(code).toBe(1);
    expect(stderr.text).toMatch(/FAIL: 2 finding/);
    expect(stderr.text).toContain('vendor/cert.key: credential-like file path');
    expect(stderr.text).toContain('.env.production: credential-like file path');
    expect(stderr.text).not.toContain('X=1');
  });

  it('follows symlinked directories like the upload does, once per real path', () => {
    const root = fixture({ 'index.html': '<!doctype html>' });
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'leak.pem'), 'x');
    symlinkSync(outside, path.join(root, 'dist', 'linked'));
    symlinkSync(path.join(root, 'dist'), path.join(root, 'dist', 'loop'));
    const stderr = sink();
    const code = runHostingPayloadCli({
      argv: ['--config', 'firebase.test.json'],
      cwd: root,
      stdout: sink(),
      stderr
    });
    expect(code).toBe(1);
    expect(stderr.text).toContain('linked/leak.pem: credential-like file path');
    expect(stderr.text).toMatch(/FAIL: 1 finding/);
  });

  it('reports a dangling link as an incomplete scan instead of crashing', () => {
    const root = fixture({ 'index.html': '<!doctype html>' });
    symlinkSync(path.join(root, 'nowhere'), path.join(root, 'dist', 'dead'));
    const stderr = sink();
    const code = runHostingPayloadCli({
      argv: ['--config', 'firebase.test.json'],
      cwd: root,
      stdout: sink(),
      stderr
    });
    expect(code).toBe(1);
    expect(stderr.text).toContain('dead: unreadable, scan incomplete');
    expect(stderr.text).not.toMatch(/at readFileSync|EISDIR|ENOENT/);
  });

  it('reports a file that cannot be read during the scan', () => {
    const result = scanHostingPayload({
      files: ['a.js'],
      readSource: () => {
        throw new Error('EACCES');
      }
    });
    expect(result.findings).toEqual(['a.js: unreadable, scan incomplete']);
  });

  it('asks for a build when the public directory holds no file', () => {
    const root = fixture({});
    mkdirSync(path.join(root, 'dist', 'assets'), { recursive: true });
    const stdout = sink();
    const stderr = sink();
    const code = runHostingPayloadCli({
      argv: ['--config', 'firebase.test.json'],
      cwd: root,
      stdout,
      stderr
    });
    expect(code).toBe(2);
    expect(stderr.text).toMatch(/holds no files; build first/);
    expect(stdout.text).toBe('');
  });

  it('asks for a build when the public directory is missing', () => {
    const root = fixture({});
    const stderr = sink();
    const code = runHostingPayloadCli({
      argv: ['--config', 'firebase.test.json'],
      cwd: root,
      stdout: sink(),
      stderr
    });
    expect(code).toBe(2);
    expect(stderr.text).toMatch(/missing; build first/);
  });

  it('rejects unknown arguments and an unreadable config', () => {
    const root = fixture({ 'index.html': '' });
    expect(
      runHostingPayloadCli({
        argv: ['--force'],
        cwd: root,
        stdout: sink(),
        stderr: sink()
      })
    ).toBe(2);
    expect(
      runHostingPayloadCli({
        argv: ['--config', 'nope.json'],
        cwd: root,
        stdout: sink(),
        stderr: sink()
      })
    ).toBe(2);
  });
});
