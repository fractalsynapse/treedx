import { createHash, randomUUID } from 'node:crypto';
import { blake3 } from '@noble/hashes/blake3.js';
import { FetchTransport, TreeDxApiError, TreeDxClient } from '@treeseed/treedx';
import { importPKCS8, SignJWT } from 'jose';
import { z } from 'zod';

// The fields consumed from Platfolio's generic deployment dependency context.
type Context = {
  target: { id: string; teamId: string; workspaceId?: string };
  plan: { environments: readonly { name: string }[] };
  dependency: {
    id: string;
    placement: { mode: 'bundled' | 'team-identity' } | {
      mode: 'shared';
      providerId: string;
      serviceId: string;
      contractVersion: string;
      local?: { publicationId: string; origin: string };
    };
  };
  store: {
    read(): Promise<{ grant?: unknown; version: number }>;
    write(grant: object, version: number): Promise<void>;
    authority(): Promise<unknown>;
  };
  renewal?: string;
};

const capabilities = ['repos:read', 'git:read', 'git:commit', 'workspace:create', 'workspace:write',
  'files:read', 'files:write', 'files:search'];
const day = 86_400_000;
const authoritySchema = z.strictObject({
  origin: z.url(), token: z.string().min(1), issuer: z.string().min(1),
  audience: z.string().min(1), kid: z.string().min(1), key: z.string().min(1),
});
const receiptSchema = z.strictObject({
  binding: z.string(), actor: z.string(), tenant: z.string(), token: z.string(), expiresAt: z.number(),
  verified: z.boolean(), appliedExpiresAt: z.number().optional(), renewal: z.string().optional(),
});
const repositorySchema = z.object({
  repoId: z.string(), repositoryName: z.string(), storageKind: z.literal('managed'),
});
const scopeSchema = z.object({
  actorId: z.string(), tenantId: z.string(), repoIds: z.array(z.string()), capabilities: z.array(z.string()),
});
const grantListSchema = z.object({ grants: z.array(scopeSchema.extend({
  refs: z.array(z.string()), paths: z.array(z.string()),
  revokedAt: z.string().nullish(), expiresAt: z.string().nullish(),
})) });
type Authority = z.infer<typeof authoritySchema>;
type Receipt = z.infer<typeof receiptSchema>;
const digest = (fields: string[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

function exactScope(scope: z.infer<typeof scopeSchema>, receipt: Receipt, repository: string) {
  return scope.actorId === receipt.actor && scope.tenantId === receipt.tenant &&
    scope.repoIds.length === 1 && scope.repoIds[0] === repository &&
    scope.capabilities.length === capabilities.length && capabilities.every(value => scope.capabilities.includes(value));
}

function client(origin: string, token: string) {
  const transport = new FetchTransport({ baseUrl: origin, token, timeoutMs: 5000,
    fetchImpl: (request, init) => fetch(request, { ...init, redirect: 'error' }) });
  return new TreeDxClient({ baseUrl: origin, transport });
}

async function verifyRepository(authority: Authority, name: string, id: string, receipt: Receipt) {
  const admin = client(authority.origin, authority.token);
  const advertised = z.object({ capabilities: z.array(z.string()) }).parse(await admin.policy.capabilities());
  if (!advertised.capabilities.includes('workspace:write')) {
    throw new Error('The approved TreeDX service must support repository-scoped writable workspaces.');
  }
  const grants = grantListSchema.parse(await admin.policy.grants({ actorId: receipt.actor, repoId: id })).grants;
  const exact = grants.length === 1 && grants.every(grant =>
    exactScope(grant, receipt, id) && !grant.revokedAt &&
    (!grant.expiresAt || Date.parse(grant.expiresAt) > Date.now()) &&
    grant.refs.length === 1 && grant.refs[0] === '*' && grant.paths.length === 1 && grant.paths[0] === '**');
  if (!exact && (grants.length || receipt.verified)) throw new Error('The approved TreeDX repository grant changed.');

  const existing = await admin.repositories.get(id).catch((error: unknown) => {
    if (!(error instanceof TreeDxApiError) || error.status !== 404 || receipt.verified) throw error;
  });
  const repository = repositorySchema.parse(existing ?? z.object({ repo: repositorySchema }).parse(await admin.repositories.create({
    repositoryName: name, source: { type: 'empty' }, placement: { mode: 'local' },
  })).repo);
  if (repository.repoId !== id || repository.repositoryName !== name) throw new Error('TreeDX returned a different repository.');
  if (!exact) await admin.policy.createGrant({
    actorId: receipt.actor, tenantId: receipt.tenant, repoIds: [id], capabilities, refs: ['*'], paths: ['**'],
  });
  const consumer = client(authority.origin, receipt.token);
  const observed = repositorySchema.parse(await consumer.repositories.get(id));
  const { effectiveScope } = z.object({ effectiveScope: scopeSchema }).parse(await consumer.effectiveScope());
  if (observed.repoId !== id || !exactScope(effectiveScope, receipt, id)) {
    throw new Error('TreeDX did not verify the repository and consumer credential.');
  }
}

async function prepare({ target, plan, dependency, store, renewal }: Context) {
  const { placement } = dependency;
  const environment = plan.environments[0];
  if (placement.mode !== 'shared' || !placement.local || !target.workspaceId ||
      plan.environments.length !== 1 || !environment) throw new Error('Select an approved same-spoke TreeDX service.');
  const supplied = authoritySchema.safeParse(await store.authority());
  if (!supplied.success) throw new Error('Configure the provisioning authority for the approved TreeDX service.');
  const authority = supplied.data;
  const address = new URL(authority.origin);
  if (address.protocol !== 'https:' || address.href !== address.origin + '/' || address.origin !== placement.local.origin) {
    throw new Error('The TreeDX authority must match the approved HTTPS service origin.');
  }
  authority.origin = address.origin;

  // Keep the previously published placement's identity when adopting this provider.
  const stable = digest([target.teamId, target.workspaceId, target.id, environment.name, dependency.id]);
  const name = 'platfolio-' + stable;
  const repository = 'repo_' + Buffer.from(blake3(Buffer.from(name))).toString('hex').slice(0, 16);
  const provider = digest([placement.providerId, placement.serviceId, placement.contractVersion, placement.local.publicationId]);
  const binding = digest([provider, authority.origin, authority.issuer, authority.audience]);
  const actor = 'platfolio-content-' + stable;
  const tenant = 'platfolio-' + stable;
  const saved = await store.read();
  const existing = saved.grant === undefined ? undefined : receiptSchema.parse(saved.grant);
  if (existing && (existing.binding !== binding || existing.actor !== actor || existing.tenant !== tenant)) {
    throw new Error('Review a repository transfer before changing this TreeDX binding.');
  }
  if (renewal && (!existing?.verified || existing.appliedExpiresAt === undefined)) {
    throw new Error('Renew only a verified TreeDX binding.');
  }
  const now = Date.now();
  const reuse = existing && existing.expiresAt > now &&
    (renewal ? existing.renewal === renewal : existing.expiresAt > now + day * 2);
  const expiresAt = reuse ? existing.expiresAt : Math.max(now + 90 * day, (existing?.expiresAt ?? 0) + 1);
  const token = reuse ? existing.token : await new SignJWT({
    treedx_tenant_id: tenant, treedx_repo_ids: [repository], treedx_capabilities: capabilities,
  }).setProtectedHeader({ alg: 'RS256', kid: authority.kid }).setSubject(actor).setJti(randomUUID())
    .setIssuer(authority.issuer).setAudience(authority.audience).setExpirationTime(Math.floor(expiresAt / 1000))
    .sign(await importPKCS8(authority.key, 'RS256'));
  const next: Receipt = { binding, actor, tenant, token, expiresAt, verified: existing?.verified ?? false,
    ...(renewal ? { renewal } : {}), ...(existing?.appliedExpiresAt === undefined ? {} : { appliedExpiresAt: existing.appliedExpiresAt }) };
  let version = saved.version;
  if (!reuse) await store.write(next, version++);
  await verifyRepository(authority, name, repository, next);
  if (!next.verified) {
    next.verified = true;
    await store.write(next, version++);
  }
  const changed = next.appliedExpiresAt !== expiresAt;
  return {
    outputs: { origin: authority.origin, repository, 'repository-id': repository, token },
    refresh: changed && next.appliedExpiresAt !== undefined,
    ...(changed ? { async complete() {
      await store.write({ ...next, appliedExpiresAt: expiresAt }, version);
    } } : {}),
  };
}

export default () => ({
  deploymentDependencies: [{
    capability: 'treedx@1',
    providers: ['railway'],
    modes: ['shared'],
    outputs: { origin: 'value', repository: 'value', 'repository-id': 'value', token: 'secret' },
    renewable: true,
    prepare,
  }] as const,
});
