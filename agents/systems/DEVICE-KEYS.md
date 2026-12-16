# Device keys and login

- Status: Proposed
- Date: 2026-12-15
- Related: [castmill-os ADR-0016](https://github.com/castmill/castmill-os/blob/main/docs/adr/0016-persistent-device-identity.md) (Castmill OS keys derived from a hardware root), [POST-QUANTUM.md](POST-QUANTUM.md), PR 1 (recovery and registration fixes)

## Why

A device logs in today with a 64-byte bearer token (stored as Argon2 on the server). The token is a reusable secret: it crosses the wire on every connect, is broadcast to every subscriber of `register:<hardware_id>` at claim, sits in plain text in app storage (and in Android Auto Backup), and can't be rotated without re-pairing. Recovery after an app reinstall finds the record by `hardware_id`, which on several platforms is guessable (on webOS it is `sha256(MAC)`).

This note replaces the token with a key on every platform that can hold one. The device keeps a private key that never leaves it and signs a server challenge on each connect. The server stores public keys only. Two requirements shape it:

- **Agility.** Each platform uses the best algorithm and key storage it has, and both can improve later (hardware-backed keys, post-quantum) without losing the device record. The server can retire weak algorithms, and nobody can force a downgrade.
- **Upgrades in place.** No installed player ever needs a reinstall or a re-pairing to move to a better mechanism. Players get it by an app update (or, for the legacy adapter, by new JS from the server), Castmill OS by an OTA release, and the server by config.

## Principles

1. **A key's algorithm is fixed when the key is registered.** The server stores `alg` with the key and picks the verifier from that row only, never from a request. The SPKI's OID and parameters must match `alg`, and a kid has exactly one `alg`.
2. **Agility comes from three things that all exist in protocol v1:** algorithm ids, server policy, and rotation with continuity. Attestation and post-quantum are added later by rotation, with nothing built for them now.
3. **The bearer token stays as level 0.** A paired bearer device moves to a key in place. Once a key is active, the token is gone for good, and a record that ever had a key never gets a token again.
4. **The server decides when devices move.** Devices upgrade or rotate only when a login answer says so, and the server says so only when an operator has turned it on.
5. **Signers endorse only their own keys.** Every platform's signer builds the message itself and refuses to sign a rotation towards a key it doesn't hold. No signer signs caller-supplied bytes.
6. **No reusable secret goes in URLs or logs.**

## Algorithms and levels

`Castmill.DeviceAuth.Algorithms` is one module. Ids are the IANA COSE algorithm numbers, used as names only (no CBOR).

| id | name | key check (SPKI) | signature bytes | level |
|---|---|---|---|---|
| 0 | bearer | `token_hash` | – | 0 |
| -257 | RS256 | rsaEncryption, 2048–4096 bits, odd e ≥ 3 | PKCS#1 v1.5, SHA-256 | 1 |
| -9 | ESP256 | id-ecPublicKey, prime256v1 | raw r‖s, exactly 64 bytes | 2 |
| -19 | Ed25519 | id-Ed25519 | 64 bytes | 2 |
| -49 | ML-DSA-65 | id-ml-dsa-65 | reserved; no verifier yet | 3 |

- **Status per algorithm** comes from config: `preferred | allowed | deprecated | forbidden | off`. It gates **new** keys only: a deprecated algorithm is no longer in `accept`, for registrations and rotations. Existing keys keep working.
- **Stopping existing keys** happens through the organization minimum level, which the owner sets and which shows how many screens it would stop before saving. A global `forbidden` is for a cryptographic break, and it takes the legacy fleet offline.
- **What the server offers** is the allow-list intersected with what the runtime verifies (`:crypto.supports/1` at boot).
- **-7 and -8 are refused.** They don't name the curve.
- **ESP256 is raw r‖s,** which WebCrypto and TPMs produce. The server converts it with `:public_key.der_encode(:"ECDSA-Sig-Value", ...)`. Android converts Keystore's DER to raw in the plugin. Any other length is rejected.
- **Verification** decodes the SPKI with `:public_key.der_decode(:SubjectPublicKeyInfo, der)`, checks the OID and parameters against `alg`, extracts the raw key and calls `:crypto.verify` per alg (`:eddsa`/`:ed25519`; `:ecdsa`/`:sha256`/`:secp256r1`; `:rsa` with `:rsa_pkcs1_padding`). It does not use the `X509` package or WebAuthn: devices have no authenticator or rpId. Test vectors cover every alg and a wrong-OID-for-alg rejection.
- **A hybrid** (Ed25519 plus ML-DSA-65, both must verify) gets its own id when built. Nothing in the schema or protocol changes for it.

**Storage** is a separate field, ranked: `tpm`, `strongbox` > `tee`, `os_root` > `keystore_sw` > `webcrypto_nx` (non-extractable, IndexedDB) > `software` (an exported key in a file or localStorage). It is what the device reports, and counts as a fact only once attestation is verified, which v1 doesn't do: a compromised client can create a software key and report it as `strongbox` or `tpm`. Rotation and recovery use the reported class as a floor, so an honest client never moves a hardware key into software by mistake and a downgrade it reports is refused (or needs the owner's confirmation in recovery). The floor does not stop a compromised client from lying about storage; that needs attestation, which a later PR adds by rotation.

## Data

New table `device_keys`:

