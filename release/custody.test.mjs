import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

test('tag promotion consumes sealed artifacts and contains no build command', () => {
  const workflow = readFileSync('.github/workflows/publish.yml', 'utf8');
  const promotion = workflow.slice(workflow.indexOf('  promote:'));
  assert.match(promotion, /Download exact accepted candidate/u);
  assert.doesNotMatch(promotion, /(?:docker\s+build(?:\s|$)|docker\/build-push-action|npm\s+(?:run\s+)?build|python\s+-m\s+build|cargo\s+(?:build|package|publish)|mix\s+hex\.build)/u);
  assert.match(promotion, /custody -- verify/u);
  assert.match(workflow, /environment: \$\{\{ contains\(github\.ref_name, '-'\) && 'staging' \|\| 'production' \}\}/u);
  assert.match(workflow, /candidate_branch=staging; else candidate_branch=main/u);
  assert.match(workflow, /paths-ignore: \['\.github\/workflows\/publish\.yml'\]/u);
});

test('legacy release gate cannot publish a tag', () => {
  const workflow = readFileSync('.github/workflows/release-gate.yml', 'utf8');
  const pushTrigger = workflow.slice(workflow.indexOf('  push:'), workflow.indexOf('\nenv:'));
  assert.doesNotMatch(pushTrigger, /\n\s+tags:/u);
  const plan = workflow.slice(workflow.indexOf('  publish-plan:'), workflow.indexOf('  build-publish-image:'));
  assert.doesNotMatch(plan, /startsWith\(github\.ref, 'refs\/tags\/'\)/u);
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
