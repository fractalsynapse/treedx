import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readNpmDistTags } from './npm-dist-tags.ts';

test('registry lookup distinguishes missing npm package and RC-only metadata from registry failures', async () => {
  const packageName = '@fractalsynapse/treedx';
  const expectedTags = { rc: '0.3.0-rc.20' };
  const tags = await readNpmDistTags(packageName, async (url, options) => {
    assert.equal(url, 'https://registry.npmjs.org/%40fractalsynapse%2Ftreedx');
    assert.equal(options.headers.accept, 'application/vnd.npm.install-v1+json');
    return Response.json({ 'dist-tags': expectedTags });
  });
  assert.deepEqual(tags, expectedTags);
  assert.deepEqual(await readNpmDistTags(packageName, async () => new Response(null, { status: 404 })), {});
  await assert.rejects(readNpmDistTags(packageName, async () => new Response(null, { status: 401 })), /401/u);
  await assert.rejects(readNpmDistTags(packageName, async () => new Response(null, { status: 503 })), /503/u);
  await assert.rejects(readNpmDistTags(packageName, async () => Response.json({ 'dist-tags': { latest: null } })), /Invalid npm dist-tags/u);
});

test('tag promotion consumes sealed artifacts and contains no build command', () => {
  const workflow = readFileSync('.github/workflows/publish.yml', 'utf8');
  const promotion = workflow.slice(workflow.indexOf('  promote:'));
  assert.match(promotion, /Download exact accepted candidate/u);
  assert.doesNotMatch(promotion, /(?:docker\s+build(?:\s|$)|docker\/build-push-action|npm\s+(?:run\s+)?build|python\s+-m\s+build|cargo\s+(?:build|package|publish)|mix\s+hex\.build)/u);
  assert.match(promotion, /custody -- verify/u);
  assert.match(promotion, /name: \$\{\{ contains\(github\.ref_name, '-'\) && 'staging' \|\| 'production' \}\}/u);
  assert.match(workflow, /candidate_branch=staging; else candidate_branch=main/u);
});

test('tag promotion waits for custody validation on a clean runner and owns the release deployment', () => {
  const workflow = readFileSync('.github/workflows/publish.yml', 'utf8');
  const gate = readFileSync('.github/workflows/release-gate.yml', 'utf8');
  const promotion = workflow.slice(workflow.indexOf('  promote:'), workflow.indexOf('  promotion-does-not-build:'));
  const validation = workflow.slice(workflow.indexOf('  promotion-does-not-build:'), workflow.indexOf('  resume-promotion:'));
  assert.match(promotion, /^    needs: promotion-does-not-build$/mu);
  assert.match(promotion, /\/releases\/tag\//u);
  assert.doesNotMatch(promotion, /deployment: false/u);
  assert.match(validation, /npm ci --ignore-scripts[^\n]*\n\s+working-directory: release\n\s+- run: node --test release\/custody.test.mjs/u);
  assert.equal(workflow.slice(0, workflow.indexOf('  promote:')).match(/deployment: false/gu)?.length, 2);
  assert.equal(gate.match(/name: production\n\s+deployment: false/gu)?.length, 4);
  assert.equal(JSON.parse(readFileSync('packages/ts-sdk/package.json', 'utf8')).repository.url, 'git+https://github.com/fractalsynapse/treedx.git');
});

test('release gate verifies while the OCI workflow owns registry writes', () => {
  const gate = readFileSync('.github/workflows/release-gate.yml', 'utf8');
  const workflow = readFileSync('.github/workflows/publish.yml', 'utf8');
  assert.doesNotMatch(gate, /docker\/login-action|docker\/build-push-action|packages: write/u);
  assert.doesNotMatch(workflow, /DOCKERHUB_|docker\.io/u);
  assert.match(workflow, /registry: ghcr\.io/u);
  assert.match(workflow, /packages: write/u);
  assert.match(workflow, /labels: org\.opencontainers\.image\.source=/u);
  assert.match(workflow, /Publish verified main images/u);
  assert.match(workflow, /Verify exact multi-architecture manifests/u);
});

test('only tagged promotion publishes to npm and uses GitHub OIDC', () => {
  const gate = readFileSync('.github/workflows/release-gate.yml', 'utf8');
  const workflow = readFileSync('.github/workflows/publish.yml', 'utf8');
  const promotion = workflow.slice(workflow.indexOf('  promote:'), workflow.indexOf('  promotion-does-not-build:'));
  assert.doesNotMatch(gate, /\bnpm publish\b/u);
  assert.doesNotMatch(workflow.replace(promotion, ''), /\bnpm publish\b/u);
  assert.doesNotMatch(workflow, /\b(?:NPM_TOKEN|NODE_AUTH_TOKEN)\b/u);
  assert.match(promotion, /permissions: \{[^}]*id-token: write/u);
  assert.match(promotion, /npm publish "\$npm_archive" --access public --tag "\$npm_tag" --provenance/u);
});

test('candidate sealing can always find an exact protected-branch gate', () => {
  const candidate = readFileSync('.github/workflows/publish.yml', 'utf8');
  const gate = readFileSync('.github/workflows/release-gate.yml', 'utf8');
  const pushTrigger = gate.slice(gate.indexOf('  push:'), gate.indexOf('\nenv:'));

  assert.match(candidate, /push:\n    branches: \[staging, main\]/u);
  assert.match(pushTrigger, /branches: \[staging, main\]/u);
  assert.doesNotMatch(pushTrigger, /\bpaths(?:-ignore)?:/u);
  assert.match(candidate, /--branch "\$GITHUB_REF_NAME" --commit "\$GITHUB_SHA" --event push/u);
  assert.match(candidate, /tags:\n      - "\*\.\*\.\*"\n      - "!0\.0\.0-platfolio\.\*"/u);
});

test('sealed image references pin both GHCR manifests and reject an unexpected repository or digest', () => {
  const directory = mkdtempSync(join(tmpdir(), 'treedx-oci-custody-'));
  try {
    const evidencePath = join(directory, 'release-evidence-v1.json');
    const serviceDigest = `sha256:${'1'.repeat(64)}`;
    const profilerDigest = `sha256:${'2'.repeat(64)}`;
    const env = {
      ...process.env,
      GITHUB_REF: 'refs/heads/staging',
      TREESEED_TREEDX_DIGEST: serviceDigest,
      TREESEED_TREEDX_PROFILER_DIGEST: profilerDigest,
    };
    const run = (...args) => spawnSync(process.execPath, ['release/custody.mjs', ...args], { env, encoding: 'utf8' });

    const sealed = run('seal', evidencePath, directory);
    assert.equal(sealed.status, 0, sealed.stderr);
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
    assert.equal(evidence.packages[0].name, '@fractalsynapse/treedx');
    assert.deepEqual(evidence.artifacts.map(({ identity }) => identity), [
      `ghcr.io/fractalsynapse/treedx@${serviceDigest}`,
      `ghcr.io/fractalsynapse/treedx-profiler@${profilerDigest}`,
    ]);
    const verified = run('verify', evidencePath);
    assert.equal(verified.status, 0, verified.stderr);

    const service = evidence.artifacts[0];
    for (const identity of [
      `ghcr.io/fractalsynapse/treedx@${profilerDigest}`,
      `ghcr.io/another-owner/treedx@${serviceDigest}`,
    ]) {
      service.identity = identity;
      writeFileSync(evidencePath, JSON.stringify(evidence));
      const rejected = run('verify', evidencePath);
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /wrong OCI identity for treedx-image/u);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