| column | notes |
|---|---|
| `id` | surrogate primary key |
| `kid` | base64url(SHA-256(spki)), unpadded; indexed, not unique |
| `device_id` | FK, `on_delete: :delete_all`; nil for a Castmill OS host key |
| `os_host` | the `pc_id` for a Castmill OS host key, else nil |
| `alg`, `spki` | integer, bytea |
| `storage`, `derivation`, `min_os_release` | text; e.g. `os_root`, `castmill-os/key/v1`, `0.5.0` |
| `status` | `pending \| active \| retired \| revoked` |
| `status_reason` | `rotated \| revoked \| recovered \| superseded \| conflict` |
| `supersedes_id` | the key row this one replaced |
| `upgrade_token_hash`, `upgrade_token_fingerprint` | nullable; authenticated hash and versioned HMAC captured for a pending first-key upgrade |
| `activated_at`, `retired_at`, `last_used_at`, timestamps | |

- Partial unique indexes: one `active` and one `pending` key per device and per host; and `(kid) WHERE status IN ('active','pending') AND device_id IS NOT NULL`, so a live key is bound to one record. Login looks keys up by `(kid, subject)`, never by kid alone.
- `devices_registrations` gains `key_alg`, `key_spki`, `key_storage`, `key_derivation`, `key_min_os_release`, plus `host_kid`, `host_alg` and `host_spki` for Castmill OS, so the host proof can be verified at claim time and the host key copied from the registration when it is pinned (a `device_keys` row with `device_id` nil and `os_host` set, which `reclaim` and later `host` proofs verify against). A reclaimed Castmill OS key stays here until the supersede (ADR-0016 decision 8).
- `devices` gains `auth_floor_level` and `auth_floor_storage` (the highest ever active) and `auth_attention` (nil, `below_policy`, `key_unavailable`, `key_rejected`, `key_conflict`).
- `devices.token_hash` becomes nil in the transaction that commits the device's first key, and `devices.retired_token_fingerprint` (HMAC-SHA-256 of the token under a server secret; it can't log in) is set in the same transaction, only to recognize a replay of that token. The secret is a dedicated, persistent setting (`DEVICE_TOKEN_FINGERPRINT_KEY`, not derived from anything rotated per deploy), so detection survives restarts and is the same on every node. The fingerprint stores the secret's version (`v1:<hmac>`); rotating the secret keeps old versions for verification until no fingerprint uses them.
- New table `device_auth_nonces (nonce, purpose, subject, expires_at)`, separate from `webauthn_challenges`. Consumed with `DELETE ... WHERE nonce = $1 AND purpose = $2 AND subject = $3 AND expires_at > now() RETURNING`. Unused nonces don't accumulate: an index on `expires_at` backs a periodic job (every 5 minutes, in the existing maintenance queue) that deletes rows expired for more than a minute in bounded batches, and the per-IP rate limit on the challenge caps how many can be created between runs.

## The signed message

UTF-8 lines in a fixed order, joined with `\n`, no trailing newline. No value may contain `\n`; binary values are base64url without padding.

```
castmill-device-auth
v=1
purpose=<register|login|upgrade|rotate-old|rotate-new|host|enroll|reclaim>
origin=<scheme://host[:port] of the server>
subject=<hardware_id for register and for host during registration, the registration uuid for reclaim, device_id or hardware_id for login, else device_id>
kid=<kid of the signing key>
alg=<id>
nonce=<the server's nonce>
meta=<storage>;<derivation>;<min_os_release> of the key being registered, else empty
extra=<purpose-specific, else empty>
```

`extra` is `<new kid>.<new alg>.<new meta>` for `rotate-old`, the old kid for `rotate-new`, the output kid for `host`, `base64url(SHA-256(port map))` for `enroll` (ADR-0016 decision 7), and `<registration uuid>.<destination organization id>.<base64url(hardware_id)>.<output kid>` for `reclaim` (ADR-0016 decision 8; the dot never appears inside a uuid, a base64url value or a kid).

- **`reclaim`** is its own proof, never replaced by a `register` or `host` signature. When a claim would supersede any record or tombstone of a Castmill OS `pc_id` pinned to that host key (active or released, in any organization, the original one included), the claim waits for it: the server pushes `reclaim_challenge {nonce, organization_id}` on the device's private `registration:<registration uuid>` topic, the identity service signs `purpose=reclaim`, `subject=<registration uuid>`, `kid=<pinned host kid>` and `extra=<registration uuid>.<organization id>.<base64url(hardware_id)>.<output kid>` over that nonce, whose row is bound to the same `(reclaim, registration uuid)` (120 seconds); the server rebuilds the message from the pending registration's uuid and `hardware_id`, the claiming organization and the pinned host key, so the signed bytes bind the registration, the destination organization, the `hardware_id`, the output key the registration carries and the host key. The identity service derives the `hardware_id` and output kid itself and refuses to sign if the request names others, and the server verifies it against the pinned host key before the supersede. A proof for another registration or organization doesn't verify, and without one the claim is refused with a clear message.

- **`meta` binds the key's policy fields.** `register`, `upgrade` and `rotate-new` carry the new key's `storage`, `derivation` and `min_os_release` (each `[a-z0-9._/-]*`, empty when absent), and `rotate-old` repeats them in `extra`, so the signing keys endorse them. The server stores exactly the signed values and rejects a request whose fields differ. Trusted signers (the Castmill OS identity service, the Android plugin, the Electron main process) fill these values themselves; a renderer or web view only carries the signed result.
- **A host signature during registration** has no `device_id` yet: it signs over the output's `hardware_id`, like the registration signature. After the claim, `host` proofs use the `device_id`.
- **The subject of a Castmill OS rotation or enroll.** For `rotate-old`, `rotate-new` and `enroll`, a Castmill OS device app passes its `device_id` to the identity service as the subject. The server rebuilds the message with the `device_id` of the session (or of the bearer token for `enroll`), so a different subject fails verification.

