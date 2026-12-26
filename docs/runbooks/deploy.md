# TreeDX Deploy Runbook

## Share TreeDX in a Platfolio workspace

Install [compose.platfolio.yaml](../../compose.platfolio.yaml) through the
normal Platforms flow. Use the workspace's shared OpenID Connect issuer
for API authentication. Set `TREEDX_JWT_ISSUER` to that issuer,
`TREEDX_JWKS_URL` to the issuer's discovered `jwks_uri`, and
`TREEDX_JWT_AUDIENCE` to the TreeDX API audience configured in the realm.
The API validates access tokens. Configure an authorized operator with that
audience and a `treedx_tenant_id` claim. Use its subject and tenant in the
bootstrap settings and use `repos:read,repos:write,policy:read,policy:write`
for the bootstrap capabilities. Set a random `TREEDX_SECRET_KEY_BASE` through
the spoke's secret settings.

Offer the running TreeDX app to its workspace as capability `treedx` with
contract version `1.0.0`. Approve the consumer environment's request through
Platfolio's shared-service workflow. When the consumer declares provider-issued
`repository` and `token` outputs, the spoke uses its Vault-backed
`SHARED_SERVICE_PROVISIONER_TOKEN` to call the TreeDX provisioning endpoint.
TreeDX allocates one managed repository per binding and issues a repository-only
content grant in the configured bootstrap tenant. A retry preserves the
repository and grant. Regular user and operator sign-in still uses shared OIDC.

For clients with pre-existing content or running outside the shared-service
flow, an authorized TreeDX operator can provision a repository directly.

For a staging marketplace rehearsal, pin the reviewed source with a
`0.0.0-platfolio.<revision>` tag. Import that exact tag and
`compose.platfolio.yaml` in the spoke. This tag range is reserved for
Platfolio rehearsals and skips TreeDX package promotion.

1. Create a managed repository with `POST /api/v1/repos`, or choose the
   existing repository when the consumer already has content.
2. Use `POST /api/v1/policy/grants` to save a grant with a unique `id` for a
   dedicated consumer actor in the operator's TreeDX tenant. Give it only
   that repository and the content capabilities it needs. A TreeSeed writer uses `repos:read`,
   `git:read`, `git:commit`, `workspace:create`, `workspace:write`,
   `files:read`, `files:write`, and `files:search`. Use `refs` and `paths`
   to scope the grant further. Their defaults allow all refs and paths in
   the selected repository.
3. Use the same policy endpoint with
   `{"repositoryCredential":{"grantId":"<saved grant ID>","ttlSeconds":2592000}}`.
   Save `repositoryCredential.accessToken` in the consumer's Vault-backed
   secret. Map the TreeDX URL and repository ID as ordinary variables.

The operator uses a shared OIDC access token for administration. TreeDX
issues a separate, time-limited bearer credential for the approved workload.
Changing the grant's scope or revoking it invalidates the credential. For
rotation, create a separate grant with a fresh ID, place its credential, verify
the consumer, and revoke the previous grant using `POST /api/v1/policy/refresh`.
[TreeDX API](../api/openapi.yaml)

## Images and service configuration

TreeDX publishes two Docker Hub images:

- `treeseed/treedx`: the stripped production API service image.
- `treeseed/treedx-profiler`: the Debian-based profiling and acceptance
  utility image.

- `treeseed/treedx:latest` and `treeseed/treedx-profiler:latest` are published
  from verified `main` branch updates.
- `treeseed/treedx:<semver>` and `treeseed/treedx-profiler:<semver>` are
  published from verified semantic-version git tags, for example `0.1.0` or
  `1.2.3-alpha.1`.
- Published tags are multi-architecture images for `linux/amd64` and
  `linux/arm64`.
- Release images are built on native GitHub-hosted AMD64 and ARM64 runners,
  verified and profiled independently on each architecture, then assembled into
  one Docker manifest.
- Architecture-specific tags are published alongside the manifest using the
  final tag as the prefix, for example `latest-amd64`, `latest-arm64`,
  `0.1.0-amd64`, and `0.1.0-arm64`.
- Versioned Docker tags come directly from git tags. There is no separate
  version file. Tags with build metadata such as `1.2.3+build.5` are not used
  because Docker tags cannot preserve `+` while keeping the image tag identical
  to the git tag.

1. Configure required runtime variables:
   - `TREEDX_DATA_DIR`
   - `TREEDX_AUTH_MODE`
   - connected auth verifier variables when using connected auth
   - storage and exec backend variables appropriate for the environment
2. Start the service.
3. Probe liveness:

```bash
curl "$TREEDX_URL/api/v1/health"
```

4. Gate traffic on readiness:

```bash
curl "$TREEDX_URL/api/v1/ready"
```

5. Configure metrics scraping:

```text
GET /metrics
```

6. Confirm production logs are JSON and do not contain raw secrets or local
   filesystem paths.

The published `treeseed/treedx` service image uses a slim Debian runtime with a
minimal entrypoint. The entrypoint creates and `chown`s `$TREEDX_DATA_DIR` for
mounted-volume platforms such as Railway, then drops privileges and runs the
TreeDX release as UID/GID `65532:65532`. It intentionally omits profiler source,
profiler binaries, operational test tooling, and the shell `git` binary. Native
repository operations and local/file push paths do not require the shell `git`
binary. If authenticated external Git transport is enabled, provide `git`
through a derived image or a controlled worker environment with the documented
credential-provider settings.

Kubernetes and other mounted-volume deployments should configure:

```yaml
securityContext:
  runAsUser: 65532
  runAsGroup: 65532
  fsGroup: 65532
```

The `treeseed/treedx-profiler` image is Debian-based and includes the
`treedx_profiler` executable plus profiler scenario, fixture, reliability
budget, and OpenAPI files. Use it for profile and acceptance workloads rather
than as the production API service runtime.
