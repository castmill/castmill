defmodule Castmill.Devices do
  @moduledoc """
  The Devices context.
  """
  import Ecto.Query, warn: false
  import Argon2
  require Logger

  alias Castmill.Organizations.Organization
  alias Castmill.Repo
  alias Castmill.Devices.Device
  alias Castmill.Devices.DevicesRegistrations
  alias Castmill.Devices.DevicesRegistrationClaim
  alias Castmill.Devices.DevicesEvents

  alias Castmill.Protocol.Access
  alias Castmill.QueryHelpers
  alias Castmill.Notifications.Events

  alias CastmillWeb.Endpoint

  defimpl Access, for: Device do
    def canAccess(_device, user, _action) do
      if is_nil(user) do
        {:error, "No user provided"}
      else
        {:ok, true}
      end
    end
  end

  @doc """
  Creates a device.
  """
  def create_device(attrs \\ %{}, opts \\ []) do
    organization_id = Map.get(attrs, "organization_id") || Map.get(attrs, :organization_id)

    insert = fn ->
      # The network check comes first: when the network has a limit it locks
      # the network row, which also serializes the organization count below.
      with :ok <- check_network_device_limit(organization_id),
           :ok <- check_device_quota(organization_id) do
        %Device{}
        |> Device.changeset(attrs)
        |> Castmill.Resources.Creator.put(opts)
        |> Repo.insert()
      end
    end

    # The network limit check locks the network row until the device is
    # inserted, so it needs a transaction; registration already runs in one.
    if Repo.in_transaction?() do
      insert.()
    else
      Repo.transaction(fn ->
        case insert.() do
          {:ok, device} -> device
          {:error, reason} -> Repo.rollback(reason)
        end
      end)
    end
  end

  @doc """
  Returns an `%Ecto.Changeset{}` for tracking device changes.

  ## Examples

      iex> change_device(user)
      %Ecto.Changeset{data: %Device{}}

  """
  def change_device(%Device{} = device, attrs \\ %{}) do
    Device.changeset(device, attrs)
  end

  @doc """
    Gets a device
  """
  def get_device(id) when is_binary(id) and byte_size(id) == 36 do
    Device
    |> where(id: ^id)
    |> Repo.one()
  end

  def get_device(_), do: nil

  # compute online based on last_online date and online status
  # If online is false, then the device is offline
  # If online is true, and last_online is more than 1 minute ago, then the device is offline
  def set_devices_online(devices) do
    current_time = DateTime.utc_now()

    Enum.map(devices, fn device ->
      Map.update!(device, :online, fn online ->
        online && check_online_within_minute(device.last_online, current_time)
      end)
    end)
  end

  defp check_online_within_minute(nil, _current_time), do: false

  defp check_online_within_minute(last_online, current_time) do
    one_minute_ago = DateTime.add(current_time, -60, :second)
    DateTime.compare(last_online, one_minute_ago) == :gt
  end

  @doc """
  Returns the list of devices for a given organization.

  Excludes token.

  ## Examples

      iex> list_devices()
      [%Device{}, ...]
  """
  def list_devices(%{
        organization_id: organization_id,
        search: search,
        page: page,
        page_size: page_size
      }) do
    offset = if is_nil(page_size), do: 0, else: max((page - 1) * page_size, 0)

    Device.base_query()
    |> Organization.where_org_id(organization_id)
    |> QueryHelpers.where_name_like(search)
    |> Ecto.Query.order_by([d], asc: d.name)
    |> Ecto.Query.limit(^page_size)
    |> Ecto.Query.offset(^offset)
    |> Repo.all()
    |> Enum.map(&Map.drop(&1, [:token, :token_hash]))
  end

  def list_devices(%{organization_id: organization_id}) do
    list_devices(%{organization_id: organization_id, search: nil, page: 1, page_size: nil})
  end

  def list_devices(%{page: page, page_size: page_size}) do
    list_devices(%{organization_id: nil, page: page, page_size: page_size, search: nil})
  end

  def list_devices(%{search: search}) do
    list_devices(%{organization_id: nil, search: search, page: 1, page_size: nil})
  end

  def list_devices(_params) do
    list_devices(%{organization_id: nil, search: nil, page: 1, page_size: nil})
  end

  def list_devices() do
    Repo.all(Device)
    |> Enum.map(&Map.drop(&1, [:token, :token_hash]))
  end

  def count_devices(%{organization_id: organization_id, search: search}) do
    Device.base_query()
    |> Organization.where_org_id(organization_id)
    |> QueryHelpers.where_name_like(search)
    |> Repo.aggregate(:count, :id)
  end

  def count_devices(%{organization_id: organization_id}) do
    count_devices(%{organization_id: organization_id, search: nil})
  end

  def count_devices(%{search: search}) do
    count_devices(%{organization_id: nil, search: search})
  end

  def count_devices(_params) do
    count_devices(%{organization_id: nil, search: nil})
  end

  @doc """
    Mark a device as online. Sets the online field as well as the last_online field.
  """
  def mark_online(device_id, ip) do
    last_online = DateTime.utc_now() |> DateTime.truncate(:second)

    # The address is unknown when the socket had no peer data.
    attrs =
      if is_binary(ip),
        do: %{online: true, last_online: last_online, last_ip: ip},
        else: %{online: true, last_online: last_online}

    case fast_update_device(device_id, attrs) do
      {:ok, _} -> {:ok, last_online}
      error -> error
    end
  end

  @doc """
    Mark a device as offline. Sets the online field as well as the last_online field.
  """
  def mark_offline(device_id, token_hash) do
    last_online = DateTime.utc_now() |> DateTime.truncate(:second)
    query = from(d in Device, where: d.id == ^device_id and d.token_hash == ^token_hash)

    case Repo.update_all(query, set: [online: false, last_online: last_online]) do
      {1, _} -> {:ok, last_online}
      _ -> {:error, :stale_device}
    end
  end

  @doc """
    Fast device update without validations.
  """
  def fast_update_device(id, attrs) do
    # Convert the map `attrs` to a keyword list if it's not already
    updates = Enum.into(attrs, [])

    query = from(d in Device, where: d.id == ^id)

    case Repo.update_all(query, set: updates) do
      {1, nil} -> {:ok, nil}
      _ -> {:error, "Failed to update device"}
    end
  end

  @doc """
    Updates a device.
  """
  def update_device(%Device{} = device, attrs) do
    if Map.has_key?(attrs, :token) or Map.has_key?(attrs, "token") do
      attrs = Map.drop(attrs, [:token, "token"])

      device
      |> Device.update_changeset(attrs)
      |> Ecto.Changeset.add_error(:token, "cannot be changed through device updates")
      |> then(&{:error, &1})
    else
      device
      |> Device.update_changeset(attrs)
      |> Repo.update()
    end
  end

  # Pincodes: 10 symbols out of 35 (no 0, so it isn't read as O), drawn
  # uniformly from :crypto.strong_rand_bytes/1.
  @pincode_symbols List.to_tuple(~c"123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ")
  @pincode_length 10
  # The largest multiple of 35 that fits in a byte (35 * 7). Bytes at or above
  # it are dropped, so every symbol is equally likely (no modulo bias).
  @pincode_byte_limit 245
  # Inserts retried when a new pincode or hardware id collides.
  @registration_attempts 3
  # A registration blocks requests without its secret (R3) while it is valid
  # (`expires_at`), younger than its maximum age, and recently kept alive: a
  # listening player refreshes `updated_at` every 60 s, and a new one has
  # `grace_seconds/0` to join. A node that died without running
  # RegisterChannel.terminate/2 leaves `expires_at` up to an hour ahead; the
  # stale `updated_at` frees the hardware id anyway.
  @registration_keepalive_seconds 150

  @doc "A random pincode: #{@pincode_length} symbols out of #{tuple_size(@pincode_symbols)}."
  def random_pincode, do: random_pincode(<<>>)

  defp random_pincode(acc) when byte_size(acc) >= @pincode_length,
    do: binary_part(acc, 0, @pincode_length)

  defp random_pincode(acc) do
    symbols =
      for <<byte <- :crypto.strong_rand_bytes(16)>>, byte < @pincode_byte_limit, into: <<>> do
        <<elem(@pincode_symbols, rem(byte, tuple_size(@pincode_symbols)))>>
      end

    random_pincode(acc <> symbols)
  end

  defp random_registration_secret do
    :crypto.strong_rand_bytes(32) |> Base.url_encode64(padding: false)
  end

  @doc """
  Creates or renews the pending registration of a hardware id
  (`POST /registrations`). The rules (see "Registration, pincodes and
  recovery" in `agents/systems/CASTMILL-OS.md`):

    * R1: no registration, or one that is no longer live (`expires_at` has
      passed): a new one with a new id, secret and pincode.
    * R2: a live registration whose id and secret the caller presents: a new
      pincode, the same id and secret, and its maximum age starts again.
    * R3: a live registration, without its secret: `{:error,
      {:registration_in_use, retry_after_seconds}}`. Nothing changes and no
      pincode is returned.

  Returns `{:ok, registration}` with the plain secret in its virtual `secret`
  field.

  Options: `registration_id` and `registration_secret`, as the player got
  them.
  """
  def create_device_registration(%{hardware_id: _, device_ip: _} = attrs, opts \\ []) do
    do_create_device_registration(attrs, opts, @registration_attempts)
  end

  defp do_create_device_registration(attrs, opts, attempts_left) do
    case Repo.transaction(fn -> upsert_registration(attrs, opts) end) do
      {:error, %Ecto.Changeset{} = changeset} = error ->
        # A retry draws a new pincode (a given one, as in tests, included).
        if attempts_left > 1 and collision?(changeset),
          do: do_create_device_registration(Map.delete(attrs, :pincode), opts, attempts_left - 1),
          else: error

      result ->
        result
    end
  end

  # A pincode in use, or another request inserting the same hardware id.
  defp collision?(%Ecto.Changeset{errors: errors}) do
    Enum.any?(errors, fn {field, {_msg, meta}} ->
      field in [:pincode, :hardware_id] and meta[:constraint] == :unique
    end)
  end

  defp upsert_registration(attrs, opts) do
    hardware_id = attrs.hardware_id
    now = DateTime.utc_now() |> DateTime.truncate(:second)
    lock_registration_hardware_id(hardware_id)

    existing =
      DevicesRegistrations
      |> where([r], r.hardware_id == ^hardware_id)
      |> lock("FOR UPDATE")
      |> Repo.one()

    cond do
      # R1
      not registration_in_use?(existing, now) ->
        if live_registration_claim?(hardware_id, now),
          do: Repo.rollback({:registration_in_use, DevicesRegistrations.grace_seconds()})

        if existing, do: Repo.delete!(existing)
        # No device has this hardware id (it was removed, or never claimed):
        # an older claim of it no longer applies.
        delete_registration_claims(hardware_id)
        insert_registration(attrs)

      # R2. The issue time (inserted_at) stays: a registration lives at most
      # `max_age_seconds/0` from issue, whoever holds its secret.
      registration_owner?(existing, opts) ->
        existing
        |> DevicesRegistrations.changeset(Map.put(attrs, :pincode, random_pincode()))
        |> Ecto.Changeset.put_change(
          :expires_at,
          DateTime.add(now, DevicesRegistrations.ttl_seconds())
        )
        |> Repo.update()
        |> case do
          {:ok, registration} -> %{registration | secret: opts[:registration_secret]}
          {:error, changeset} -> Repo.rollback(changeset)
        end

      # R3
      true ->
        retry_after =
          existing.expires_at
          |> DateTime.diff(now)
          |> min(@registration_keepalive_seconds - DateTime.diff(now, existing.updated_at))
          |> min(DevicesRegistrations.grace_seconds())
          |> max(1)

        Repo.rollback({:registration_in_use, retry_after})
    end
  end

  defp registration_in_use?(nil, _now), do: false

  defp registration_in_use?(%DevicesRegistrations{} = registration, now) do
    DateTime.compare(registration.expires_at, now) == :gt and
      DateTime.diff(now, registration.inserted_at) < DevicesRegistrations.max_age_seconds() and
      DateTime.diff(now, registration.updated_at) < @registration_keepalive_seconds
  end

  defp insert_registration(attrs) do
    secret = random_registration_secret()

    %DevicesRegistrations{
      pincode: random_pincode(),
      secret_hash: DevicesRegistrations.hash_secret(secret)
    }
    |> DevicesRegistrations.changeset(attrs)
    |> Repo.insert()
    |> case do
      {:ok, registration} -> %{registration | secret: secret}
      {:error, changeset} -> Repo.rollback(changeset)
    end
  end

  defp registration_owner?(registration, opts) do
    with id when is_binary(id) <- opts[:registration_id],
         true <- id == registration.id do
      DevicesRegistrations.secret_matches?(registration, opts[:registration_secret])
    else
      _ -> false
    end
  end

  @doc "The pending registration with this id and secret, or nil."
  def get_device_registration_by_secret(id, secret) when is_binary(id) and is_binary(secret) do
    with {:ok, id} <- Ecto.UUID.cast(id),
         %DevicesRegistrations{} = registration <- Repo.get_by(DevicesRegistrations, id: id),
         true <- DevicesRegistrations.secret_matches?(registration, secret) do
      registration
    else
      _ -> nil
    end
  end

  def get_device_registration_by_secret(_id, _secret), do: nil

  @doc """
  Records that the requester of a registration listens on
  `registration:<id>`: from now on nobody can listen on the legacy
  `register:<hardware_id>` topic for it.
  """
  def bind_device_registration(%DevicesRegistrations{secret_bound_at: nil, id: id}) do
    now = DateTime.utc_now() |> DateTime.truncate(:second)

    DevicesRegistrations
    |> where([r], r.id == ^id and is_nil(r.secret_bound_at))
    |> Repo.update_all(set: [secret_bound_at: now])

    :ok
  end

  def bind_device_registration(_registration), do: :ok

  @doc """
  Keeps a pincode valid while the device that shows it is listening: its
  expiry moves to `DevicesRegistrations.ttl_seconds/0` from now, even when it
  had already expired (e.g. the device slept or was offline).

  Returns `:ok`, `:too_old` when the pincode is older than
  `DevicesRegistrations.max_age_seconds/0` and the device should ask for a new
  one, or `:not_found` when the pincode was claimed or replaced.

  Options:

    * `:max_age` - when `false`, the pincode is extended whatever its age, so
      `:too_old` is never returned. For players that cannot ask for a new
      pincode. Defaults to `true`.
  """
  def extend_device_registration(hardware_id, pincode, opts \\ [])

  def extend_device_registration(hardware_id, pincode, opts)
      when is_binary(hardware_id) and is_binary(pincode) do
    DevicesRegistrations
    |> where([d], d.hardware_id == ^hardware_id and d.pincode == ^String.upcase(pincode))
    |> extend_registration(opts)
  end

  def extend_device_registration(_hardware_id, _pincode, _opts), do: :not_found

  @doc """
  `extend_device_registration/3` for a player listening on
  `registration:<id>`: the registration keeps its id when it gets a new
  pincode (rule R2).
  """
  def extend_device_registration_by_id(id, opts \\ [])

  def extend_device_registration_by_id(id, opts) when is_binary(id) do
    DevicesRegistrations
    |> where([d], d.id == ^id)
    |> extend_registration(opts)
  end

  def extend_device_registration_by_id(_id, _opts), do: :not_found

  defp extend_registration(registration, opts) do
    now = DateTime.utc_now() |> DateTime.truncate(:second)

    extendable =
      if Keyword.get(opts, :max_age, true) do
        oldest = DateTime.add(now, -DevicesRegistrations.max_age_seconds())
        where(registration, [d], d.inserted_at > ^oldest)
      else
        registration
      end

    {count, _} =
      Repo.update_all(extendable,
        set: [expires_at: DateTime.add(now, DevicesRegistrations.ttl_seconds()), updated_at: now]
      )

    cond do
      count > 0 -> :ok
      Repo.exists?(registration) -> :too_old
      true -> :not_found
    end
  end

  @doc """
  The player that showed a registration's pincode stopped listening (its
  socket closed): the registration may be replaced after
  `DevicesRegistrations.grace_seconds/0`, unless a player listens again
  before. `{:id, id}` or `{:pincode, hardware_id, pincode}`.
  """
  def release_device_registration({:id, id}) when is_binary(id) do
    DevicesRegistrations |> where([d], d.id == ^id) |> release_registration()
  end

  def release_device_registration({:pincode, hardware_id, pincode})
      when is_binary(hardware_id) and is_binary(pincode) do
    DevicesRegistrations
    |> where([d], d.hardware_id == ^hardware_id and d.pincode == ^String.upcase(pincode))
    |> release_registration()
  end

  def release_device_registration(_), do: :ok

  defp release_registration(query) do
    grace_end =
      DateTime.utc_now()
      |> DateTime.add(DevicesRegistrations.grace_seconds())
      |> DateTime.truncate(:second)

    query
    |> where([d], d.expires_at > ^grace_end)
    |> Repo.update_all(set: [expires_at: grace_end])

    :ok
  end

  @doc "Whether a device with this hardware id is registered."
  def device_with_hardware_id?(hardware_id) when is_binary(hardware_id) do
    Device |> where([d], d.hardware_id == ^hardware_id) |> Repo.exists?()
  end

  @doc """
    Gets a device registration.
  """
  def get_devices_registration(hardware_id, pincode) when is_binary(pincode) do
    # Normalize pincode to uppercase for case-insensitive comparison
    normalized_pincode = String.upcase(pincode)

    DevicesRegistrations
    |> where([d], d.hardware_id == ^hardware_id and d.pincode == ^normalized_pincode)
    |> Repo.one()
  end

  def get_devices_registration(_hardware_id, _pincode), do: nil

  def get_devices_registration(pincode) when is_binary(pincode) do
    # Normalize pincode to uppercase for case-insensitive comparison
    normalized_pincode = String.upcase(pincode)

    DevicesRegistrations
    |> where([d], d.pincode == ^normalized_pincode)
    |> Repo.one()
  end

  def get_devices_registration(_pincode), do: nil

  @doc """
  Registers a device.

  Perform the following steps inside a transaction:
    Check if there is a devices registration with the given pincode.
    If there is, create a new device and delete the register.
    If there is not, return an error.
    If there is a register, but the pincode is expired, return an error.
    Optionally, add a default channel to the device based on the `add_default_channel` option.
  """
  def register_device(organization_id, pincode, attrs \\ %{}, opts \\ %{})

  def register_device(organization_id, pincode, attrs, opts) when is_binary(pincode) do
    case do_register_device(organization_id, pincode, attrs, opts) do
      {:ok, {%Device{} = device, token, registration}} ->
        # After the commit: a player must never get the token of a device
        # that was rolled back.
        broadcast_registered(device, token, registration)
        # A removed device registered again: link its Andromote installation.
        Castmill.Andromote.relink_device(device)
        {:ok, {device, token}}

      other ->
        other
    end
  end

  def register_device(_organization_id, _pincode, _attrs, _opts) do
    {:error, :invalid_pincode}
  end

  defp do_register_device(organization_id, pincode, attrs, opts) do
    Repo.transaction(fn ->
      # Make pincode comparison case-insensitive
      normalized_pincode = String.upcase(pincode)

      candidate =
        DevicesRegistrations
        |> where([r], r.pincode == ^normalized_pincode)
        |> Repo.one()

      if candidate,
        do: lock_registration_hardware_id(candidate.hardware_id)

      devices_registration =
        if candidate do
          DevicesRegistrations
          |> where([r], r.pincode == ^normalized_pincode)
          |> lock("FOR UPDATE")
          |> Repo.one()
        end

      if devices_registration do
        case DateTime.compare(devices_registration.expires_at, DateTime.utc_now()) do
          :lt ->
            # expires_at is before utc_now()
            # Handle the expired logic here
            Repo.rollback(:pincode_expired)

          _ ->
            handle_non_expired_device(devices_registration, organization_id, opts, attrs)
        end
      else
        Repo.rollback(:invalid_pincode)
      end
    end)
  end

  defp handle_non_expired_device(devices_registration, organization_id, opts, attrs) do
    token = generate_token()

    registration_fields =
      devices_registration
      |> Map.from_struct()
      |> Map.drop([
        :__meta__,
        :id,
        :secret,
        :secret_hash,
        :secret_bound_at,
        :pincode,
        :expires_at,
        :inserted_at,
        :updated_at
      ])

    params =
      Map.merge(
        %{
          organization_id: organization_id,
          token: token,
          last_online: DateTime.utc_now(),
          last_ip: devices_registration.device_ip
        },
        registration_fields
      )

    with {:ok, _} <- Repo.delete(devices_registration),
         {:ok, device} <-
           create_device(Map.merge(params, attrs),
             created_by_id: Map.get(opts, :created_by_id)
           ) do
      add_channel_option = Map.get(opts, :add_default_channel, false)

      if add_channel_option do
        with {:ok, channel} <- create_default_channel(device),
             {:ok, _} <- add_channel(device.id, channel.id) do
          {:ok, channel}
        else
          {:error, changeset} -> Repo.rollback(changeset)
        end
      end

      record_registration_claim(devices_registration, device)

      {Map.drop(device, [:token, :token_hash]), token, devices_registration}
    else
      {:error, changeset} -> Repo.rollback(changeset)
    end
  end

  # A player can miss the claim's device:registered (its socket was
  # reconnecting, or it was between the leave and the rejoin of a pincode
  # renewal). For `DevicesRegistrationClaim.handoff_seconds/0` after the
  # claim, the requester of the registration can still get credentials
  # (`reissue_claimed_registration/1`).
  defp record_registration_claim(%DevicesRegistrations{id: id} = registration, device)
       when is_binary(id) do
    delete_registration_claims(registration.hardware_id)

    %DevicesRegistrationClaim{
      id: id,
      hardware_id: registration.hardware_id,
      pincode: registration.pincode,
      secret_hash: registration.secret_hash,
      secret_bound_at: registration.secret_bound_at,
      token_hash: device.token_hash,
      device_id: device.id,
      claimed_at: DateTime.utc_now() |> DateTime.truncate(:second)
    }
    |> Repo.insert!()
  end

  defp record_registration_claim(_registration, _device), do: :ok

  defp delete_registration_claims(hardware_id) do
    DevicesRegistrationClaim
    |> where([c], c.hardware_id == ^hardware_id)
    |> Repo.delete_all()
  end

  defp lock_registration_hardware_id(hardware_id) do
    Repo.query!(
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      ["device-registration:" <> hardware_id]
    )
  end

  defp live_registration_claim?(hardware_id, now) do
    oldest =
      now
      |> DateTime.add(-DevicesRegistrationClaim.handoff_seconds())
      |> DateTime.truncate(:second)

    DevicesRegistrationClaim
    |> where([c], c.hardware_id == ^hardware_id and c.claimed_at > ^oldest)
    |> lock("FOR UPDATE")
    |> Repo.one()
    |> is_struct()
  end

  @doc """
  Gives a new token to the player that asked for a registration that was
  claimed while it wasn't listening, once and within
  `DevicesRegistrationClaim.handoff_seconds/0` of the claim. The player
  proves it is the requester with:

    * `{:secret, registration_id, secret}`: the registration's secret.
    * `{:pincode, hardware_id, pincode}`: the claimed pincode, only for a
      registration that no player bound to its secret (players from before
      secrets, on `register:<hardware_id>`).

  The owner's claim authorized the device; this only delivers its
  credentials, and only while the device still has the token generation
  recorded by the claim. The replaced token stops working (it reached nobody,
  or a socket that joined with it is closed, as after a recovery).

  Returns `{:ok, device}` with the plain token in `device.token`, or
  `:error`.
  """
  def reissue_claimed_registration(proof) do
    oldest =
      DateTime.utc_now()
      |> DateTime.add(-DevicesRegistrationClaim.handoff_seconds())
      |> DateTime.truncate(:second)

    with %DevicesRegistrationClaim{} = candidate <- find_claim(proof, oldest) do
      result =
        Repo.transaction(fn ->
          # All token-generation changes lock the device before its claim.
          # This order is shared with joins and recovery to avoid deadlocks.
          device =
            Device
            |> where([d], d.id == ^candidate.device_id)
            |> lock("FOR UPDATE")
            |> Repo.one()

          claim = lock_claim(candidate.id, oldest)

          with %Device{} = device <- device,
               %DevicesRegistrationClaim{} = claim <- claim,
               true <- claim.device_id == device.id,
               true <- claim_proof_matches?(claim, proof),
               true <- is_binary(claim.token_hash) and claim.token_hash == device.token_hash do
            previous_token_hash = device.token_hash
            Repo.delete!(claim)
            token = generate_token()

            case device |> Device.credential_changeset(token) |> Repo.update() do
              {:ok, updated} ->
                insert_event(%{
                  device_id: device.id,
                  type: "i",
                  code: "registration_resent",
                  msg: "Credentials sent again to the player that showed the claimed pincode"
                })

                %{device: %{updated | token: token}, previous_token_hash: previous_token_hash}

              {:error, _changeset} ->
                Repo.rollback(:error)
            end
          else
            _ -> Repo.rollback(:error)
          end
        end)

      case result do
        {:ok, %{device: device, previous_token_hash: previous_token_hash}} ->
          Logger.info("registration credentials resent device=#{device.id}")
          revoke_device_sockets(device.id, previous_token_hash)
          {:ok, device}

        _ ->
          :error
      end
    else
      _ -> :error
    end
  end

  defp find_claim({:secret, id, secret}, oldest) when is_binary(id) and is_binary(secret) do
    case Ecto.UUID.cast(id) do
      {:ok, id} ->
        DevicesRegistrationClaim
        |> where([c], c.id == ^id and c.claimed_at > ^oldest)
        |> Repo.one()

      :error ->
        nil
    end
  end

  defp find_claim({:pincode, hardware_id, pincode}, oldest)
       when is_binary(hardware_id) and is_binary(pincode) do
    DevicesRegistrationClaim
    |> where(
      [c],
      c.hardware_id == ^hardware_id and c.pincode == ^String.upcase(pincode) and
        is_nil(c.secret_bound_at) and c.claimed_at > ^oldest
    )
    |> Repo.one()
  end

  defp find_claim(_proof, _oldest), do: nil

  defp lock_claim(id, oldest) do
    DevicesRegistrationClaim
    |> where([c], c.id == ^id and c.claimed_at > ^oldest)
    |> lock("FOR UPDATE")
    |> Repo.one()
  end

  defp claim_proof_matches?(%DevicesRegistrationClaim{secret_hash: hash}, {:secret, _, secret})
       when is_binary(hash),
       do: Plug.Crypto.secure_compare(hash, DevicesRegistrations.hash_secret(secret))

  defp claim_proof_matches?(
         %DevicesRegistrationClaim{hardware_id: hardware_id, pincode: claimed_pincode} = claim,
         {:pincode, hardware_id, pincode}
       ) do
    is_nil(claim.secret_bound_at) and claimed_pincode == String.upcase(pincode)
  end

  defp claim_proof_matches?(_claim, _proof), do: false

  @doc """
  Deletes the claims older than `DevicesRegistrationClaim.handoff_seconds/0`
  (`Castmill.Workers.RecoveryWindowSweep`). Lookups ignore them anyway.
  """
  def purge_registration_claims(now \\ DateTime.utc_now()) do
    oldest = DateTime.add(now, -DevicesRegistrationClaim.handoff_seconds())

    {count, _} =
      DevicesRegistrationClaim
      |> where([c], c.claimed_at <= ^oldest)
      |> Repo.delete_all()

    count
  end

  @doc "The `device:registered` payload for a player: its credentials."
  def registered_payload(%Device{} = device, token) do
    organization = Castmill.Organizations.get_organization(device.organization_id)

    network =
      if organization && organization.network_id,
        do: Castmill.Networks.get_network(organization.network_id),
        else: nil

    %{
      device: %{
        id: device.id,
        name: device.name,
        token: token,
        organizationName: organization && organization.name,
        networkName: network && network.name
      }
    }
  end

  # The token goes to the player that asked for the registration: on
  # registration:<id> (only its requester knows the id), and on the legacy
  # register:<hardware_id> topic only for players that never bound the
  # registration, and there only to sockets that joined with this pincode
  # (CastmillWeb.RegisterChannel filters on it).
  defp broadcast_registered(device, token, registration) do
    payload = registered_payload(device, token)

    if registration.id do
      Endpoint.broadcast("registration:#{registration.id}", "device:registered", payload)
    end

    if is_nil(registration.secret_bound_at) do
      Endpoint.broadcast(
        "register:#{device.hardware_id}",
        "device:registered",
        Map.put(payload, :__pincode, registration.pincode)
      )
    end

    :ok
  end

  # Creates a default channel for a given device
  # This channel is used to store the default playlist for the device
  # The default playlist is the playlist that is played when no other playlist is selected
  defp create_default_channel(device) do
    # Create default playlist and assign it as default playlist to the channel
    {:ok, playlist} = create_default_playlist(device)

    %Castmill.Resources.Channel{created_by_id: device.created_by_id}
    |> Castmill.Resources.Channel.changeset(%{
      name: "#{device.name} Default",
      organization_id: device.organization_id,
      default_playlist_id: playlist.id,
      timezone: "UTC"
    })
    |> Castmill.Repo.insert()
  end

  # Created, like the channel, by whoever registered the device.
  defp create_default_playlist(device) do
    organization_id = device.organization_id

    {:ok, playlist} =
      %Castmill.Resources.Playlist{created_by_id: device.created_by_id}
      |> Castmill.Resources.Playlist.changeset(%{
        name: "#{device.name} Default",
        organization_id: organization_id
      })
      |> Castmill.Repo.insert()

    # Add a default entry to the playlist (we will add the Intro widget)
    widget = Castmill.Widgets.get_widget_by_slug("intro")

    if widget != nil and
         Castmill.Widgets.available?(organization_id, widget.id, lock: true) do
      {:ok, _item} =
        Castmill.Resources.insert_item_into_playlist(
          playlist.id,
          nil,
          widget.id,
          0,
          10000
        )
    end

    {:ok, playlist}
  end

  @doc """
    Verify device token.
  """
  def verify_device_token(device_id, token) do
    Repo.get_by(Device, id: device_id)
    |> check_password(token, hash_key: :token_hash)
  end

  @doc """
  Verifies the token before taking a row lock, then confirms its exact
  generation under the lock before retiring any registration handoff claim.
  Token rotation paths take the same device-then-claim lock order.
  """
  def authenticate_device_join(device_id, token) do
    case verify_device_token(device_id, token) do
      {:ok, verified_device} ->
        verified_token_hash = verified_device.token_hash

        result =
          Repo.transaction(fn ->
            current_device =
              Device
              |> where([d], d.id == ^device_id)
              |> lock("FOR UPDATE")
              |> Repo.one()

            case current_device do
              %Device{token_hash: current_hash} = device
              when is_binary(verified_token_hash) and current_hash == verified_token_hash ->
                retire_device_registration_claims(device.id)
                device

              nil ->
                Repo.rollback(:invalid_device)

              %Device{} ->
                Repo.rollback(:unauthorized)
            end
          end)

        case result do
          {:ok, device} -> {:ok, device}
          {:error, reason} -> {:error, reason}
          _ -> {:error, :unauthorized}
        end

      {:error, :invalid_device} ->
        {:error, :invalid_device}

      {:error, _reason} ->
        {:error, :unauthorized}
    end
  end

  @doc false
  def credentials_revocation_topic(device_id), do: "device_credentials:#{device_id}"

  # The following are helper functions that were deprecated in Argon2
  defp check_password(nil, _password, opts) do
    if opts[:hide_user] != false, do: no_user_verify(opts)
    {:error, :invalid_device}
  end

  defp check_password(device, password, opts) when is_binary(password) do
    case get_hash(device, opts[:hash_key]) do
      {:ok, hash} ->
        if verify_pass(password, hash), do: {:ok, device}, else: {:error, "invalid password"}

      _ ->
        {:error, "no token hash found in the device struct"}
    end
  end

  defp check_password(_a, _b, _c) do
    {:error, "token is not a string"}
  end

  defp get_hash(%{password_hash: hash}, nil), do: {:ok, hash}
  defp get_hash(%{encrypted_password: hash}, nil), do: {:ok, hash}
  defp get_hash(_, nil), do: nil

  defp get_hash(user, hash_key) do
    if hash = Map.get(user, hash_key), do: {:ok, hash}
  end

  @doc """
  Recovers a device whose player lost its credentials (an app reinstall, a
  wiped data partition): `POST /registrations` with its hardware id. Only
  while the device's recovery window is open (`open_recovery_window/3`).

  Each issuance notifies the organization, even without a channel join.
  The device gets a new token, the old one stops working and the
  sockets joined with it are closed (`credentials_revoked`). The window stays
  open until the player joins with the new token
  (`complete_recovery/1`), so a player that lost the response, or reloaded
  before it stored the token, can ask again; that join closes the window.
  `{:error, :recovery_blocked}` when the window is
  closed (a throttled `recovery_blocked` event tells the owner why the
  screen waits), `{:error, :not_found}` when no device has this hardware id.

  Options: `ip:` the requester's address, for the device's events.
  """
  def recover_device(hardware_id, opts \\ [])

  def recover_device(hardware_id, opts) when is_binary(hardware_id) do
    ip = Keyword.get(opts, :ip)

    result =
      Repo.transaction(fn ->
        now = DateTime.utc_now()

        device =
          Device
          |> where([d], d.hardware_id == ^hardware_id)
          |> lock("FOR UPDATE")
          |> Repo.one()

        cond do
          is_nil(device) ->
            Repo.rollback(:not_found)

          not recovery_window_open?(device, now) ->
            Repo.rollback({:recovery_blocked, device})

          true ->
            # Keep claim retirement serialized with both authenticated joins
            # and claim reissues (device row first, then claim rows).
            retire_device_registration_claims(device.id)
            token = generate_token()
            previous_token_hash = device.token_hash

            updated =
              device
              |> Device.credential_changeset(token)
              |> Ecto.Changeset.put_change(:recovery_issued_at, DateTime.truncate(now, :second))
              |> Repo.update()
              |> case do
                {:ok, updated} -> updated
                {:error, changeset} -> Repo.rollback(changeset)
              end

            insert_event(%{
              device_id: device.id,
              type: "w",
              code: "recovery_used",
              msg:
                "Recovered by a player at #{ip || "an unknown address"}; " <>
                  "recovery closes when it connects"
            })

            # The plain token, for the response to the player.
            %{
              device: %{updated | token: token},
              previous_token_hash: previous_token_hash
            }
        end
      end)

    case result do
      {:ok, %{device: device, previous_token_hash: previous_token_hash}} ->
        Logger.info("recovery used device=#{device.id}")
        # Whoever held the old token (e.g. whoever made the player lose it)
        # is disconnected; its rejoin fails.
        revoke_device_sockets(device.id, previous_token_hash)
        Events.notify_device_recovered(device.name, device.id, device.organization_id)
        {:ok, device}

      {:error, {:recovery_blocked, device}} ->
        record_blocked_recovery(device)
        {:error, :recovery_blocked}

      error ->
        error
    end
  end

  def recover_device(_hardware_id, _opts), do: {:error, :not_found}

  @doc """
  A device joined its channel (`CastmillWeb.DevicesChannel`). When a recovery
  gave it its token (`recover_device/2`), the recovery is done: the window
  closes.
  """
  def complete_recovery(%Device{recovery_issued_at: nil}), do: :ok

  def complete_recovery(%Device{id: id, token_hash: token_hash}) do
    {count, _} =
      Device
      |> where(
        [d],
        d.id == ^id and d.token_hash == ^token_hash and not is_nil(d.recovery_issued_at)
      )
      |> Repo.update_all(set: [autorecover_until: nil, recovery_issued_at: nil])

    if count == 1 do
      insert_event(%{
        device_id: id,
        type: "i",
        code: "recovery_completed",
        msg: "The recovered player connected; recovery closed"
      })

      Logger.info("recovery completed device=#{id}")
      broadcast_recovery_window(id, nil)
    end

    :ok
  end

  # Notifies sockets that the current credential generation was replaced.
  defp revoke_device_sockets(device_id, token_hash) do
    Phoenix.PubSub.broadcast(Castmill.PubSub, credentials_revocation_topic(device_id), %{
      event: "credentials_revoked",
      token_hash: token_hash
    })
  end

  defp retire_device_registration_claims(device_id) do
    DevicesRegistrationClaim
    |> where([c], c.device_id == ^device_id)
    |> Repo.delete_all()
  end

  # Dashboards showing the device (CastmillWeb.DeviceUpdatesChannel).
  defp broadcast_recovery_window(device_id, until) do
    Phoenix.PubSub.broadcast(Castmill.PubSub, "device_updates:#{device_id}", %{
      autorecover_until: until
    })
  end

  # At most one event per device and hour: players ask every few seconds.
  defp record_blocked_recovery(device) do
    Logger.info("recovery blocked device=#{device.id}")

    if Castmill.RateLimiter.allow({:recovery_blocked_event, device.id}, 1, 3_600_000) == :ok do
      insert_event(%{
        device_id: device.id,
        type: "w",
        code: "recovery_blocked",
        msg: "A player asked to recover this screen; allow recovery on the Maintenance tab"
      })
    end

    :ok
  end

  @max_recovery_window_minutes 24 * 60
  # Clock skew between nodes, for windows written at the cap.
  @recovery_window_slack_seconds 60

  @doc """
  Whether a player may recover `device` now: a window that hasn't ended and
  ends within the 24-hour cap. A longer one (written by an older release,
  whose default was 9999-12-31, or outside the API) is not a window.
  """
  def recovery_window_open?(%Device{autorecover_until: nil}, _now), do: false

  def recovery_window_open?(%Device{autorecover_until: until}, now),
    do: DateTime.compare(until, now) == :gt and DateTime.compare(until, recovery_cap(now)) != :gt

  defp recovery_cap(now),
    do: DateTime.add(now, @max_recovery_window_minutes * 60 + @recovery_window_slack_seconds)

  @doc "The longest recovery window, in minutes (24 hours)."
  def max_recovery_window_minutes, do: @max_recovery_window_minutes

  @doc """
  Lets a player that lost its credentials recover `device` for `minutes`
  (1 to 24 hours), replacing an open window. Only admins and device managers
  may call it (the devices `:recover` permission, checked by the caller).
  Recorded as a device event and in the log.
  """
  def open_recovery_window(%Device{} = device, actor, minutes)
      when is_integer(minutes) and minutes >= 1 and minutes <= @max_recovery_window_minutes do
    until =
      DateTime.utc_now()
      |> DateTime.add(minutes * 60)
      |> DateTime.truncate(:second)

    with {:ok, device} <-
           device |> Ecto.Changeset.change(autorecover_until: until) |> Repo.update() do
      insert_event(%{
        device_id: device.id,
        type: "i",
        code: "recovery_window_opened",
        msg: "Recovery allowed until #{format_utc(until)} by #{actor_label(actor)}"
      })

      Logger.info("recovery window opened device=#{device.id} user=#{actor_id(actor)}")
      broadcast_recovery_window(device.id, until)
      {:ok, device}
    end
  end

  def open_recovery_window(%Device{}, _actor, _minutes), do: {:error, :invalid_duration}

  @doc "Closes the recovery window of `device`."
  def close_recovery_window(%Device{} = device, actor) do
    was_open? = not is_nil(device.autorecover_until)

    with {:ok, device} <- device |> Ecto.Changeset.change(autorecover_until: nil) |> Repo.update() do
      if was_open? do
        insert_event(%{
          device_id: device.id,
          type: "i",
          code: "recovery_window_closed",
          msg: "Recovery closed by #{actor_label(actor)}"
        })

        Logger.info("recovery window closed device=#{device.id} user=#{actor_id(actor)}")
        broadcast_recovery_window(device.id, nil)
      end

      {:ok, device}
    end
  end

  @doc """
  Closes the recovery windows that ended, and those longer than the 24-hour
  cap (`Castmill.Workers.RecoveryWindowSweep`), recording each in the
  device's events. Access never depends on it: `recovery_window_open?/2`
  applies the same rules.
  """
  def expire_recovery_windows(now \\ DateTime.utc_now()) do
    cap = recovery_cap(now)

    {:ok, closed} =
      Repo.transaction(fn ->
        closed =
          from(d in Device,
            where:
              not is_nil(d.autorecover_until) and
                (d.autorecover_until <= ^now or d.autorecover_until > ^cap),
            select: {d.id, d.autorecover_until},
            lock: "FOR UPDATE SKIP LOCKED"
          )
          |> Repo.all()

        ids = Enum.map(closed, &elem(&1, 0))

        from(d in Device, where: d.id in ^ids)
        |> Repo.update_all(set: [autorecover_until: nil])

        closed
      end)

    Enum.each(closed, fn {id, until} ->
      if DateTime.compare(until, now) == :gt do
        insert_event(%{
          device_id: id,
          type: "w",
          code: "recovery_window_capped",
          msg: "Recovery window until #{format_utc(until)} closed: longer than 24 hours"
        })

        Logger.warning("recovery window over the cap closed device=#{id}")
      else
        insert_event(%{
          device_id: id,
          type: "i",
          code: "recovery_window_expired",
          msg: "Recovery window expired at #{format_utc(until)}"
        })
      end

      broadcast_recovery_window(id, nil)
    end)

    length(closed)
  end

  defp format_utc(%DateTime{} = at), do: Calendar.strftime(at, "%Y-%m-%d %H:%M UTC")

  defp actor_label(%{name: name}) when is_binary(name) and name != "", do: name
  defp actor_label(%{email: email}) when is_binary(email) and email != "", do: email
  defp actor_label(%{id: id}) when not is_nil(id), do: "user #{id}"
  defp actor_label(_), do: "unknown user"

  defp actor_id(%{id: id}), do: id
  defp actor_id(_), do: nil

  defp generate_token do
    :crypto.strong_rand_bytes(64) |> Base.encode64()
  end

  @doc """
    Add channel to device. A device can have multiple channels attached to it.
  """
  def add_channel(device_id, channel_id) do
    %Castmill.Devices.DevicesChannels{}
    |> Castmill.Devices.DevicesChannels.changeset(%{
      device_id: device_id,
      channel_id: channel_id
    })
    |> Castmill.Repo.insert()
  end

  @doc """
    Remove channel from device.
  """
  def remove_channel(device_id, channel_id) do
    query =
      from(dc in Castmill.Devices.DevicesChannels,
        where: dc.device_id == ^device_id and dc.channel_id == ^channel_id
      )

    Repo.delete_all(query)
  end

  @doc """
    List device channels.
  """
  def list_channels(device_id) do
    query =
      from(channel in Castmill.Resources.Channel,
        join: dc in Castmill.Devices.DevicesChannels,
        on: channel.id == dc.channel_id,
        where: dc.device_id == ^device_id,
        select: channel
      )

    Repo.all(query)
    |> Repo.preload([:entries, organization: :network])
  end

  @doc """
  The channels of a device for the dashboard: like `list_channels/1`, with
  the playlist each one plays now and its default playlist (see
  `Castmill.Resources.add_channel_playlist_names/2`), and how many devices
  use each channel (`device_count`).
  """
  def list_channels_with_playback(device_id, now \\ DateTime.utc_now()) do
    channels =
      device_id
      |> list_channels()
      |> Enum.sort_by(& &1.id)
      |> Castmill.Resources.add_channel_playlist_names(now)

    channel_ids = Enum.map(channels, & &1.id)

    device_counts =
      from(dc in Castmill.Devices.DevicesChannels,
        where: dc.channel_id in ^channel_ids,
        group_by: dc.channel_id,
        select: {dc.channel_id, count(dc.device_id)}
      )
      |> Repo.all()
      |> Map.new()

    Enum.map(channels, &Map.put(&1, :device_count, Map.get(device_counts, &1.id, 0)))
  end

  @doc """
  Removes a device and all its entries.
  Notifies the device via WebSocket if it's connected.

  `actor_id:` in `opts` is the user who removed it, shown in the notification.
  """
  def delete_device(%Device{} = device, opts \\ []) do
    # Delete the device from the database first. An active Andromote
    # installation is kept as unregistered so the device stays reachable.
    result =
      Repo.transaction(fn ->
        # Callers may pass a struct with only the id; detaching needs the stored fields.
        Castmill.Andromote.detach_device(Repo.get(Device, device.id) || device)

        case Repo.delete(device) do
          {:ok, deleted} -> deleted
          {:error, error} -> Repo.rollback(error)
        end
      end)

    # After successful deletion, notify the device so it can clear its data
    # If the device is offline or the message fails, it will detect the deletion
    # on next connection attempt when credentials are rejected
    case result do
      {:ok, deleted_device} -> announce_removal(deleted_device, opts)
      {:error, _} -> :ok
    end

    result
  end

  @doc """
  Tells a deleted device's player to reset and notifies the organization's
  users. Call it once the deletion is committed.
  """
  def announce_removal(%Device{} = device, opts \\ []) do
    broadcast_removal(device)

    Events.notify_device_removal(
      device.name,
      device.organization_id,
      device.id,
      Keyword.take(opts, [:actor_id])
    )
  end

  @doc "Tells a removed device's player to reset."
  def broadcast_removal(%Device{} = device) do
    Phoenix.PubSub.broadcast(Castmill.PubSub, "devices:#{device.id}", %{
      command: "device_removed"
    })
  end

  @doc """
    Checks if a device has access to a channeö entry
  """
  def has_access_to_channel_entry(device_id, channel_entry_id) do
    query =
      from(dc in Castmill.Devices.DevicesChannels,
        join: ce in Castmill.Resources.ChannelEntry,
        on: dc.channel_id == ce.channel_id,
        where: dc.device_id == ^device_id and ce.id == ^channel_entry_id
      )

    Repo.one(query) !== nil
  end

  @doc """
    Checks if a device has access to a playlist.
    A playlist is accessible if:
    - It is used by a channel entry in a channel assigned to the device, OR
    - It is set as the default_playlist_id of a channel assigned to the device, OR
    - It is referenced by one of the device's effective automations
  """
  def has_access_to_playlist(device_id, playlist_id) do
    # Check if playlist is in a channel entry
    channel_entry_query =
      from(dc in Castmill.Devices.DevicesChannels,
        join: ce in Castmill.Resources.ChannelEntry,
        on: dc.channel_id == ce.channel_id,
        join: pl in Castmill.Resources.Playlist,
        on: ce.playlist_id == pl.id,
        where: dc.device_id == ^device_id and pl.id == ^playlist_id
      )

    # Check if playlist is a default playlist for an assigned channel
    default_playlist_query =
      from(dc in Castmill.Devices.DevicesChannels,
        join: c in Castmill.Resources.Channel,
        on: dc.channel_id == c.id,
        where: dc.device_id == ^device_id and c.default_playlist_id == ^playlist_id
      )

    Repo.exists?(channel_entry_query) or Repo.exists?(default_playlist_query) or
      Castmill.Automations.device_references_playlist?(device_id, playlist_id)
  end

  @doc """
    Inserts an event entry for a device.

    If the number of event exceeds the limit, the oldest entries are deleted.
  """
  @max_error_reports_per_batch 20
  @max_error_report_batch_bytes 32 * 1024
  @max_error_message_bytes 1024
  @max_error_stack_bytes 4096
  @max_error_occurrences 2_147_483_647
  @valid_error_categories ~w(playback media-load cache schedule network-sync runtime device overflow)
  @valid_error_context_keys ~w(playlistId layerId layerName widgetId mediaId appVersion)

  def insert_event(%{device_id: device_id} = attrs, max_logs \\ 100) do
    Repo.transaction(fn ->
      now = DateTime.utc_now()

      event =
        %DevicesEvents{}
        |> DevicesEvents.changeset(
          attrs
          |> Map.put(:timestamp, now)
          |> Map.put(:first_occurred_at, now)
          |> Map.put(:last_occurred_at, now)
        )
        |> Repo.insert!()

      prune_device_events(device_id, max_logs)
      event
    end)
  end

  @doc """
  Validates device-supplied error aggregates before they reach persistence.
  """
  def validate_error_reports(reports, dropped_count \\ 0)

  def validate_error_reports(reports, dropped_count)
      when is_list(reports) and length(reports) <= @max_error_reports_per_batch and
             is_integer(dropped_count) and dropped_count >= 0 and
             dropped_count <= @max_error_occurrences do
    with :ok <- validate_error_report_batch_size(reports, dropped_count),
         {:ok, reports} <-
           reports |> Enum.map(&normalize_error_report/1) |> collect_validation_results() do
      {:ok, reports, dropped_count}
    end
  end

  def validate_error_reports(_reports, _dropped_count), do: {:error, :invalid_error_report_batch}

  def validate_error_reports(reports, dropped_count, dropped_report_id) do
    with {:ok, reports, dropped_count} <- validate_error_reports(reports, dropped_count),
         {:ok, dropped_report_id} <- validate_dropped_report_id(dropped_report_id),
         :ok <- validate_error_report_batch_size(reports, dropped_count, dropped_report_id) do
      {:ok, reports, dropped_count, dropped_report_id}
    end
  end

  @doc """
  Inserts or aggregates an acknowledged batch of device errors.
  """
  def upsert_error_reports(device_id, reports, dropped_count \\ 0) do
    upsert_error_reports(device_id, reports, dropped_count, nil)
  end

  def upsert_error_reports(device_id, reports, dropped_count, dropped_report_id) do
    try do
      Repo.transaction(fn ->
        now = DateTime.utc_now()
        Enum.each(reports, &persist_error_report(device_id, &1, now))

        if dropped_count > 0 do
          persist_error_report(
            device_id,
            %{
              report_id: dropped_report_id || "dropped-#{now |> DateTime.to_unix(:second)}",
              fingerprint: "dropped-device-errors",
              category: "overflow",
              code: nil,
              message: "Device discarded error reports because its diagnostic buffer was full",
              stack: nil,
              context: %{},
              count: dropped_count,
              first_occurred_at: now,
              last_occurred_at: now
            },
            now
          )
        end

        prune_device_events(device_id, 100)
        :ok
      end)
    rescue
      error ->
        Logger.error("Device error report persistence failed: #{Exception.message(error)}")
        {:error, :error_report_persistence_failed}
    end
  end

  defp persist_error_report(device_id, report, received_at) do
    case upsert_error_report(device_id, report, received_at) do
      {:ok, _result} ->
        :ok

      {:error, error} ->
        Logger.error("Device error report persistence failed: #{inspect(error)}")
        Repo.rollback(:error_report_persistence_failed)
    end
  end

  defp validate_error_report_batch_size(reports, dropped_count) do
    if byte_size(Jason.encode!(%{reports: reports, dropped_count: dropped_count})) <=
         @max_error_report_batch_bytes do
      :ok
    else
      {:error, :error_report_batch_too_large}
    end
  end

  defp validate_error_report_batch_size(reports, dropped_count, dropped_report_id) do
    if byte_size(
         Jason.encode!(%{
           reports: reports,
           dropped_count: dropped_count,
           dropped_report_id: dropped_report_id
         })
       ) <= @max_error_report_batch_bytes do
      :ok
    else
      {:error, :error_report_batch_too_large}
    end
  end

  defp collect_validation_results(results) do
    case Enum.find(results, &match?({:error, _}, &1)) do
      nil -> {:ok, Enum.map(results, fn {:ok, report} -> report end)}
      {:error, reason} -> {:error, reason}
    end
  end

  defp normalize_error_report(report) when is_map(report) do
    with {:ok, report_id} <- validate_report_id(report["report_id"]),
         {:ok, fingerprint} <- validate_fingerprint(report["fingerprint"]),
         {:ok, category} <- validate_category(report["category"]),
         {:ok, message} <- validate_message(report["message"]),
         {:ok, count} <- validate_occurrence_count(report["count"]),
         {:ok, first_occurred_at} <- parse_occurrence_time(report["first_occurred_at"]),
         {:ok, last_occurred_at} <- parse_occurrence_time(report["last_occurred_at"]),
         :ok <- validate_occurrence_range(first_occurred_at, last_occurred_at),
         {:ok, stack} <- validate_stack(report["stack"]),
         {:ok, context} <- validate_error_context(report["context"]) do
      {:ok,
       %{
         report_id: report_id,
         fingerprint: fingerprint,
         category: category,
         code: normalize_code(report["code"]),
         message: message,
         stack: stack,
         context: context,
         count: count,
         first_occurred_at: first_occurred_at,
         last_occurred_at: last_occurred_at
       }}
    end
  end

  defp normalize_error_report(_), do: {:error, :invalid_error_report}

  defp validate_report_id(value) when is_binary(value) and byte_size(value) <= 64,
    do: {:ok, value}

  defp validate_report_id(_), do: {:error, :invalid_error_report_id}

  defp validate_dropped_report_id(nil), do: {:ok, nil}

  defp validate_dropped_report_id(value) when is_binary(value) and byte_size(value) <= 64,
    do: {:ok, value}

  defp validate_dropped_report_id(_), do: {:error, :invalid_dropped_error_report_id}

  defp validate_fingerprint(value) when is_binary(value) and byte_size(value) <= 128,
    do: {:ok, value}

  defp validate_fingerprint(_), do: {:error, :invalid_error_fingerprint}

  defp validate_category(value) when value in @valid_error_categories, do: {:ok, value}
  defp validate_category(_), do: {:error, :invalid_error_category}

  defp validate_message(value) when is_binary(value),
    do: {:ok, truncate_utf8(value, @max_error_message_bytes)}

  defp validate_message(_), do: {:error, :invalid_error_message}

  defp validate_occurrence_count(value)
       when is_integer(value) and value > 0 and value <= @max_error_occurrences,
       do: {:ok, value}

  defp validate_occurrence_count(_), do: {:error, :invalid_error_count}

  defp validate_occurrence_range(first_occurred_at, last_occurred_at) do
    if DateTime.compare(first_occurred_at, last_occurred_at) == :gt do
      {:error, :invalid_error_occurrence_range}
    else
      :ok
    end
  end

  defp parse_occurrence_time(value) when is_binary(value) do
    case DateTime.from_iso8601(value) do
      {:ok, datetime, _offset} -> {:ok, datetime}
      _ -> {:error, :invalid_error_timestamp}
    end
  end

  defp parse_occurrence_time(_), do: {:error, :invalid_error_timestamp}

  defp validate_stack(nil), do: {:ok, nil}

  defp validate_stack(stack) when is_binary(stack),
    do: {:ok, truncate_utf8(stack, @max_error_stack_bytes)}

  defp validate_stack(_), do: {:error, :invalid_error_stack}

  defp truncate_utf8(value, max_bytes) when byte_size(value) <= max_bytes, do: value

  defp truncate_utf8(value, max_bytes) do
    prefix = binary_part(value, 0, max_bytes - 3)
    valid_prefix = trim_invalid_utf8_suffix(prefix)
    valid_prefix <> "…"
  end

  defp trim_invalid_utf8_suffix(value) do
    if String.valid?(value) do
      value
    else
      trim_invalid_utf8_suffix(binary_part(value, 0, byte_size(value) - 1))
    end
  end

  defp normalize_code(nil), do: nil
  defp normalize_code(code) when is_binary(code) and byte_size(code) <= 128, do: code
  defp normalize_code(_), do: nil

  defp validate_error_context(nil), do: {:ok, %{}}

  defp validate_error_context(context) when is_map(context) do
    if Enum.all?(context, fn {key, value} ->
         key in @valid_error_context_keys and
           ((is_binary(value) and byte_size(value) <= 256) or is_integer(value))
       end) do
      {:ok, context}
    else
      {:error, :invalid_error_context}
    end
  end

  defp validate_error_context(_), do: {:error, :invalid_error_context}

  defp upsert_error_report(device_id, report, received_at) do
    Repo.query(
      """
      INSERT INTO devices_events (
        device_id, timestamp, type, msg, fingerprint, category, code, stack, context,
        occurrence_count, first_occurred_at, last_occurred_at, last_report_id
      )
      VALUES ($1, $2, 'e', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      ON CONFLICT (device_id, fingerprint) WHERE type = 'e' AND fingerprint IS NOT NULL
      DO UPDATE SET
        timestamp = CASE WHEN devices_events.last_report_id = EXCLUDED.last_report_id
          THEN devices_events.timestamp ELSE EXCLUDED.timestamp END,
        msg = CASE WHEN devices_events.last_report_id = EXCLUDED.last_report_id
          THEN devices_events.msg ELSE EXCLUDED.msg END,
        category = CASE WHEN devices_events.last_report_id = EXCLUDED.last_report_id
          THEN devices_events.category ELSE EXCLUDED.category END,
        code = CASE WHEN devices_events.last_report_id = EXCLUDED.last_report_id
          THEN devices_events.code ELSE EXCLUDED.code END,
        stack = CASE WHEN devices_events.last_report_id = EXCLUDED.last_report_id
          THEN devices_events.stack ELSE EXCLUDED.stack END,
        context = CASE WHEN devices_events.last_report_id = EXCLUDED.last_report_id
          THEN devices_events.context ELSE EXCLUDED.context END,
        occurrence_count = CASE WHEN devices_events.last_report_id = EXCLUDED.last_report_id
          THEN devices_events.occurrence_count
          ELSE LEAST(
            2147483647::bigint,
            devices_events.occurrence_count::bigint + EXCLUDED.occurrence_count::bigint
          )::integer END,
        first_occurred_at = LEAST(devices_events.first_occurred_at, EXCLUDED.first_occurred_at),
        last_occurred_at = GREATEST(devices_events.last_occurred_at, EXCLUDED.last_occurred_at),
        last_report_id = EXCLUDED.last_report_id
      """,
      [
        Ecto.UUID.dump!(device_id),
        received_at,
        report.message,
        report.fingerprint,
        report.category,
        report.code,
        report.stack,
        report.context,
        report.count,
        report.first_occurred_at,
        report.last_occurred_at,
        report.report_id
      ]
    )
  end

  defp prune_device_events(device_id, max_logs) do
    stale_ids =
      from(event in DevicesEvents,
        where: event.device_id == ^device_id,
        order_by: [desc: event.timestamp, desc: event.id],
        offset: ^max_logs,
        select: event.id
      )
      |> Repo.all()

    if stale_ids != [] do
      from(event in DevicesEvents, where: event.id in ^stale_ids)
      |> Repo.delete_all()
    end
  end

  @doc """
  Returns the list of events for a given device. Supports pagination and search.

  ## Examples

      iex> list_resources(Media, params)
      [%Media{}, ...]
  """
  def list_devices_events(%{device_id: device_id} = params) do
    page = Map.get(params, :page, 1)
    page_size = Map.get(params, :page_size, 10)
    search = Map.get(params, :search)
    types = Map.get(params, :types)
    offset = max((page - 1) * page_size, 0)

    Castmill.Devices.DevicesEvents.base_query()
    # Pin the device_id variable using ^
    |> where([dl], dl.device_id == ^device_id)
    |> where_msg_like(search)
    |> where_types(types)
    |> apply_events_sorting(params)
    |> Ecto.Query.limit(^page_size)
    |> Ecto.Query.offset(^offset)
    |> Repo.all()
  end

  # Helper function to apply sorting to events query
  defp apply_events_sorting(query, params) do
    sort_key = Map.get(params, :key)
    sort_direction = Map.get(params, :direction, "descending")

    # Convert sort direction string to atom
    sort_dir =
      case sort_direction do
        "ascending" -> :asc
        "descending" -> :desc
        _ -> :desc
      end

    # Convert sort key string to atom, with validation
    # Only allow sorting by known safe columns
    sort_field =
      case sort_key do
        "timestamp" -> :timestamp
        "type" -> :type
        "msg" -> :msg
        _ -> :timestamp
      end

    # Timestamps have second precision, so ties are common; the id tie-breaker
    # keeps offset pagination stable.
    order =
      if sort_field == :timestamp,
        do: [{sort_dir, sort_field}, {sort_dir, :id}],
        else: [{sort_dir, sort_field}, {:desc, :timestamp}, {:desc, :id}]

    Ecto.Query.order_by(query, ^order)
  end

  defp where_msg_like(query, nil) do
    query
  end

  defp where_msg_like(query, pattern) do
    from(e in query,
      where: ilike(e.msg, ^"%#{pattern}%")
    )
  end

  # Filter events by types (comma-separated string like "e,w,i")
  defp where_types(query, nil), do: query
  defp where_types(query, ""), do: query

  defp where_types(query, types) when is_binary(types) do
    type_list = String.split(types, ",") |> Enum.map(&String.trim/1)
    from(e in query, where: e.type in ^type_list)
  end

  def count_devices_events(%{device_id: device_id} = params) do
    search = Map.get(params, :search)
    types = Map.get(params, :types)

    Castmill.Devices.DevicesEvents.base_query()
    |> where([dl], dl.device_id == ^device_id)
    |> where_msg_like(search)
    |> where_types(types)
    |> Repo.aggregate(:count, :id)
  end

  @doc """
  Deletes device events. Can delete all events or filter by type.
  Returns the number of deleted events.
  """
  def delete_devices_events(%{device_id: device_id} = params) do
    event_type = Map.get(params, :type)

    query =
      from(e in DevicesEvents, where: e.device_id == ^device_id)
      |> maybe_filter_by_type(event_type)

    {deleted_count, _} = Repo.delete_all(query)
    deleted_count
  end

  defp maybe_filter_by_type(query, nil), do: query
  defp maybe_filter_by_type(query, ""), do: query

  defp maybe_filter_by_type(query, type) do
    from(e in query, where: e.type == ^type)
  end

  # Quota enforcement helper functions
  # Locks the organization row until the device is inserted, so concurrent
  # registrations in one organization cannot exceed its quota together.
  # Code that lowers the quota below the devices in use (for example a paid
  # plan reducing its screens) takes the same lock before counting them.
  # FOR NO KEY UPDATE does not block inserts that reference the organization.
  defp check_device_quota(organization_id) do
    from(o in Organization,
      where: o.id == ^organization_id,
      lock: "FOR NO KEY UPDATE",
      select: o.id
    )
    |> Repo.one()

    current_count = get_quota_used_for_organization(organization_id, Device)
    max_quota = Castmill.Quotas.get_quota_for_organization(organization_id, :devices)

    if current_count < max_quota do
      :ok
    else
      {:error, :quota_exceeded}
    end
  end

  # A network may limit the devices of all its organizations together (for
  # example to its licensed screens). Locks the network row so concurrent
  # registrations in its organizations cannot exceed the limit together.
  defp check_network_device_limit(organization_id) do
    network =
      from(o in Organization,
        join: n in assoc(o, :network),
        where: o.id == ^organization_id,
        select: %{id: n.id, max_devices: n.max_devices}
      )
      |> Repo.one()

    # Lock only networks that have a limit, and with FOR NO KEY UPDATE so
    # inserts referencing the network (organizations, users) are not blocked.
    case network do
      %{max_devices: max} when is_integer(max) ->
        locked_max =
          from(n in Castmill.Networks.Network,
            where: n.id == ^network.id,
            lock: "FOR NO KEY UPDATE",
            select: n.max_devices
          )
          |> Repo.one()

        if is_integer(locked_max) and count_network_devices(network.id) >= locked_max,
          do: {:error, :quota_exceeded},
          else: :ok

      _ ->
        :ok
    end
  end

  @doc """
  Counts the devices of all organizations in a network.
  """
  def count_network_devices(network_id) do
    from(d in Device,
      join: o in Organization,
      on: d.organization_id == o.id,
      where: o.network_id == ^network_id,
      select: count(d.id)
    )
    |> Repo.one()
  end

  defp get_quota_used_for_organization(organization_id, schema_module) do
    from(r in schema_module,
      where: r.organization_id == ^organization_id,
      select: count(r.id)
    )
    |> Repo.one()
  end

  # ── Schedule ──────────────────────────────────────────────

  @weekday_names %{
    0 => "MON",
    1 => "TUE",
    2 => "WED",
    3 => "THU",
    4 => "FRI",
    5 => "SAT",
    6 => "SUN"
  }

  @doc """
  Get the schedule for a device. Returns the schedule entries list or nil.
  """
  def get_device_schedule(device_id) do
    case get_device(device_id) do
      nil -> {:error, :not_found}
      device -> {:ok, device.schedule}
    end
  end

  @doc """
  Set the schedule for a device.
  `schedule_entries` is a list of maps: `[%{"startHour" => 8, "endHour" => 17, "days" => [0,1,2,3,4]}]`
  """
  def set_device_schedule(device_id, schedule_entries) do
    case get_device(device_id) do
      nil ->
        {:error, :not_found}

      device ->
        update_device(device, %{schedule: %{"entries" => schedule_entries || []}})
    end
  end

  @doc """
  Convert schedule entries (ON windows) to the device timer format `%{on: [...], off: [...]}`.

  Each schedule entry produces:
  - One ON timer at `startHour:00` for the specified days
  - One OFF timer at `endHour:00` for the specified days

  If no schedule entries exist, returns empty timers (device stays always on).
  """
  def schedule_to_timers(nil), do: %{on: [], off: []}
  def schedule_to_timers(%{"entries" => entries}), do: schedule_to_timers(entries)

  def schedule_to_timers(entries) when is_list(entries) do
    {on_timers, off_timers} =
      entries
      |> Enum.reduce({[], []}, fn entry, {on_acc, off_acc} ->
        start_hour = entry["startHour"] || entry[:startHour]
        start_minute = entry["startMinute"] || entry[:startMinute] || 0
        end_hour = entry["endHour"] || entry[:endHour]
        end_minute = entry["endMinute"] || entry[:endMinute] || 0
        days = entry["days"] || entry[:days] || []

        weekdays = Enum.map(days, fn d -> Map.get(@weekday_names, d, "MON") end)

        on_timer = %{hours: start_hour, minutes: start_minute, weekDays: weekdays}

        # Normalize endHour 24 to 0:00 on the next day (shift weekdays by +1)
        {off_hours, off_minutes, off_weekdays} =
          if end_hour >= 24 do
            next_days = Enum.map(days, fn d -> rem(d + 1, 7) end)
            next_weekdays = Enum.map(next_days, fn d -> Map.get(@weekday_names, d, "MON") end)
            {0, 0, next_weekdays}
          else
            {end_hour, end_minute, weekdays}
          end

        off_timer = %{hours: off_hours, minutes: off_minutes, weekDays: off_weekdays}

        {[on_timer | on_acc], [off_timer | off_acc]}
      end)

    # Merge timers with the same hour so we don't send duplicates
    merged_on = merge_timers(on_timers)
    merged_off = merge_timers(off_timers)

    # Cancel out on/off timers that fire at the same time and weekdays.
    # E.g. MON-FRI 23-24 produces off@0:00 TUE-SAT, while TUE-SAT 00-03
    # produces on@0:00 TUE-SAT. These cancel, leaving the player on 23-03.
    {cancelled_on, cancelled_off} = cancel_matching_timers(merged_on, merged_off)

    %{on: cancelled_on, off: cancelled_off}
  end

  defp merge_timers(timers) do
    timers
    |> Enum.group_by(fn t -> {t.hours, t.minutes} end)
    |> Enum.map(fn {{hours, minutes}, group} ->
      all_days = group |> Enum.flat_map(& &1.weekDays) |> Enum.uniq() |> Enum.sort()
      %{hours: hours, minutes: minutes, weekDays: all_days}
    end)
  end

  # When an on-timer and off-timer fire at the same time on the same weekday,
  # they cancel each other out (the device would turn off and immediately on).
  # Remove overlapping weekdays from both; drop timers that become empty.
  defp cancel_matching_timers(on_timers, off_timers) do
    on_map = Map.new(on_timers, fn t -> {{t.hours, t.minutes}, t.weekDays} end)
    off_map = Map.new(off_timers, fn t -> {{t.hours, t.minutes}, t.weekDays} end)

    all_times =
      (Map.keys(on_map) ++ Map.keys(off_map))
      |> Enum.uniq()

    {new_on_map, new_off_map} =
      Enum.reduce(all_times, {on_map, off_map}, fn time, {on_acc, off_acc} ->
        on_days = Map.get(on_acc, time, [])
        off_days = Map.get(off_acc, time, [])

        overlap = MapSet.intersection(MapSet.new(on_days), MapSet.new(off_days))

        if MapSet.size(overlap) == 0 do
          {on_acc, off_acc}
        else
          overlap_list = MapSet.to_list(overlap)
          remaining_on = on_days -- overlap_list
          remaining_off = off_days -- overlap_list

          on_acc =
            if remaining_on == [],
              do: Map.delete(on_acc, time),
              else: Map.put(on_acc, time, remaining_on)

          off_acc =
            if remaining_off == [],
              do: Map.delete(off_acc, time),
              else: Map.put(off_acc, time, remaining_off)

          {on_acc, off_acc}
        end
      end)

    on_result =
      Enum.map(new_on_map, fn {{hours, minutes}, days} ->
        %{hours: hours, minutes: minutes, weekDays: Enum.sort(days)}
      end)

    off_result =
      Enum.map(new_off_map, fn {{hours, minutes}, days} ->
        %{hours: hours, minutes: minutes, weekDays: Enum.sort(days)}
      end)

    {on_result, off_result}
  end

  @cache_playlist_url ~r{/devices/[^/?#]+/playlists/(\d+)/?(?:[?#]|$)}

  @doc """
  Adds a human readable `"name"` to the cache entries reported by a device.

  Devices only know the URLs they cached, so names are resolved from the
  organization's resources: media files get the name of their media (or the
  file name) and device playlist data gets the playlist name. Lookups are
  limited to the device's organization and entries without a match are
  returned unchanged.
  """
  def name_cache_entries(organization_id, entries)
      when is_binary(organization_id) and is_list(entries) do
    urls =
      entries
      |> Enum.flat_map(fn
        %{"url" => url} when is_binary(url) -> [url]
        _ -> []
      end)
      |> Enum.uniq()

    names =
      Map.merge(
        cache_media_names(organization_id, urls),
        cache_playlist_names(organization_id, urls)
      )

    Enum.map(entries, fn
      %{"url" => url} = entry when is_map_key(names, url) ->
        Map.put(entry, "name", Map.fetch!(names, url))

      entry ->
        entry
    end)
  end

  def name_cache_entries(_organization_id, entries), do: entries

  # Stored and served media URIs may use different hosts, so files are matched
  # by the object path that follows the organization id.
  defp cache_media_names(_organization_id, []), do: %{}

  defp cache_media_names(organization_id, urls) do
    delimiter = "/#{organization_id}/"

    keys =
      Enum.flat_map(urls, fn url ->
        case cache_media_key(url, delimiter) do
          nil -> []
          key -> [{url, key}]
        end
      end)

    suffixes = keys |> Enum.map(&elem(&1, 1)) |> Enum.uniq()

    {names_by_uri, names_by_key} =
      from(file in Castmill.Files.File,
        left_join: files_medias in Castmill.Files.FilesMedias,
        on: files_medias.file_id == file.id,
        left_join: media in Castmill.Resources.Media,
        on: media.id == files_medias.media_id,
        where: file.organization_id == ^organization_id,
        where:
          file.uri in ^urls or
            fragment("split_part(?, ?, 2)", file.uri, ^delimiter) in ^suffixes,
        order_by: [asc: files_medias.inserted_at],
        select: {file.uri, coalesce(media.name, file.name)}
      )
      |> Repo.all()
      |> Enum.reduce({%{}, %{}}, fn {uri, name}, {uris, keys} ->
        uris = Map.put_new(uris, uri, name)

        keys =
          case cache_media_key(uri, delimiter) do
            nil -> keys
            key -> Map.put_new(keys, key, name)
          end

        {uris, keys}
      end)

    Enum.reduce(urls, %{}, fn url, names ->
      case Map.fetch(names_by_uri, url) do
        {:ok, name} ->
          Map.put(names, url, name)

        :error ->
          case cache_media_key(url, delimiter) do
            nil ->
              names

            key ->
              case Map.fetch(names_by_key, key) do
                {:ok, name} -> Map.put(names, url, name)
                :error -> names
              end
          end
      end
    end)
  end

  defp cache_media_key(url, delimiter) do
    path = URI.parse(url).path || ""

    case String.split(path, delimiter, parts: 2) do
      [_, suffix] when suffix != "" -> suffix
      _ -> nil
    end
  end

  defp cache_playlist_names(_organization_id, []), do: %{}

  defp cache_playlist_names(organization_id, urls) do
    ids =
      Enum.flat_map(urls, fn url ->
        case Regex.run(@cache_playlist_url, url) do
          [_, id] ->
            case Integer.parse(id) do
              {id, ""} when id <= 9_223_372_036_854_775_807 -> [{url, id}]
              _ -> []
            end

          _ ->
            []
        end
      end)

    playlist_ids = ids |> Enum.map(&elem(&1, 1)) |> Enum.uniq()

    if playlist_ids == [] do
      %{}
    else
      names_by_id =
        from(playlist in Castmill.Resources.Playlist,
          where: playlist.organization_id == ^organization_id,
          where: playlist.id in ^playlist_ids,
          select: {playlist.id, playlist.name}
        )
        |> Repo.all()
        |> Map.new()

      for {url, id} <- ids, Map.has_key?(names_by_id, id), into: %{} do
        {url, Map.fetch!(names_by_id, id)}
      end
    end
  end
end