- **The server rebuilds these bytes** from its own state: the stored `alg` and `kid`, an origin from its configured list, and the nonce it issued.
- **The client signs the origin of the server URL it was configured or provisioned with**, normalized as lowercase `scheme://host[:port]` with the default port omitted. It never takes it from a server response, a redirect or `location.origin` (webOS `file://`, Android `https://localhost` and electron `loadFile` have no useful origin). Test vectors cover the normalization.
- **Request purpose and signature purposes.** A challenge names the request, and the nonce row stores that purpose; each signature in the request has a fixed `purpose=` line, which the server writes itself when it rebuilds the bytes:

  | challenge `purpose` | signatures it carries (their `purpose=` line) |
  |---|---|
  | `register` | `register`, plus `host` for a Castmill OS host proof |
  | `login` | `login` |
  | `upgrade` | `upgrade` |
  | `rotate` | `rotate-old` and `rotate-new` |
  | `enroll` | `enroll` |
  | `reclaim` | `reclaim` (pushed, not requested) |

  A signature verifies only with the line its slot requires, so a signature made for one purpose can't be replayed in another slot or request, and all signatures of one request share its single nonce.
- **Nonces** are 32 random bytes, single use, valid for 120 seconds, bound to `(purpose, subject)`. A request that carries two signatures (rotation: `sig_old` and `sig_new`) signs both over the same nonce; their `purpose` lines differ (`rotate-old`, `rotate-new`), so neither signature can stand in for the other. The server verifies both and only then consumes the nonce once, in the same transaction as the write, so a failed or partial request leaves nothing reusable and a replay finds the nonce gone.
- **No timestamps.** Signage clocks are often wrong before NTP.
- **Shared test vectors** in `packages/castmill/test/fixtures/device_auth_vectors.json`, copied into the TypeScript, Go and Java tests.

## Flows

