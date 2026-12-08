import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Build profile and artifact content check. Pure apart from syntheticMarkers(),
// which reads one source module. A production profile refuses any artifact set
// that still carries browser-local synthetic mode; findings never carry values.

const PROFILES = new Set(['synthetic', 'production']);
const SYNTHETIC_MODULES = new Set([
  'store.js',
  'modules/state-schema.js',
  'modules/workspace-domain.js'
]);

export function resolveBuildProfile(env) {
  const value = env.WEB_BUILD_PROFILE;
  if (value === undefined) return 'synthetic';
  if (PROFILES.has(value)) return value;
  throw new Error('WEB_BUILD_PROFILE must be "synthetic" or "production".');
}

/** @returns {Array<{kind: string, outputPath: string, sourcePath: string}>} */
export function syntheticArtifactFindings(outputs, manifest, markers) {
  const sourceOf = new Map([...manifest].map(([source, out]) => [out, source]));
  const findings = [];
  const add = (kind, outputPath) =>
    findings.push({
      kind,
      outputPath,
      sourcePath: sourceOf.get(outputPath) ?? ''
    });
  if (
    !Array.isArray(markers?.passwords) ||
    markers.passwords.length === 0 ||
    !Array.isArray(markers?.storageKeyPrefixes) ||
    markers.storageKeyPrefixes.length === 0
  )
    add('markers-unavailable', '');
  const has = (text, needles = []) =>
    needles.some((needle) => needle !== '' && text.includes(needle));
  for (const [outputPath, content] of outputs) {
    if (SYNTHETIC_MODULES.has(sourceOf.get(outputPath)))
      add('synthetic-module', outputPath);
    if (typeof content !== 'string') continue;
    if (has(content, markers?.passwords)) add('demo-password', outputPath);
    if (has(content, markers?.storageKeyPrefixes))
      add('synthetic-storage-key', outputPath);
    if (
      outputPath.endsWith('.html') &&
      (content.includes('class="login-hint"') ||
        content.includes('id="login-form"'))
    )
      add('synthetic-login', outputPath);
    if (content.includes('internalTestBooking'))
      add('internal-test-opt-in', outputPath);
    if (content.includes('beauessence-clinic-stg-'))
      add('isolated-project-host', outputPath);
  }
  return findings;
}

export async function syntheticMarkers(publicDir) {
  try {
    const schema = await import(
      pathToFileURL(join(publicDir, 'modules', 'state-schema.js')).href
    );
    const passwords = schema
      .initialState()
      .workspace.accounts.map((account) => account.password)
      .filter((value) => typeof value === 'string' && value !== '');
    // The version suffix is dropped so every historical key generation matches.
    const storageKeyPrefixes = [schema.storageKey.replace(/_v\d+$/, '_v')];
    return { passwords, storageKeyPrefixes };
  } catch {
    return { passwords: [], storageKeyPrefixes: [] };
  }
}

export function productionGuardMessage(findings) {
  return `Production profile refuses synthetic-mode content:\n${findings
    .map((f) => `  ${f.kind} ${f.outputPath || '-'} (${f.sourcePath || '-'})`)
    .join('\n')}`;
}
