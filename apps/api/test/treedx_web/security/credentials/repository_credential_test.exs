defmodule TreeDxWeb.RepositoryCredentialTest do
  use TreeDxWeb.ConnCase, async: false

  @tenant "workspace"
  @issuer "https://identity.example.test/realms/platfolio-apps"
  @audience "treedx-api"
  @caps ~w(repos:read git:read git:commit workspace:create workspace:write files:read files:write files:search)

  setup do
    jwks = Path.join(TreeDx.Store.data_dir(), "shared-identity-jwks.json")
    key = :public_key.generate_key({:rsa, 2048, 65_537})
    {:RSAPrivateKey, _, modulus, exponent, _, _, _, _, _, _, _} = key
    kid = TreeDx.Ids.short("shared_identity")

    File.write!(
      jwks,
      Jason.encode!(%{keys: [%{kty: "RSA", kid: kid, n: uint(modulus), e: uint(exponent)}]})
    )

    settings = %{
      "TREEDX_AUTH_MODE" => "connected",
      "TREEDX_AUTH_VERIFIER" => "jwks_oidc",
      "TREEDX_JWKS_URL" => "file://" <> jwks,
      "TREEDX_JWT_ISSUER" => @issuer,
      "TREEDX_JWT_AUDIENCE" => @audience,
      "TREEDX_JWT_ALLOWED_ALGS" => "RS256",
      "TREEDX_BOOTSTRAP_TRUST_TENANT_ID" => @tenant,
      "SHARED_SERVICE_PROVISIONER_TOKEN" => encode(:crypto.strong_rand_bytes(32)),
      "SECRET_KEY_BASE" => encode(:crypto.strong_rand_bytes(64))
    }

    previous = Map.new(settings, fn {name, _} -> {name, System.get_env(name)} end)
    System.put_env(settings)

    on_exit(fn ->
      Enum.each(previous, fn
        {name, nil} -> System.delete_env(name)
        {name, value} -> System.put_env(name, value)
      end)
    end)

    {:ok, _} =
      TreeDx.Capabilities.put_grant(%{
        "actorId" => "operator",
        "tenantId" => @tenant,
        "capabilities" => ~w(repos:read repos:write policy:read policy:write)
      })

    %{
      provisioner: settings["SHARED_SERVICE_PROVISIONER_TOKEN"],
      operator: oidc_token(key, kid, @audience),
      wrong_audience: oidc_token(key, kid, "another-api")
    }
  end

  test "shared OIDC authorizes an operator to provision a repository and issue a scoped workload credential",
       %{operator: operator, wrong_audience: wrong_audience} do
    repo = create_repo(operator, "content")
    other = create_repo(operator, "other")

    definition = %{
      "actorId" => "content-reader-writer",
      "tenantId" => @tenant,
      "repoIds" => [repo],
      "capabilities" => @caps,
      "refs" => ["*"],
      "paths" => ["**"]
    }

    id = grant(operator, definition)["id"]
    grant(operator, %{definition | "repoIds" => [other], "capabilities" => ["repos:read"]})

    assert json_response(issue(wrong_audience, id), 401)["ok"] == false
    assert json_response(issue(operator, id, 7_776_001), 422)["ok"] == false

    issued = issue(operator, id)
    assert get_resp_header(issued, "cache-control") == ["no-store"]
    credential = json_response(issued, 200)["repositoryCredential"]
    assert credential["repositoryId"] == repo
    assert credential["grantId"] == id
    token = credential["accessToken"]

    assert json_response(authed(token) |> get("/api/v1/repos/#{repo}"), 200)["repoId"] == repo
    assert json_response(authed(token) |> get("/api/v1/repos/#{other}"), 403)["ok"] == false
    assert json_response(issue(token, id), 403)["ok"] == false

    workspace =
      authed(token)
      |> post("/api/v1/repos/#{repo}/workspaces", %{
        baseRef: "refs/heads/main",
        branchName: "refs/heads/books",
        mode: "writable",
        allowedPaths: ["books/**"]
      })
      |> json_response(200)

    workspace_id = workspace["workspaceId"]
    update = "/api/v1/workspaces/#{workspace_id}/files?path=books/first.md"

    assert json_response(authed(token) |> put(update, %{"content" => "# Exact edition\n"}), 200)[
             "ok"
           ]

    assert json_response(authed(token) |> get(update), 200)["content"] == "# Exact edition\n"

    assert json_response(
             authed(token)
             |> post("/api/v1/workspaces/#{workspace_id}/commit", %{
               "message" => "Verify exact content"
             }),
             200
           )["commitSha"]

    assert json_response(
             authed(operator)
             |> post("/api/v1/policy/refresh", %{"revocations" => [%{"id" => id}]}),
             200
           )["refreshed"]

    assert json_response(issue(operator, id), 403)["ok"] == false
    assert json_response(authed(token) |> get("/api/v1/repos/#{repo}"), 401)["ok"] == false

    authed(operator)
    |> post("/api/v1/policy/grants", Map.put(definition, "id", id))
    |> json_response(200)

    replacement = json_response(issue(operator, id), 200)["repositoryCredential"]["accessToken"]
    assert json_response(authed(token) |> get("/api/v1/repos/#{repo}"), 401)["ok"] == false

    assert json_response(authed(replacement) |> get("/api/v1/repos/#{repo}"), 200)["repoId"] ==
             repo
  end

  test "the issue path requires a single repository content grant in the issuer's tenant", %{
    operator: operator
  } do
    repo = create_repo(operator, "content")

    definition = %{
      "actorId" => "candidate",
      "tenantId" => @tenant,
      "repoIds" => [repo],
      "capabilities" => ["repos:read"],
      "refs" => ["*"],
      "paths" => ["**"]
    }

    for overrides <- [
          %{"repoIds" => ["*"]},
          %{"capabilities" => ["repos:read", "policy:write"]},
          %{"tenantId" => "another-tenant"},
          %{"expiresAt" => "2000-01-01T00:00:00Z"}
        ] do
      id = grant(operator, Map.merge(definition, overrides))["id"]
      assert json_response(issue(operator, id), 403)["ok"] == false
    end
  end

  test "an approved service binding provisions a private repository and reuses its grant on retries",
       %{operator: operator, provisioner: provisioner} do
    path = "/.well-known/shared-service-credentials"
    binding = :crypto.strong_rand_bytes(32) |> Base.encode16(case: :lower)

    request = %{
      version: 1,
      bindingId: binding,
      capability: "treedx@1",
      contractVersion: "1.0.0",
      outputs: %{repository: "value", token: "secret"}
    }

    assert json_response(authed(operator) |> post(path, request), 401)["ok"] == false

    assert json_response(
             authed(provisioner) |> post(path, Map.put(request, :roles, ["admin"])),
             422
           )["ok"] == false

    assert json_response(authed(provisioner) |> get("/api/v1/repos"), 401)["ok"] == false

    provisioned = authed(provisioner) |> post(path, request)
    assert get_resp_header(provisioned, "cache-control") == ["no-store"]
    first = json_response(provisioned, 200)
    assert first["bindingId"] == binding

    retry = authed(provisioner) |> post(path, request) |> json_response(200)
    %{"repository" => repository, "token" => credential} = first["outputs"]
    assert retry["outputs"]["repository"] == repository

    other = create_repo(operator, "separate-storage")
    visible = authed(credential) |> get("/api/v1/repos") |> json_response(200)
    assert Enum.map(visible["repos"], & &1["repoId"]) == [repository]
    assert json_response(authed(credential) |> get("/api/v1/repos/#{other}"), 403)["ok"] == false
    assert json_response(issue(credential, "binding-" <> binding), 403)["ok"] == false

    assert json_response(authed(credential) |> get("/api/v1/repos/#{repository}"), 200)["repoId"] ==
             repository

    workspace =
      authed(credential)
      |> post("/api/v1/repos/#{repository}/workspaces", %{
        baseRef: "refs/heads/main",
        branchName: "refs/heads/books",
        mode: "writable",
        allowedPaths: ["books/**"]
      })
      |> json_response(200)

    file = "/api/v1/workspaces/#{workspace["workspaceId"]}/files?path=books/first.md"
    contents = "# Exact managed edition\n"
    assert json_response(authed(credential) |> put(file, %{"content" => contents}), 200)["ok"]

    assert json_response(authed(retry["outputs"]["token"]) |> get(file), 200)["content"] ==
             contents

    assert json_response(
             authed(operator)
             |> post("/api/v1/policy/refresh", %{
               "revocations" => [%{"id" => "binding-" <> binding}]
             }),
             200
           )["refreshed"]

    assert json_response(authed(provisioner) |> post(path, request), 409)["ok"] == false
    assert json_response(authed(credential) |> get(file), 401)["ok"] == false
  end

  defp grant(token, scope) do
    authed(token)
    |> post("/api/v1/policy/grants", Map.put(scope, "id", TreeDx.Ids.short("grant")))
    |> json_response(200)
    |> Map.fetch!("grant")
  end

  defp create_repo(token, name) do
    authed(token)
    |> post("/api/v1/repos", %{
      repositoryName: name,
      source: %{type: "empty"},
      placement: %{mode: "local"}
    })
    |> json_response(200)
    |> get_in(["repo", "repoId"])
  end

  defp issue(operator, id, ttl \\ 3600) do
    authed(operator)
    |> post("/api/v1/policy/grants", %{
      "repositoryCredential" => %{"grantId" => id, "ttlSeconds" => ttl}
    })
  end

  defp authed(token), do: build_conn() |> put_req_header("authorization", "Bearer " <> token)

  defp oidc_token(key, kid, audience) do
    header = Jason.encode!(%{alg: "RS256", kid: kid, typ: "JWT"})

    claims =
      Jason.encode!(%{
        sub: "operator",
        iss: @issuer,
        aud: audience,
        exp: System.system_time(:second) + 600,
        treedx_tenant_id: @tenant
      })

    input = encode(header) <> "." <> encode(claims)
    input <> "." <> encode(:public_key.sign(input, :sha256, key))
  end

  defp uint(integer), do: encode(:binary.encode_unsigned(integer))
  defp encode(bytes), do: Base.url_encode64(bytes, padding: false)
end
