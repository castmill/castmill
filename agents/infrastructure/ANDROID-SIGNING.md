# Android Release Signing (Capacitor Player and Andromote)

How to sign production builds of the Capacitor Android player
(`packages/platforms/android-player`, `com.castmill.android.app`) and Andromote
(`packages/platforms/andromote`, `com.castmill.andromote`).

## Rule: one key for both apps

Sign both apps with the **same release key**.

- **Hardware ID.** Andromote must report the `hardware_id` the player
  registered with (`Settings.Secure.ANDROID_ID`). On Android 8+ (API 26+),
  `ANDROID_ID` is different for each signing key. With different keys the
  agent falls back to reading the player's value as root from
  `/data/system/users/0/settings_ssaid.xml` and reports
  `id_source: "ssaid_player"`. That file is binary XML (ABX) on Android
  12+; the agent converts it before parsing. On Android 7.1 and older, `ANDROID_ID` is the
  same for every app.
- **Updates.** Android only installs an update over an app signed with the
  same certificate. Changing a key later means uninstalling, which loses the
  app's data; on API 26+ it also changes the player's `ANDROID_ID`, so devices
  register again under a new ID.

The legacy wrapper (`com.optimalbits`, from `android-app`) has its own key, and
this guide does not change it. Andromote follows the Capacitor player's
`ANDROID_ID`. With only the legacy wrapper installed on API 26+, the IDs match
only if Andromote is signed with the legacy key.

## 1. Get or create the key

The repository and CI contain no keystore.

**If release players already exist**, find the key they were signed with:

```bash
adb shell pm path com.castmill.android.app      # package:/data/app/.../base.apk
adb pull /data/app/.../base.apk player.apk
apksigner verify --print-certs player.apk        # note the SHA-256 digest
keytool -list -v -keystore candidate.jks         # compare with the candidate keystore
```

If the digest equals the debug key's (`~/.android/debug.keystore`, alias
`androiddebugkey`, password `android`), the fleet runs debug-signed builds.
Decide whether to keep that key, or to move to a new key with a reinstall.

**If there is no production key**, create one once:

```bash
keytool -genkeypair -v \
  -keystore /secure/path/castmill-release.jks \
  -alias castmill \
  -keyalg RSA -keysize 4096 -validity 10000
```

Keep the keystore outside the repository, in restricted secret storage (a
password manager vault or a CI secret), with an encrypted offline backup.
**Losing the key means no more updates for installed apps.** Never commit the
keystore or its passwords.

## 2. Configure signing

Both Gradle builds read the same environment variables
(`android/app/build.gradle` in each package):

| Variable                       | Value                                    |
| ------------------------------ | ---------------------------------------- |
| `CM_ANDROID_KEYSTORE`          | absolute path to the JKS/PKCS12 keystore |
| `CM_ANDROID_KEYSTORE_PASSWORD` | keystore password                        |
| `CM_ANDROID_KEY_ALIAS`         | key alias                                |
| `CM_ANDROID_KEY_PASSWORD`      | key password                             |

If any of them is missing, `assembleRelease` **silently signs with the debug
key**. Always verify the result (step 4).

```bash
export CM_ANDROID_KEYSTORE=/secure/path/castmill-release.jks
export CM_ANDROID_KEYSTORE_PASSWORD='…'
export CM_ANDROID_KEY_ALIAS=castmill
export CM_ANDROID_KEY_PASSWORD='…'
```

## 3. Build

In the same shell:

```bash
# Capacitor player: web build + cap sync + assembleRelease
yarn workspace @castmill/android-player android:build:prod
# → packages/platforms/android-player/android/app/build/outputs/apk/release/app-release.apk

# Andromote (the installation's server is required)
yarn workspace @castmill/andromote build:release -PandromoteDefaultBaseUrl=https://…
# → packages/platforms/andromote/android/app/build/outputs/apk/release/app-release.apk
```

Set the release version with `CM_ANDROID_VERSION_NAME=1.2.3` (versionName
1.2.3, versionCode 10203, and Andromote's `AGENT_VERSION`), or
`CM_ANDROID_VERSION_CODE` for the code alone; Android refuses to update an
app to the same or a lower `versionCode`. The player's release build also
needs the installation's servers (`@castmill/device` `build:release`, see the
player README).

## 4. Verify

```bash
apksigner verify --verbose --print-certs \
  packages/platforms/android-player/android/app/build/outputs/apk/release/app-release.apk
apksigner verify --verbose --print-certs \
  packages/platforms/andromote/android/app/build/outputs/apk/release/app-release.apk
```

Both must print the **same certificate SHA-256 digest**, and it must not be the
debug key. `apksigner` is in `$ANDROID_HOME/build-tools/<version>/`.

## 5. Install

```bash
adb install -r app-release.apk
adb shell am start -n com.castmill.andromote/.MainActivity   # Andromote: leave the stopped state once
```

`INSTALL_FAILED_UPDATE_INCOMPATIBLE` means the installed app was signed with
another key. Uninstalling first is the only fix, and it removes the app's data
(player registration, Andromote enrollment).

## CI (when added)

Store the keystore as a base64 secret, decode it to a temporary file at the
start of the job, set the four variables from secrets, build both apps in the
same job, run the `apksigner` check from step 4, and delete the keystore file
at the end. Limit who can read these secrets.
