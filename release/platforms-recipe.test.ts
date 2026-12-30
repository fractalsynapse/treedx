import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

test('the Platforms recipe declares Vault credentials on the TreeDX API service', () => {
  const recipe = parse(readFileSync('compose.platfolio.yaml', 'utf8'));
  const api = recipe.services['treedx-api'];
  assert.match(api.image, /^ghcr\.io\/fractalsynapse\/treedx@sha256:[a-f0-9]{64}$/);
  for (const name of ['SHARED_SERVICE_PROVISIONER_TOKEN', 'TREEDX_SECRET_KEY_BASE']) {
    assert.equal(api.environment[name], null, 'Docker Compose must inherit the value without storing it in the recipe');
    const declaration = api['x-platfolio'].secrets?.filter((secret: { name: string }) => secret.name === name);
    assert.deepEqual(declaration, [{ name, source: 'customer-held' }]);
  }
});
