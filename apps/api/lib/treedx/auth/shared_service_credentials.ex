defmodule TreeDx.Auth.SharedServiceCredentials do
  @moduledoc false

  alias TreeDx.{Capabilities, Env, Repos, Store}
  alias TreeDx.Auth.RepositoryCredentials

  @outputs %{"repository" => "value", "token" => "secret"}
  @capabilities ~w(repos:read git:read git:commit workspace:create workspace:write
    files:read files:write files:search)
  @binding ~r/\A[a-f0-9]{64}\z/
  @version ~r/\A1\.\d+\.\d+\z/
  @token ~r/\A[A-Za-z0-9_-]{43}\z/

  def authorize(["Bearer " <> token]) do
    expected = Env.get("SHARED_SERVICE_PROVISIONER_TOKEN")
    tenant = Env.get("TREEDX_BOOTSTRAP_TRUST_TENANT_ID")

    if TreeDx.Auth.mode() == "connected" and is_binary(tenant) and tenant != "" and
         is_binary(expected) and Regex.match?(@token, expected) and
         Plug.Crypto.secure_compare(expected, token) do
      {:ok, tenant}
    else
      :unauthorized
    end
  end

  def authorize(_), do: :unauthorized

  def issue(
        %{
          "version" => 1,
          "bindingId" => binding_id,
          "capability" => "treedx@1",
          "contractVersion" => version,
          "outputs" => @outputs
        } = request,
        tenant
      )
      when map_size(request) == 5 and is_binary(binding_id) and is_binary(version) do
    if Regex.match?(@binding, binding_id) and Regex.match?(@version, version) do
      # A TreeDX node owns its local store. Concurrent retries share one repo and grant revision.
      :global.trans(
        {{__MODULE__, binding_id}, self()},
        fn ->
          provision(binding_id, tenant)
        end,
        [node()]
      )
    else
      :invalid
    end
  end

  def issue(_, _), do: :invalid

  defp provision(binding_id, tenant) do
    name = "binding-" <> binding_id

    with {:ok, %{repo: %{repoId: repo_id}}} <- Repos.register_binding(name, tenant),
         {:ok, grant} <- grant(name, tenant, repo_id),
         {:ok, credential} <- RepositoryCredentials.issue_binding(grant) do
      {:ok,
       %{
         version: 1,
         bindingId: binding_id,
         expiresAt: credential.expiresAt,
         outputs: %{repository: repo_id, token: credential.accessToken}
       }}
    end
  end

  defp grant(id, tenant, repo_id) do
    definition = %{
      "id" => id,
      "actorId" => id,
      "tenantId" => tenant,
      "repoIds" => [repo_id],
      "capabilities" => @capabilities,
      "refs" => ["*"],
      "paths" => ["**"]
    }

    with {:ok, saved} <- Store.get_capability_grant(id) do
      case saved do
        nil ->
          Capabilities.put_grant(definition)

        %{"revokedAt" => nil} ->
          if Map.take(saved, Map.keys(definition)) == definition,
            do: {:ok, saved},
            else: :conflict

        _ ->
          :conflict
      end
    end
  end
end
