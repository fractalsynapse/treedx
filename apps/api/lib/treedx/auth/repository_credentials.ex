defmodule TreeDx.Auth.RepositoryCredentials do
  @moduledoc false

  alias TreeDx.{Capabilities, Env, Store}

  @prefix "treedx_repo_"
  @salt "repository credential v1"
  @max_age 90 * 24 * 60 * 60
  @scope_fields ~w(repoIds capabilities refs paths)
  @grant_fields ~w(id revision actorId tenantId expiresAt) ++ @scope_fields
  @content_capabilities ~w(repos:read git:read git:commit workspace:create workspace:write
    files:read files:write files:search)

  def prefix, do: @prefix

  def issue(principal, grant_id, ttl)
      when is_binary(grant_id) and byte_size(grant_id) in 1..160 and
             is_integer(ttl) and ttl in 1..@max_age do
    now = DateTime.utc_now()

    with true <- TreeDx.Auth.mode() == "connected",
         {:ok, grant} <- Store.get_capability_grant(grant_id),
         %{"repoIds" => [repo_id], "tenantId" => tenant} <- grant,
         true <- principal["tenantId"] == tenant,
         {:ok, %{"tenantId" => ^tenant} = scope} <-
           Capabilities.require_capability(principal, "policy:write", repo_id),
         true <- Capabilities.allowed_repo?(scope, repo_id),
         {:ok, issued} <- sign_content_grant(grant, now, ttl) do
      {:ok, issued}
    else
      {:error, %{code: "auth_not_configured"}} = error ->
        error

      _ ->
        {:error,
         %{code: "permission_denied", message: "An active repository content grant is required."}}
    end
  end

  def issue(_, _, _),
    do:
      {:error,
       %{
         code: "validation_error",
         message: "Use a grant ID and a credential lifetime of 1 to #{@max_age} seconds."
       }}

  # Only the authenticated provisioning service calls this after verifying the saved binding grant.
  def issue_binding(%{"id" => "binding-" <> _} = grant) do
    sign_content_grant(grant, DateTime.utc_now(), @max_age)
  end

  defp sign_content_grant(%{"repoIds" => [repo_id], "id" => grant_id} = grant, now, ttl) do
    with true <- active_content_grant?(grant, now),
         {:ok, secret} <- signing_key() do
      expires = DateTime.add(now, ttl, :second)
      token = Phoenix.Token.sign(secret, @salt, {Map.take(grant, @grant_fields), expires})

      {:ok,
       %{
         accessToken: @prefix <> token,
         tokenType: "Bearer",
         expiresAt: earliest_expiry(expires, grant["expiresAt"]),
         repositoryId: repo_id,
         grantId: grant_id
       }}
    end
  end

  def authenticate(token) do
    now = DateTime.utc_now()

    with {:ok, secret} <- signing_key(),
         {:ok, {%{"id" => grant_id} = signed_grant, %DateTime{} = expires}} <-
           Phoenix.Token.verify(secret, @salt, token, max_age: @max_age),
         :gt <- DateTime.compare(expires, now),
         {:ok, grant} when is_map(grant) <- Store.get_capability_grant(grant_id),
         true <-
           signed_grant == Map.take(grant, @grant_fields) and active_content_grant?(grant, now) do
      {:ok,
       %{
         "actorId" => grant["actorId"],
         "tenantId" => grant["tenantId"],
         "authMode" => "connected",
         "repositoryCredential" => hd(grant["repoIds"]),
         "tokenScope" => Map.take(grant, @scope_fields)
       }}
    else
      _ -> {:error, %{code: "invalid_token", message: "Invalid repository credential."}}
    end
  end

  defp active_content_grant?(
         %{
           "repoIds" => ["repo_" <> repo],
           "capabilities" => [_ | _] = capabilities,
           "refs" => [_ | _],
           "paths" => [_ | _]
         } = grant,
         now
       ) do
    repo != "" and not String.contains?(repo, "*") and
      is_nil(grant["revokedAt"]) and live_expiry?(grant["expiresAt"], now) and
      Enum.all?(capabilities, &(&1 in @content_capabilities))
  end

  defp active_content_grant?(_, _), do: false

  defp live_expiry?(nil, _now), do: true

  defp live_expiry?(value, now) do
    case DateTime.from_iso8601(value) do
      {:ok, expiry, _} -> DateTime.compare(expiry, now) == :gt
      _ -> false
    end
  end

  defp earliest_expiry(expires, nil), do: DateTime.to_iso8601(expires)

  defp earliest_expiry(expires, grant_expiry) do
    {:ok, expiry, _} = DateTime.from_iso8601(grant_expiry)
    if DateTime.before?(expiry, expires), do: grant_expiry, else: DateTime.to_iso8601(expires)
  end

  defp signing_key do
    fallback = String.duplicate("c", 64)

    case Env.get("SECRET_KEY_BASE") do
      key when is_binary(key) and byte_size(key) >= 64 and key != fallback ->
        {:ok, key}

      _ ->
        {:error,
         %{
           code: "auth_not_configured",
           message: "Configure the service secret key base before issuing repository credentials."
         }}
    end
  end
end
