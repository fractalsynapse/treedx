# TreeDX shared repository binding for Platfolio

Deploy the standard TreeDX image as a Platform with its own data volume and
connected authentication. Offer the running app to the same workspace with
capability `treedx` and contract version `1.0.0`. Each consumer environment
requests and selects its own approved binding to that offer. This package
does not create the TreeDX app, a second service, or a volume.

Build the binding package from a reviewed TreeDX checkout with `npm ci`,
`npm test`, and `npm pack --ignore-scripts` in this directory. Use the
[generic locked Cordis profile](https://github.com/fractalsynapse/platfolio/blob/staging/docs/design/29-locked-plugin-profiles.md)
to pin its reviewed artifact for the spoke API and installation worker.
Use one package digest in both processes. The binding offers capability
`treedx@1` in shared mode and returns an HTTPS `origin`, `repository-id`
and a repository-scoped `token`. It also accepts the earlier `repository`
output name for reviewed recipes that already use it.

## Provider authority

Configure a delegated signing key trusted by the TreeDX app's connected
verifier. In the spoke's Vault, put the authority object at the generic
same-spoke dependency authority slot for the approved service publication.
That slot uses this record address:

```text
customer-launch/data/integrations/deployment-dependencies/local/<key>
```

Here `<key>` is the lowercase SHA-256 of the JSON array
`["treedx@1", installationId, serviceId, contractVersion, publicationPlanId]`.
The record contains the exact service `origin`, an administrative
`token` authorized to create repositories and manage grants in this
TreeDX service, and the delegated signer's `issuer`, `audience`, `kid`
and PKCS#8 `key`. Store these through the operator's existing Vault access.
Consumers receive only their repository identity and verified scoped token.

The provider must advertise `workspace:write`. The consumer token only
permits reading, writing, and searching its own content and creating
writable workspaces. Creating or retiring repositories requires separate
provider authority. The binding checks the approved app's exact HTTPS origin
and reconciles the repository and access grant before supplying the outputs.
Reapplying the same binding preserves the repository. A changed provider
identity requires a reviewed transfer. Existing Git history and volumes
belong to the deployed TreeDX app.
