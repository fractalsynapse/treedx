defmodule TreeDxWeb.SharedServiceCredentialController do
  use Phoenix.Controller, formats: [:json]

  import TreeDxWeb.ControllerHelpers, only: [error: 3]
  alias TreeDx.Auth.SharedServiceCredentials

  def issue(conn, params) do
    conn = put_resp_header(conn, "cache-control", "no-store")

    with {:ok, tenant} <-
           SharedServiceCredentials.authorize(get_req_header(conn, "authorization")),
         {:ok, receipt} <- SharedServiceCredentials.issue(params, tenant) do
      json(conn, receipt)
    else
      :unauthorized ->
        error(conn, 401, %{
          code: "invalid_token",
          message: "A service provisioner credential is required."
        })

      :invalid ->
        error(conn, 422, %{
          code: "validation_error",
          message: "Use the TreeDX shared credential contract."
        })

      _ ->
        error(conn, 409, %{
          code: "conflict",
          message: "TreeDX could not issue credentials for this binding."
        })
    end
  end
end
