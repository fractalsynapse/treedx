import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { blake3 } from '@noble/hashes/blake3.js';
import { jwtVerify } from 'jose';
import createBinding from '../src/index.ts';

const origin = 'https://storage.example.test';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const authority = { origin, token: 'fixture-provider-credential', issuer: 'https://issuer.example.test',
  audience: 'storage', kid: 'fixture', key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
const [adapter] = createBinding().deploymentDependencies;

function fixture() {
  let version = 0;
  let receipt: object | undefined;
  const scope = { target: { id: 'example-app', teamId: 'team-one', workspaceId: 'workspace-one' },
    plan: { environments: [{ name: 'staging' }] },
    dependency: { id: 'book-storage', placement: { mode: 'shared' as const, providerId: 'spoke-one',
      serviceId: 'offer-one', contractVersion: '1.0.0', local: { origin, publicationId: 'publication-one' } } },
    store: {
      async read() { return { grant: receipt && structuredClone(receipt), version }; },
      async write(next: object, expected: number) {
        assert.equal(version++, expected, 'writes must use the current Vault revision');
        receipt = structuredClone(next);
      },
      async authority() { return authority; },
    },
  };
  return scope;
}

type Grant = { actorId: string; tenantId: string; repoIds: string[]; capabilities: string[]; refs: string[]; paths: string[] };

function service(t: TestContext) {
  const repositories = new Map<string, { repoId: string; repositoryName: string; storageKind: string }>();
  const grants = new Map<string, Grant>();
  let requests = 0;
  let lostRegistration = false;
  let supportsWrite = true;
  t.mock.method(globalThis, 'fetch', async (request: string | URL | Request, init?: RequestInit) => {
    requests++;
    const url = new URL(String(request));
    const header = new Headers(init?.headers).get('authorization');
    assert.equal(url.origin, origin);
    assert.equal(init?.redirect, 'error');
    const isAdmin = header === 'Bearer ' + authority.token;
    const path = url.pathname;
    if (path.endsWith('/capabilities')) {
      assert.ok(isAdmin);
      return Response.json({ capabilities: supportsWrite ? ['workspace:write'] : [] });
    }
    if (path.endsWith('/grants')) {
      assert.ok(isAdmin);
      if (init?.method === 'POST') {
        const grant = JSON.parse(String(init.body)) as Grant;
        assert.equal(grants.has(grant.actorId), false);
        grants.set(grant.actorId, grant);
        return Response.json({ grant });
      }
      return Response.json({ grants: [...grants.values()].filter(grant => grant.actorId === url.searchParams.get('actorId')) });
    }
    if (path === '/api/v1/repos') {
      assert.ok(isAdmin);
      const { repositoryName } = JSON.parse(String(init?.body));
      const repoId = 'repo_' + Buffer.from(blake3(Buffer.from(repositoryName))).toString('hex').slice(0, 16);
      assert.equal(repositories.has(repoId), false);
      const repo = { repoId, repositoryName, storageKind: 'managed' };
      repositories.set(repoId, repo);
      if (lostRegistration) {
        lostRegistration = false;
        throw new Error('response lost after TreeDX committed the repository');
      }
      return Response.json({ repo });
    }
    let scope: Grant | undefined;
    if (!isAdmin) {
      assert.ok(header && header.startsWith('Bearer '));
      const { payload } = await jwtVerify(header.slice(7), publicKey, { issuer: authority.issuer, audience: authority.audience });
      scope = grants.get(payload.sub!);
      assert.ok(scope);
      assert.deepEqual(payload.treedx_repo_ids, scope.repoIds);
      assert.deepEqual(payload.treedx_capabilities, scope.capabilities);
      assert.equal(payload.treedx_tenant_id, scope.tenantId);
      assert.ok(!scope.capabilities.includes('repos:write') && !scope.capabilities.includes('policy:write'));
    }
    if (path.endsWith('/effective-scope')) return Response.json({ effectiveScope: scope });
    assert.ok(path.startsWith('/api/v1/repos/'));
    const id = path.split('/').at(-1)!;
    if (scope && !scope.repoIds.includes(id)) return Response.json({ error: { code: 'permission_denied' } }, { status: 403 });
    const repo = repositories.get(id);
    return repo ? Response.json(repo) : Response.json({ error: { code: 'not_found' } }, { status: 404 });
  });
  return { repositories, grants, requests: () => requests,
    loseRegistration() { lostRegistration = true; }, removeWriteSupport() { supportsWrite = false; } };
}

test('approved same-spoke binding recovers a lost response, isolates consumers and renews the exact repository', async t => {
  const storage = service(t);
  const first = fixture();
  storage.loseRegistration();
  await assert.rejects(adapter.prepare(first), /TreeDX network request failed/);
  assert.equal(storage.repositories.size, 1);
  assert.equal(storage.grants.size, 0);
  const prepared = await adapter.prepare(first);
  await prepared.complete?.();
  assert.equal(prepared.outputs.origin, origin);
  assert.equal(prepared.outputs['repository-id'], prepared.outputs.repository);
  assert.notEqual(prepared.outputs.token, authority.token);
  assert.deepEqual((await adapter.prepare(first)).outputs, prepared.outputs);
  const second = fixture();
  second.target.id = 'another-app';
  const sibling = await adapter.prepare(second);
  assert.notEqual(sibling.outputs['repository-id'], prepared.outputs['repository-id']);
  assert.equal(storage.repositories.size, 2);
  assert.equal(storage.grants.size, 2);
  const renewed = await adapter.prepare({ ...first, renewal: 'renewal-review' });
  assert.equal(renewed.outputs.repository, prepared.outputs.repository);
  assert.notEqual(renewed.outputs.token, prepared.outputs.token);
  assert.equal(renewed.refresh, true);
  assert.deepEqual((await adapter.prepare({ ...first, renewal: 'renewal-review' })).outputs, renewed.outputs);
  await renewed.complete?.();
  storage.grants.clear();
  await assert.rejects(adapter.prepare(first), /approved TreeDX repository grant changed/);
  assert.equal(storage.grants.size, 0, 'a revoked grant must not be recreated');
});

test('binding denies bundled, remote, missing, and mismatched provider authority before contacting TreeDX', async t => {
  const storage = service(t);
  const scope = fixture();
  const dependency = scope.dependency;
  await assert.rejects(adapter.prepare({ ...scope, dependency: { ...dependency, placement: { mode: 'bundled' } } }), /same-spoke/);
  const { local, ...remote } = dependency.placement;
  await assert.rejects(adapter.prepare({ ...scope, dependency: { ...dependency, placement: remote } }), /same-spoke/);
  await assert.rejects(adapter.prepare({ ...scope, store: { ...scope.store, async authority() { return; } } }), /provisioning authority/);
  for (const other of ['https://other.example.test', 'http://storage.example.test', 'https://storage.example.test/path']) {
    await assert.rejects(adapter.prepare({ ...scope,
      store: { ...scope.store, async authority() { return { ...authority, origin: other }; } } }), /approved HTTPS/);
  }
  assert.equal(storage.requests(), 0);
});

test('binding refuses an older service without repository-scoped workspace writes', async t => {
  const storage = service(t);
  storage.removeWriteSupport();
  await assert.rejects(adapter.prepare(fixture()), /repository-scoped writable workspaces/);
  assert.equal(storage.requests(), 1);
  assert.equal(storage.repositories.size, 0);
});