**Challenge.** `POST /device-auth/challenge {purpose, subject}` → `{versions: [1], nonce, accept}`, plus `active_kid`, `pending_kid` and `host_kid` (the pinned host key of that `pc_id`) only for subjects in the Castmill OS `hardware_id` format (the only clients that choose between derivations, and their IDs aren't guessable). The shape is the same whether or not the subject exists. Rate-limited per IP with `Castmill.RateLimiter`. A 404 tells a newer player that the server is older: it stays on bearer.

**Registration (pairing).**

1. The device fetches a `register` challenge, picks the first algorithm in its own preference list that is in `accept`, and generates the key.
2. `POST /registrations {v, hardware_id, nonce, key: {alg, spki, storage, derivation?, min_os_release?}, sig, host?: {alg, spki, sig}}`.
3. Pending registrations are keyed by `(hardware_id, kid)`: another key gets its own pincode and can't touch the first one. Pending registrations never pin a Castmill OS host key.
4. **The claim checks policy**: the claiming organization's minimum level, and for Castmill OS the `pc_id`'s pinned host key: a record or tombstone under that `pc_id` pinned to a different host key refuses the claim; superseding a record or tombstone of the same output (its `hardware_id`) pinned to the same host key, active or released and in any organization (the original one included), needs a `reclaim` proof (below); a new output of a PC whose host key is already pinned in the claiming organization needs only the registration's host proof matching that pin, and one in another organization needs a `reclaim` proof; a `pc_id` with no record or tombstone needs no proof beyond the registration.

   **Deleted or released while offline.** A device whose record was deleted or released while it was offline gets 401 `device_released` on its next login (never `key_rejected`), drops its credentials and registers again, so it shows a pincode. Claiming it supersedes the tombstone, so it needs the `reclaim` proof, which the identity service signs only under ADR-0016 decision 8's trusted boot/reset gate (someone at the device); a non-Castmill OS device has no host key and just pairs again. On failure the claim is refused with a clear message. Then the key and all verified signed metadata are copied from the pending registration to `device_keys` as active. `registration:<registration uuid>` carries `{device_id}` only, and the device logs in. No token is created or broadcast.
5. Keyed registration of new devices is behind the config flag `device_keys.enabled`. A registration with no key keeps today's flow, with PR 1's fixes.

**Login, on every connect.** `POST /device-auth/session {v, subject, nonce, kid, sig, offers?: [{alg, storage}]}`.

- The server loads the key by `(kid, subject)`, checks it is `active` or `pending`, verifies, and consumes the nonce.
- **Commit.** A `pending` key becomes active here, under a row lock, only if the key it supersedes is still `active` (for a bearer upgrade: `token_hash` is still the one the upgrade was authenticated with). Otherwise 401 `pending_rejected`: a failed commit always rejects the pending key, never the active one. The previous key becomes `retired(rotated)`.
- For a first-key upgrade, compare `token_hash` to the authenticated hash saved with the pending key. On success copy its saved fingerprint to `retired_token_fingerprint` and clear `token_hash` in that same transaction; discard the pending upgrade's saved hash and fingerprint.
- The answer is `{device_id, name, session, expires_in: 3600, upgrade?: {accept, reason}}`. `session` is `"cms1." <> Phoenix.Token` (its own salt) over `{device_id, key_id, scope}`.
- **Sessions end on time, also for open channels.** A channel joined with a session schedules its own stop at the session's expiry (`Process.send_after/3` with the remaining time, read from the verified token), so a copied session can't keep a channel open past its hour. The device logs in again before expiry (a fresh challenge and signature, when less than 5 minutes remain) and rejoins with the new session; a session is never renewed without a new signature.
- **Scopes:** `full`, and `maintain`, which may join the device channel only for update and desired-state messages and to report telemetry, and may call `/keys`. It receives no content.
- **Errors:** 401 `key_rejected` for a revoked or unknown key; `key_retired` for a retired one; `pending_rejected` for a pending key that was replaced, expired or cancelled. On every platform, a device whose pending key gets `pending_rejected` or `key_rejected` (or, for Castmill OS, isn't listed in the challenge) drops that key and retries once with its retained previous credential: the active key for a rotation, or its original token for a first-key upgrade. The previous credential is subject to normal verification; a rejected previous credential leads to the waiting state, not a downgrade or re-registration.
- **Which key a client signs with.** A client that addresses itself by `device_id` (browser, Android, Electron, webOS) and holds a pending key logs in with the pending key first, because that login is what commits it. Any answer from the server that rejects the pending key (`pending_rejected`, or `key_rejected` when the pending key itself was revoked) drops it and falls back as in "Errors"; only transport failures (network error, timeout, a 5xx) keep it and retry with the usual backoff. So a valid pending key is never discarded and a rejected one is never retried. With no pending key it signs with its active key. Castmill OS follows the challenge's `active_kid`/`pending_kid` instead.
- `offers` only decides whether to send `upgrade`.
- The session goes in the `DevicesChannel` join payload (`%{"session" => ...}` next to `%{"token" => ...}`) and in `Authorization: Bearer cms1....`, never in the `auth` query parameter. `authenticate_device` and `verify_device_token` branch on the prefix and check that the key is still active.
- **Bearer channels.** A legacy bearer channel has no session and no expiry: it stays authorized exactly as long as its token is valid, as today. It subscribes to `device_credential:<device_id>:bearer` like a keyed channel, so clearing the token (on the first key, a recovery or deletion) or blocking the device stops it at once, and every rejoin re-checks the token. It also holds a lease: every 10 minutes the channel re-reads the device's `token_hash` and blocked state and stops if the token it joined with is no longer valid, so a node that missed the broadcast stops it within 10 minutes. Bearer credentials count as level 0 for policy: HTTP authentication, joins and every lease check apply the organization's current minimum exactly as for keys, so once the minimum is above 0 and its `required_by` has passed, a bearer device gets only `maintain` access (updates, desired state, telemetry, `/keys` to upgrade) and no content; before `required_by` it keeps `full` access with `upgrade` and `auth_attention = below_policy`. A lease check that finds the scope narrowed stops the channel so it rejoins with the new scope. Bearer devices leave this state by upgrading to a key; until then this is the accepted level-0 behaviour.
- **Reconnects.** After a dropped socket the device rejoins with its current session while more than 5 minutes remain, otherwise it logs in again first (fresh challenge and signature); every rejoin re-checks the credential, its scope and the session's expiry. Retries back off (1 s doubling to 60 s), and while it can't reconnect the player keeps playing its cached content. A rejoin refused with `key_rejected` or `key_retired` goes to the waiting state, not to re-registration.
- **Sockets follow the credential.** The session reaches the server only in the channel join payload, after `DeviceSocket.id/1` has run, so the socket id can't name it. Instead `DevicesChannel.join/3` subscribes the channel process to `device_credential:<device_id>:<key_id or "bearer">` first and verifies the credential after subscribing, so a revocation can't fall between the check and the subscription: a revocation committed before the check fails the join, and one committed after it reaches the subscribed channel. Whenever a token is cleared or a key is retired, revoked, recovered or superseded, the server broadcasts on that topic only after that transaction commits, through `Phoenix.PubSub`, which reaches channels on every node of the cluster; a node that isn't clustered (e.g. briefly during a rolling deploy) still drops the channel at the session's expiry, at most an hour later, and rechecks the credential on every rejoin, and the channel stops (`{:stop, :credential_revoked}`), ending the device's content stream; `DevicesChannel` re-checks the credential on every rejoin. Other authenticated channels a device joins do the same.
- A Castmill OS device that was reinstalled logs in with `subject = hardware_id` and gets its `device_id` back.

**Bearer to key upgrade.** Server-initiated: a bearer login or join answer carries `upgrade` only when `device_keys.upgrade_bearer` is on. The device then calls `POST /devices/:id/keys {v, purpose: "upgrade", nonce, key, sig_new}`, authenticated by the bearer token. The key is stored `pending` and the owner is notified.

- **Conflicts.** The bearer tokens this replaces have leaked in the past, so anyone holding one may race the device. A second, different upgrade key while one is pending revokes both pending keys and sets `auth_attention = key_conflict`; the bearer token keeps working, so the screen doesn't stop. When the upgrade clears `token_hash`, the server keeps a non-authenticating fingerprint of the retired token (`retired_token_fingerprint`, HMAC-SHA-256 under a server secret). The fingerprint exists only when the token was seen during the upgrade. A recovery clears `token_hash` without the raw token, so it records no fingerprint: a later use of that pre-recovery token is an ordinary failed login with no `key_conflict` alert, an accepted gap, since the token can't log in either way. A bearer login whose token matches that fingerprint (compared in constant time, and only for that device's own fingerprint, under the same per-IP rate limit as logins) sets `key_conflict` and the owner gets a one-click recovery; any other invalid token is only a failed login, so an unauthenticated caller can't raise false alerts.
- When the key commits, `token_hash` becomes nil, an audit event is written and the bearer socket is disconnected.

While authenticating the first-key upgrade, the server computes the versioned HMAC from the verified raw token and stores it with the authenticated `token_hash` on the pending key; it never stores the raw token. Delete these pending values if the upgrade is cancelled, expires or is superseded; retain the fingerprint secret version until no pending or retired fingerprint uses it. The device retains its original token until it confirms successful login with the new key, then deletes it.

Server and device tests for these flows cover signed metadata surviving registration and claim, rejected pending upgrades retrying the original token, and fingerprint replay detection after activation, including rejection if the authenticated token hash changes before commit.

**Rotation with continuity.** The same endpoint with `purpose: "rotate"`, authenticated by a `full` or `maintain` session, carrying `sig_old` (`rotate-old`) and `sig_new` (`rotate-new`). The server requires:

- the signing key is `active`; a retired or revoked key never signs a rotation;
- the new key's level and storage are at least the record's floor and the policy minimum (lower only through owner recovery);
- the new key's `min_os_release` is at least the current key's, so a rotation can never re-allow an OS release the active key already excludes (a lower value only through owner recovery, shown to the owner);
- at most one committed rotation per device per day; a new request replaces an uncommitted pending key, which expires after 7 days;
- an audit event and an owner notification.

Until the commit the device keeps both keys, so a lost response can't strand it.

**A Castmill OS host key** rotates over a session of any record under that `pc_id` (subject = that record's `device_id`). Both keys are derived by the identity service, so it commits in the rotation transaction: the old host key becomes `retired(rotated)` and the pin of every record and tombstone under that `pc_id` moves to the new key. The once-a-day limit applies per host. Later challenges name it as `host_kid`.

The old host key's `kid` and `pc_id` remain as a lookup-only alias, retained with the claimed record or tombstone and created atomically with the pin change. `GET /device-auth/hosts/<host kid>` also resolves an unambiguous alias from a normally rotated host key to that same `pc_id`, so older reinstall media on a migrated Pi can recover its legacy ID even after the disk copy is lost. This extends the host lookup described under Castmill OS extras: its 404 applies when neither a current pin nor an alias matches. Never create an alias from a pending registration; reject an ambiguous mapping rather than choosing a PC. An alias grants no login, host proof, enrollment or registration authority: the current pin and the existing owner-approved recovery rules still apply. A host key marked compromised remains refused, not reactivated by lookup. Tests cover multiple rotations, disk loss and lookup through an old alias, unknown or ambiguous keys, and rejection of retired or compromised host proofs.

**Cascades.** Revoking a key, opening or completing a recovery, forbidding an algorithm or deleting the device revokes every `pending` key of that device in the same transaction.

**Recovery, for keys that died with app data.** PR 1 makes the window owner-opened, single use, at most 24 hours per device or 7 days in bulk, admin or manager only, and audited. With keys:

- the device sends `POST /registrations` with a **new** key, its `hardware_id`, and optionally the `device_id` it still has stored;
- with the window open, the request only creates a pending registration for that key and the screen shows its pincode; nothing is activated yet. The window alone doesn't authenticate the replacement: anyone who knows the `hardware_id`, including a revoked key's holder, could send a key. The owner approves the specific key by entering the pincode shown on that screen in the dashboard (physical presence), which also shows the key's alg and storage;
- the new key must meet the record's floor (level and storage) and the policy minimum. A lower recovery needs the owner to confirm the drop in the same step ("was ESP256/strongbox, now RS256/software"). A record that ever had a key is never recovered to a bearer token: a keyless recovery request for it is refused, and the lowest it can go is a key the platform reports as `software`. Keyless recovery exists only for records that never had a key. Then the server activates the new key, revokes every old and pending key, clears `token_hash`, closes the window and notifies the owner;
- with it closed: 403 `recovery_blocked`, no pincode.

**Browser after site data is cleared.** The browser's `machineId` and credentials are both in localStorage, so neither the old `hardware_id` nor `device_id` survives. It generates a new machine ID and key and makes an ordinary signed pending registration, showing its pincode; the server does not infer a match to an old record. In the dashboard an authorized admin or manager selects the existing device, opens its recovery window, and chooses recovery rather than new-device claim, entering the code shown on that screen. The server associates that specific unexpired pending registration and its verified key with the selected device only at approval. It applies the same window, floor, downgrade confirmation, revocation and audit rules above; the code alone never authorizes recovery.

Approval atomically rechecks authorization, the open window, the unexpired single-use registration and its signed key, and that the new machine ID is not already bound to another device. It then replaces the selected record's hardware ID and key, consumes the registration and window, and notifies the waiting browser on its private registration channel with the existing `device_id`. A normal claim and a recovery cannot both consume the registration; a collision, expired code or closed window changes neither record. Rate-limit code attempts. Tests cover clearing both identifiers, successful recovery preserving the device record, and rejected expired, reused, unauthorized and conflicting-ID attempts.

An old key is never brought back, and a record that had a key never gets a bearer token. Castmill OS uses recovery only for real identity changes, per PC (ADR-0016 decision 8).

**Revocation.** "Revoke key" sets the key and any pending key `revoked` and disconnects its sockets. The next login gets 401 `key_rejected`. The device app then shows "waiting for owner" and polls (5 s, backing off to 60 s) instead of deleting its credentials and re-registering, which `device.ts:1660-1670` does today. The way back is a recovery window.

**Detecting a stolen key.** Each login records the key, IP and time (`last_used_at`, plus a device event). Castmill alerts the organization's admins and device managers, and sets `auth_attention = key_conflict`, when:

- one key holds live sessions from two different IPs at once;
- a revoked or retired key is used after the change, which counts only when its signature over a fresh nonce verifies against that stored key (a request that merely names its kid is a failed login and raises nothing);
- a key that was idle for weeks logs in from a network the device never used.

The alert offers "Revoke key". On Castmill OS, revoking an output key whose root is intact is followed by an owner-approved recovery that binds a key with the next derivation label (ADR-0016 decision 4): whoever holds only the old key can't derive the new one. Every Castmill OS release carries at least one unused label beyond the newest it ever activates, so a device whose only supported key (v1) is revoked can still derive a fresh v2 key for that recovery; a release that somehow has no unused label left needs current media first, as for old media. A stolen root (someone booted their own media and read it) is not fixed by a reflash: ADR-0016 decision 1 restores the root from EFI on x86 and from OTP on a Pi, so a reflashed PC derives the same keys the thief can. The owner marks the PC's root compromised in the dashboard, which revokes every key bound to that `pc_id` and records the root's host key as compromised, so the server refuses any key whose host proof uses it. Then:

- **x86 (EFI-stored root):** the root is replaced explicitly, not by a reflash. With physical access, the installer's "reset device identity" step deletes the EFI variable and generates a new root, which gets a new host key; the owner approves that key through the recovery window by entering the pincode the screen shows. Keys derived from the old root stay revoked.
- **Pi (OTP root, can't be changed):** the root can never be trusted again. The PC stops using root-derived keys: it generates a random device key kept on its boot media (storage `software`, derivation none), and the owner approves it through the recovery window with the pincode. The server keeps the `pc_id`'s old host key refused, so a root-derived key from that Pi is never accepted again, and the dashboard shows the PC as running without hardware-backed identity. Replacing the board restores it.

A Pi that only lost its output key, with an intact root, uses the next derivation label as above.

**Raising a minimum.** The organization minimum level comes with the policy PR. Before `required_by`, logins carry `upgrade` and `auth_attention = below_policy`. After it, sessions are `maintain`, so a device can still receive the app or OS update that lets it rotate. Devices that offer nothing better stay in "Needs attention".

**Existing sessions follow policy and key changes.** A session names its key (`key_id`) and scope, and every use (`verify_device_token`, each channel join) re-reads the key's status and the organization's current minimum, so a scope granted before a policy change is narrowed (`full` to `maintain`) or refused on the next use rather than lasting until expiry. Raising the minimum, passing `required_by`, forbidding an algorithm or revoking a key also broadcasts on the affected credentials' topics after commit, so open channels stop and rejoin with the scope that applies now.

**Castmill OS extras** (ADR-0016): the per-PC enroll (`purpose=enroll`, from a claimed record with that `pc_id`, same organization), sent only when the agent reports `auth_upgrade_ready` (both slots resolve port keys), host pinning (a `pc_id`'s first host key is pinned only by a claim that carried that host key's proof, or by an organization admin confirming it in the dashboard; an enroll from a device that is still on bearer never pins on its own, so the order in which PCs enroll can't decide who owns a host; an enroll is recorded as pending, and the output renames, the bearer upgrade and `persist` happen only once the pin is confirmed; a first pin is refused while another organization holds active legacy records of that `pc_id`, until it releases them or its admin confirms the same host key; tombstones are released ownership, superseded only with a `reclaim` proof, as in ADR-0016 decision 7), a `duplicate` answer to an enroll from another host key once a `pc_id`'s host key is pinned (nothing changes on the pinned records) and to a bearer login whose token matches the retired-token fingerprint of a record under a pinned `pc_id` (which also sets `key_conflict`), `persist` and `otp_allowed` in the login answer, a host lookup, `GET /device-auth/hosts/<host kid>` → `{pc_id}` from a claimed record or tombstone that pins that host key, 404 otherwise (never from pending registrations), rate-limited per IP like the challenge. A Pi that lost its disk copy uses it to get back a legacy `pc_id`, which OTP doesn't hold. Also `min_os_release` per key and per enrolled PC, with OS targets below either refused. There is no login with a retired key, not even a `maintain` one. A device rolled back to an older release whose installer can only derive the retired key gets 401 `key_retired` and shows "waiting for owner" with the reason. Its way back is installing current media, whose identity service derives the active output and host keys and logs in normally, with no owner window and no other key (ADR-0016 decision 6); the dashboard names the release it needs. The `min_os_release` floor keeps the server from offering such a rollback in the first place.

## Platforms

Every web-based client picks an algorithm by calling `generateKey` and a test sign and verify in preference order, never by reading the User-Agent, and reports the result and storage class in telemetry. Every signer exposes a structured `signAuth(fields)` that builds the message itself and accepts `rotate-old` only for another key it holds.

| Platform | Key now | Storage | Later, by rotation |
|---|---|---|---|
| Castmill OS | Ed25519 derived from the hardware root, signed by a root service | `os_root` | TPM P-256, derivation v2, ML-DSA-65 |
| Browser | Ed25519 if available (Chrome 137+, Firefox 129+, Safari 17+), else ESP256 | `webcrypto_nx` in IndexedDB, then `navigator.storage.persist()` | |
| electron-player (Electron 32) | Ed25519 through Node `crypto` in the main process | PKCS8 file in userData (`software`); see below | Windows CNG/TPM by an electron-updater release |
| Android, API 23+ | ESP256 in Android Keystore, StrongBox on API 28+ when it works, else TEE | `strongbox` / `tee` | attested key |
| Android, API 22 | ESP256 through `KeyPairGeneratorSpec`, else RS256, else bearer, each only after a sign verified in the plugin | `keystore_sw` unless `KeyChain.isBoundKeyAlgorithm` says otherwise | |
| webOS 4.x+ (native and legacy adapter) | ESP256, extractable, after the device probe | PKCS8 in a SCAP file (native) or localStorage (adapter); `software` | Ed25519 once firmware has Chromium 137+ |
| Legacy adapter on Crosswalk 23 (Chromium 53) | ESP256 if the probe passes, else bearer | `webcrypto_nx` | no reinstall: the adapter JS comes from the server |
| webOS 3.x (Chromium 38), WebKit webOS, no secure context | bearer | | RS256 after a probe (decision 1) |

- **Castmill OS:** the bridge exposes `auth_keys`, `auth_sign` (register, login, upgrade only), `auth_rotate`, `auth_enroll`, `auth_reclaim` and `auth_persist`; `auth_rotate` and `auth_enroll` take the subject, and `auth_reclaim` takes the registration uuid, destination organization id, `hardware_id`, output kid and nonce, checks the last two against what it derives, and signs only with the host key it holds. The shared vectors include `reclaim` messages. `auth_sign` carries the challenge's `kid` and `host_kid` to the identity service, which signs with that derivation or refuses. The agent's identity service picks keys and builds messages; the renderer only carries them.
- **Electron:** the key is software everywhere. On Linux and macOS the file is 0600; on Windows `chmod` does nothing, so it relies on the profile's ACL plus `safeStorage` (DPAPI), which protects only against other Windows users. Signing stays in the main process behind `signAuth`.
- **Android:** new methods on `CastmillPlugin` (`getKeyCapabilities`, `generateKey`, `signAuth`, `hasKey`, `deleteKey`), Java, no dependencies, on a background thread. Aliases are versioned (`castmill-device-key-v1`). A recorded alias whose key is missing counts as no key. Set `android:allowBackup="false"`. Ed25519 is not used: StrongBox doesn't support it. The storage class comes from the generated key itself, not from what was requested: `KeyInfo.getSecurityLevel()` on API 31+ (`SECURITY_LEVEL_STRONGBOX` → `strongbox`, `TRUSTED_ENVIRONMENT` → `tee`, else `keystore_sw`) and on API 28–30, where `isInsideSecureHardware()` can't tell StrongBox from the TEE, from how the key was made: a generation with `setIsStrongBoxBacked(true)` either succeeds in StrongBox (`strongbox`) or throws `StrongBoxUnavailableException`, after which the TEE fallback is checked with `isInsideSecureHardware()` (`tee` or `keystore_sw`); before API 28, `isInsideSecureHardware()` alone (`tee` or `keystore_sw`). It is still a reported class until attestation. StrongBox is tried first on API 28+; when its generation fails (common on API 28–30 hardware) the plugin generates in the TEE and reports `tee`, never `strongbox`, so the fallback is visible as the key's storage in the dashboard and sets the floor. A later rotation from a `strongbox` key to a `tee` one is refused by the floor like any downgrade, unless the owner confirms it in recovery.
- **Andromote** reads the player's bearer token from `CapacitorStorage.xml` to enroll. The server PR ships a single-use enroll ticket endpoint (1 hour, requested over a session). The Android player upgrades to a key only when the server lists the ticket endpoint and andromote, if installed, advertises ticket support. Andromote's `enrollment_secret` moves to a key in a later PR. Zero-touch enrollment keeps working throughout: until both conditions hold the Android player stays on its bearer token, so Andromote can still read it, and once they hold, Andromote enrolls with a ticket instead of the token. An older Andromote installed after the player has a key can't read a token and doesn't know tickets: it registers as a pending installation, which the device page shows under Remote as "Waiting for approval", and an admin approves it there as for any manual enrollment; it can then update itself to a ticket-capable version.

## What changes later without reinstalling

| Change | How |
|---|---|
| A stronger algorithm, or post-quantum | Add the verifier, put it in `accept`; devices rotate after an app update or OTA release |
| Hardware-backed storage (TPM, StrongBox) | App or OS update creates the key; rotation signed by the current key |
| Requiring verified hardware | An attestation PR adds the column and verifier; devices rotate to an attested key |
| Retiring an algorithm | `deprecated` (no new keys), then an organization minimum; `forbidden` only after a break |
| A protocol v2 | `versions` in the challenge; `v` in every message |
| A bearer device to a key | `upgrade`, after an app update and the operator's flag |

## PR plan

Each PR ships alone and keeps every deployed player and Castmill OS release working.

1. **PR 1 (agreed):** `autorecover_until` defaults to nil and 9999 rows are migrated; no same-IP recovery; caps, single use, roles and audit for windows; `:crypto.strong_rand_bytes` pincodes; the registration upsert no longer replaces pincodes; claims reach only the requester, with a bridge for deployed players: they read only `data.pincode` and join `register:<hardware_id>` with `{pincode}`, so `RegisterChannel.join/3` keeps accepting that topic but verifies the pincode against the pending registration, subscribes that channel process to the private `registration:<registration uuid>` topic and forwards `device:registered` with today's payload. The join subscribes to the private topic before it checks the pincode, under the registration's row lock (`FOR SHARE`, which the claim's `FOR UPDATE` waits for), so a claim either commits after the subscription and reaches it, or commits before the check, and then the join itself delivers the credentials: deployed players already join with the pincode they were given, which proves they are that registration's requester, so the join replies with `device:registered` carrying today's payload. Delivery is acknowledged by use, not by the push: every pincode-authenticated join repeats it until the device's first successful login with those credentials, which drops the stored copy, so a push lost in transit or a player that stops before saving them gets them again on its next join. The claim keeps them encrypted and drops them after 24 hours without a login; after that the owner re-pairs the screen. A deployed player doesn't keep its pincode across a restart: one that restarts before delivery registers again and shows a new pincode, and its earlier registration's credentials can't reach it, by design, since only the requester holding that pincode may receive them. The dashboard marks the claimed device "waiting for first connection" and, when the same `hardware_id` shows a new pending registration, offers "Claim the new code" for that device, which moves the record to the new registration and drops the undelivered credentials. No credentials go to a request that can't prove it holds the original pincode. The same covers a player that was offline when its screen was claimed. `POST /registrations` with only a `hardware_id` never returns credentials; it gets a new pending registration, so knowing a hardware ID can't take over a claimed screen. No claim falls between the two. The claim broadcasts only on the private topic, so other subscribers of `register:<hardware_id>` get nothing; and a duplicate `POST /registrations` for a `hardware_id` that already has a pending registration never returns that registration's pincode: each request gets its own registration and pincode (requester-isolated, since an unauthenticated caller can't prove it is the same screen), the response carries only its own code, and a channel join matches the pincode to its own registration, so whoever knows a screen's hardware ID can't learn the code it shows or receive its credentials. Duplicates are rate-limited per IP and per `hardware_id`, and older pending registrations for that `hardware_id` expire as usual; `verified_device_id` everywhere in `DevicesChannel`; `RemoteIp.client_ip`; rate limits on `/registrations`; no `hardware_id` or token in logs (including `android-legacy-machine.ts:40`); the legacy adapter reports `navigator.userAgent` and whether `crypto.subtle` and IndexedDB exist.
2. **`feat(server)`: DeviceAuth.** The registry and verifiers (-19, -9, -257), message builder and vectors, migrations, nonce table, challenge, session (`full`, `maintain`), keys and keyed-registration endpoints, keyed recovery with floors, cascades, revoke API, socket ids and disconnects, the andromote ticket endpoint. Flags `device_keys.enabled` and `device_keys.upgrade_bearer` ship off.
3. **`feat(device)`:** an optional `Machine.deviceKeys` capability (`list`, `create`, `signAuth`, `promote`, `remove`), keyed registration and login, acting on `upgrade`, the `key_rejected` waiting state, and the browser integration. `ResourceManagerOpts.authToken` becomes `getAuthHeader: () => Promise<string | undefined>`, backed by a session holder that re-logs in when less than 5 minutes remain and once on a 401; native downloads take the header per call. Every holder of `device.token` (device.ts:554, 607, 2421, 2447, 2695, `android-legacy-file-storage.ts:365`) is on the checklist.
4. **`feat(device)`: Castmill OS.** `castmill-os.ts` uses the bridge methods when the bridge version has them and the agent says `auth_upgrade_ready`, plus the Castmill OS server extras.
5. **electron-player.**
6. **android-player:** Keystore plugin and `allowBackup="false"`; then andromote's ticket support.
7. **webOS and the legacy adapter,** after the on-device probes.
8. **Dashboard:** each device's key (alg, storage, history), "Revoke key", "Needs attention", conflicts, recovery that binds a new key and shows a downgrade.
9. **Policy:** organization minimum level with its impact count, `maintain` after `required_by`. Later, each on its own: attestation, ML-DSA and hybrids, Castmill OS TPM keys.

**Turning it on.** Keep both flags off until PR 1, PR 2, PR 3 and PR 8 are deployed, the keyed recovery controls (including selecting an existing device and approving a browser's new pincode) are available, PR 2 and 3 are past their rollback window, and any rolling deploy has finished. The operator then turns on `device_keys.enabled` and only afterwards `device_keys.upgrade_bearer`. Both new keyed registrations and upgrades need the recovery controls: a browser that loses site data needs them to regain its existing record. From then on, rolling the server back below PR 2 is unsupported: upgraded devices have no token.

castmill-os ships its ADR-0016 work in parallel; its bridge methods are unused until PR 4.

## Accepted risks in v1

- **Storage is reported, not proven.** Until attestation is added (by rotation, without a protocol change), a compromised client can report a stronger storage class than it has. Floors stop reported downgrades only.
- **Software keys.** Electron, webOS and any PC whose root can't be trusted hold software keys; their compromise is detected (conflict rules) rather than prevented.
- **No human review gate.** Design questions raised in review are settled in this document; a change of decision updates it rather than living in PR comments.
- **Review and coordination.** Security review is done by adversarial review agents on each implementation PR, not by a separate sign-off. This note and castmill-os ADR-0016 change together: a change to a shared message, bridge method or derivation rule updates both in the same round. Open follow-up for ADR-0016 §7: its migration sequence must add the owner-confirmation gate before pinning ("Castmill OS extras", host pinning), since a bearer-authenticated enrollment alone no longer pins a host key. Platforms whose probes in "Device tests still needed" haven't passed stay on bearer (PR 7 waits for them), and the irreversible step, turning on `upgrade_bearer`, comes only after the gates in "Turning it on".

## Rejected or narrowed review points

- **Attestation storage and an ML-DSA verifier in v1** were dropped: nothing produces or checks them yet, and rotation adds them later without a protocol change.
- **Refusing a pending upgrade "from a different connection"** was replaced by the conflict rule: connections are not an identity.
- **A `maintain` session for a retired Castmill OS key** (ADR-0016 decision 6) was dropped: older installers can't select such a key, and a retired key that can still log in is a standing risk. Rolled-back devices go through the owner recovery window instead.

## Device tests still needed

- WebCrypto ECDSA, and storing an exported key, on Crosswalk 23 and on webOS 3.x and 4.x signage firmware; whether `crypto.subtle` exists on the native webOS `file://` origin.
- SHA256withECDSA versus SHA256withRSA on the Android 5.1 fleet; that "Clear data" deletes Keystore keys; StrongBox generation time.
- Whether Go 1.27 `crypto/x509` writes ML-DSA SPKI.

## Decisions on the former open questions

1. **RS256 is level 1.** webOS 3.x (Chromium 38) and Android API 22 use RS256 when ECDSA fails the on-device probe and RS256 passes it; only devices where neither passes stay on bearer. A signed key, even RS256, is better than a reusable bearer secret, and the organization minimum can exclude level 1 later.
2. **Sessions last 1 hour,** and the organization minimum level ships in the dashboard with the policy PR (owner-set, showing how many screens it would stop before saving), not as server config.
3. **Lower level or storage needs the owner.** Rotation never lowers level or storage; recovery may, only with an explicit owner confirmation that shows the drop.
4. **The operator of each deployment turns on `upgrade_bearer`.** On castmill.com that is the operations owner, and only after PR 2 and PR 3 have run for 14 days with no rollback and the gates in "Turning it on" are met; after that, rolling back below PR 2 is unsupported.
