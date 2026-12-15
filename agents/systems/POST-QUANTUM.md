# Post-Quantum Cryptography

What Castmill does about quantum-vulnerable cryptography, what is
deliberately postponed, and the rules that keep old players working.

## Threat model in short

- **Key exchange** (ECDHE, X25519 in TLS) is the urgent part: traffic
  recorded today can be decrypted once a large quantum computer exists
  ("harvest now, decrypt later"). The fix is hybrid **ML-KEM**
  (`X25519MLKEM768`), which still includes X25519, so it is never weaker
  than today.
- **Signatures** (RSA, ECDSA, Ed25519 in passkeys, certificates, app
  signing) can only be forged once such a computer exists, so they can wait
  for ecosystem support (**ML-DSA**).
- **Symmetric crypto and hashes** need 256-bit strength: AES-256, SHA-256
  or better.

## Current state

| Area | Status |
| --- | --- |
| Backend outgoing TLS (database, Redis, SMTP, integrations) | Hybrid ML-KEM preferred: Erlang/OTP 29 on OpenSSL 3.5 (Debian trixie images) |
| Secrets at rest | AES-256-GCM (`Castmill.Crypto`, `Castmill.Encryption`) |
| Token hashing, fingerprints | SHA-256 |
| Phoenix tokens, webhook and OAuth signatures | HMAC-SHA256 |
| Device tokens | Argon2 |

### Runtime requirement

Hybrid ML-KEM in the backend needs **OTP 29+ linked against OpenSSL 3.5+**.
OTP 28 supports the groups but does not prefer them by default, and
OpenSSL 3.0 (Debian bookworm) cannot do ML-KEM at all, so connections fall
back to plain X25519. The Dockerfiles use `hexpm/elixir:*-erlang-29.*-debian-trixie-*`
and a `debian:trixie` runner for this reason. Self-hosters building their
own images should do the same.

To check a runtime:

```elixir
{:ok, s} = :ssl.connect(~c"cloudflare.com", 443,
  verify: :verify_peer, cacerts: :public_key.cacerts_get(),
  server_name_indication: ~c"cloudflare.com",
  customize_hostname_check: [match_fun: :public_key.pkix_verify_hostname_match_fun(:https)])
:ssl.connection_information(s) |> elem(1) |> Keyword.get(:selected_group)
# => :x25519mlkem768
```

Both ends must support ML-KEM. Against a server that does not, the
connection uses a classical group as before.

## Rules: old players must keep working

The legacy Android player (Android 5.1, Crosswalk / Chrome 38,
`minSdkVersion 22`) and old WebOS players cannot do TLS 1.3, X25519 or
ML-KEM. They support TLS 1.2 with P-256 ECDHE. Therefore:

- **Never make post-quantum TLS mandatory** for endpoints players use: no
  TLS 1.3-only policies, no "post-quantum only" settings, keep classical
  TLS 1.2 ECDHE suites. Hybrid policies that *prefer* ML-KEM are fine.
- **Never change the Android release signing key.** Key rotation needs APK
  signature scheme v3 (Android 9+); older devices cannot update an app
  signed with a different key. Keep v1 (JAR) signing enabled while
  `minSdkVersion` is below 24 (the Android Gradle plugin does this by
  default).
- **Test certificate changes on old hardware.** Old Android has a fixed,
  ageing root store; a new certificate authority or key type can silently
  break them.

## Postponed

| Item | Where | Why postponed | Revisit when |
| --- | --- | --- | --- |
| Passkeys on ML-DSA | Dashboard `pubKeyCredParams` (signup, setup-passkey, complete-recovery, settings); `session_controller.ex`, `admin_passkey_controller.ex` | No browser or authenticator supports ML-DSA COSE algorithms yet | Platform authenticators ship ML-DSA. First make admin passkey verification algorithm-agile: `supported_key?/1` accepts only ES256 and RS256 key shapes |
| Electron player TLS | `packages/platforms/electron-player` (Electron 32, Chromium 128) | Major Electron upgrade; needs its own testing on player hardware | Next: upgrade to an Electron built on Chromium 131+ (standard ML-KEM) |
| Electron device ID uses SHA-1 | `electron-player/src/main/api/machine.ts` (`getMachineGUID`) | An identifier, not a security control; changing it changes every Electron device's ID | Combine with a device-ID migration; use SHA-256 like the WebOS player |
| Android APK signing (RSA-2048) | `android-player/android/app/build.gradle` | See the signing-key rule above | Android supports post-quantum APK signatures and Android < 9 players are retired |
| Legacy Android/WebOS players on classical TLS | Legacy adapter player | Chrome 38 / old WebOS cannot do ML-KEM | Accepted risk until the hardware is retired |
| TLS certificates on ML-DSA | Load balancer and custom domain certificates | Public CAs and browsers do not issue or accept them yet | CA/browser support, then test on old players |

Not applicable: MD5 and AES-128 appear only in LG's vendored SCAP type
definitions (`webos-player/public/lib/storage.d.ts`); the player never calls
them.
