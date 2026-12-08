// One secret-file pattern list. Every `mustExclude` sample has to be excluded
// by `.gitignore`, `.gcloudignore` and the agent Read/Edit/Write denies in
// `.claude/settings.json`, and flagged by `check-tracked-secrets.mjs`;
// `secret-file-patterns.test.mjs` checks all four. Samples are paths only —
// no file with these names exists or is read.

const keyExtensions = [
  'pem',
  'key',
  'p12',
  'pfx',
  'crt',
  'cer',
  'der',
  'jks',
  'keystore'
];

export const mustExclude = [
  { sample: '.env', kind: 'env' },
  { sample: '.env.local', kind: 'env' },
  { sample: '.env.production', kind: 'env' },
  { sample: 'apps/api/.env', kind: 'env' },
  { sample: 'apps/api/.env.test', kind: 'env' },
  ...keyExtensions.flatMap((extension) => [
    { sample: `synthetic.${extension}`, kind: 'key-or-cert' },
    { sample: `nested/dir/synthetic.${extension}`, kind: 'key-or-cert' }
  ]),
  { sample: 'service-account.json', kind: 'service-account' },
  { sample: 'service-account-staging.json', kind: 'service-account' },
  { sample: 'nested/dir/prod-service-account.json', kind: 'service-account' },
  { sample: 'service_account.json', kind: 'service-account' },
  {
    sample: 'nested/dir/prod_service_account_key.json',
    kind: 'service-account'
  },
  { sample: 'credentials.json', kind: 'credential' },
  { sample: 'nested/dir/gcp-credential-store.json', kind: 'credential' },
  { sample: 'client_secret.json', kind: 'secret-json' },
  { sample: 'nested/dir/oauth-client-secret.json', kind: 'secret-json' },
  { sample: 'secrets/synthetic.txt', kind: 'key-directory' },
  { sample: 'apps/api/secrets/synthetic.json', kind: 'key-directory' },
  { sample: 'cal-pilot-keys/synthetic.json', kind: 'key-directory' },
  { sample: 'nested/dir/cal-pilot-keys/synthetic.txt', kind: 'key-directory' }
];

// Excluded by none of the three: guards against over-broad rules. Kept outside
// the directories `.gcloudignore` drops wholesale (docs, apps/web, infra, tests).
export const mustNotExclude = [
  { sample: 'package.json', kind: 'json' },
  { sample: 'apps/api/package.json', kind: 'json' },
  { sample: 'scripts/check-tracked-secrets.mjs', kind: 'secret-named-source' },
  { sample: 'scripts/pinned-secret-bindings.ps1', kind: 'secret-named-source' },
  {
    sample: 'packages/domain/src/patient-lookup-key-candidate.test.ts',
    kind: 'key-named-source'
  },
  { sample: 'cal-pilot-keys-source/example.json', kind: 'lookalike-directory' }
];

// Public examples stay tracked in Git. Cloud upload and agent denies are
// intentionally stricter and may still exclude them.
export const mustStayTracked = [
  { sample: '.env.example', kind: 'env-example' },
  { sample: 'apps/api/.env.example', kind: 'env-example' }
];
