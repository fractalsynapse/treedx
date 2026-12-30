# TreeDX Deploy Runbook

## Share TreeDX in a Platfolio workspace

Install [compose.platfolio.yaml](https://github.com/fractalsynapse/treedx/blob/main/compose.platfolio.yaml) through the
normal Platforms flow. The recipe pins the verified GHCR service manifest by
digest. Use the workspace's shared OpenID Connect issuer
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
`repository` and `token` outputs, Platfolio uses the `treedx-api` service’s
`SHARED_SERVICE_PROVISIONER_TOKEN` to call the TreeDX provisioning endpoint.
The recipe declares it as a service-scoped secret so the spoke can generate
it and keep it in Vault.
TreeDX allocates one managed repository per binding and issues a repository-only
content grant in the configured bootstrap tenant. A retry preserves the
repository and grant. Regular user and operator sign-in still uses shared OIDC.

For clients with pre-existing content or running outside the shared-service
flow, an authorized TreeDX operator can provision a repository directly.

## Publish to the Platfolio preview catalog

Use `compose.platfolio.yaml` with an exact, publicly readable GHCR image
digest. After the Release Gate and candidate sealing pass on that exact
staging revision, push a new `0.0.0-platfolio.auto.<revision>` tag. The
[publication workflow](https://github.com/fractalsynapse/treedx/blob/main/.github/workflows/platfolio-release.yml) sends
the tag to the preview hub with GitHub Actions OIDC. The hub verifies the
tagged recipe and its image before publishing. This tag range skips TreeDX
SDK and OCI tag promotion.

The publisher sets up the delegation once in the hub's Platforms review.
Enable the GitHub integration for the team. Review a setup tag on a revision
that includes the workflow, using `.github/workflows/platfolio-release.yml`
and tag prefix `0.0.0-platfolio.auto.`. Set the repository's
`PLATFOLIO_PREVIEW_TEAM_ID` and `PLATFOLIO_PREVIEW_PLATFORM_ID` Actions
variables from that review. Repeat the review if the authorized workflow
changes. Releases under the delegation need no individual approval, running
spoke, or deployment.

## Provision repository access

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

TreeDX publishes two OCI images to GitHub Container Registry:

- `ghcr.io/fractalsynapse/treedx` is the production API service.
- `ghcr.io/fractalsynapse/treedx-profiler` is the profiling and acceptance
  utility image.

Both images support `linux/amd64` and `linux/arm64`. Verified `main` builds
publish `latest`, and release tags publish the matching semantic version.
Managed release Compose pins the service image by digest. Pulls from private
GHCR packages require credentials with package read access. Existing deployments
can retain their original Docker Hub pins until their next reviewed upgrade.
[OCI release workflow](release-gate.md#oci-image-publishing)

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

The published `ghcr.io/fractalsynapse/treedx` service image uses a slim Debian runtime with a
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

The `ghcr.io/fractalsynapse/treedx-profiler` image is Debian-based and includes the
`treedx_profiler` executable plus profiler scenario, fixture, reliability
budget, and OpenAPI files. Use it for profile and acceptance workloads rather
than as the production API service runtime.
