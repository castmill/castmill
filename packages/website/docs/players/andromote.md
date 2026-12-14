---
sidebar_position: 10
title: Andromote remote management
description: Remotely view and control rooted Android players, transfer files and share the clipboard from the dashboard.
---

# Andromote remote management

Andromote lets authorized users control a rooted Castmill Android player from the dashboard. It shows the whole Android screen, not only the player, and accepts touch, keyboard and system buttons. You can also transfer files in both directions and copy text to and from the device. It replaces third-party tools such as TeamViewer.

Andromote is a separate app that runs next to the [Android player](/docs/players/android). Once it is installed and provisioned, it works unattended: no one has to confirm anything on the device, also after a reboot.

| Property | Value |
| --- | --- |
| Android versions | 4.4 (API 19), 5.1 (API 22), 11 (API 30) and 14 (API 34) or later |
| Requirements | Root access (`su`), or a loopback adb shell |
| Network | Outbound HTTPS only. Devices behind NAT work without open ports. |
| Who can use it | Admins, managers and device managers of the organization |

## Install and provision

1. Build or download the Andromote APK. Sign release builds with the **same key as the Castmill player**. On Android 8 and later, the device ID depends on the signing key, and Andromote must report the same ID as the player.
2. Install it and start it once, so Android allows it to start at boot:

   ```bash
   adb install -r andromote-release.apk
   adb shell am start -n com.castmill.andromote/.MainActivity
   ```

3. Let the superuser app (Magisk or SuperSU) grant root to `com.castmill.andromote` automatically.

Register the Castmill player with your organization first. Andromote looks the device up by the player's ID, and the server ignores it until the player is registered.

Andromote reads the player's credentials, so it usually enrolls itself without approval. When it cannot use them, the device shows **Waiting for approval** in the dashboard.

Andromote takes the server address from the Android player app (`com.castmill.android.app`) and otherwise connects to the server it was built with (`-PandromoteDefaultBaseUrl`, required for release builds). The older Castmill player app does not share its server address. If you host your own server and use the older player, or want to use a different server, provision the address before you start Andromote:

```bash
echo '{"base_url": "https://your-server"}' > castmill-andromote.json
chmod 644 castmill-andromote.json
adb push castmill-andromote.json /data/local/tmp/
```

Andromote only trusts this file when only its owner can write to it. Production builds accept only `https://` server addresses.

## Start a remote session

1. Open **Devices**, select the device and go to the **Remote** tab. The **Maintenance** tab also has a shortcut.
2. The **Remote management** panel shows whether Andromote is online. If the installation waits for approval, check the model and versions and select **Approve**.
3. Select **Open Andromote**. The remote session opens in a new tab.

In the session you can:

- Click, drag and scroll on the screen. On touch screens, gestures are sent to the device.
- Type with your keyboard while the screen has focus. Press **Ctrl+Alt+Shift** to release the keyboard.
- Use the device buttons: Back, Home, Recent apps, notifications, volume and power.
- Open **Files** to browse the device, upload and download files, create folders, and rename or delete entries.
- Open **Clipboard** to send text to the device clipboard or read it.
- Change the **Quality**, or switch to full screen.

The device shows a small "Remote session active" badge while someone is connected. A device has one session at a time. Starting a new one ends the previous one. Sessions end after four hours, or when the device or the viewer stays disconnected for two minutes.

## Security and activity log

- Traffic between the device, the server and your browser uses TLS (HTTPS and WSS). Session tokens are short-lived and tied to the user who started the session.
- Each Andromote installation has its own revocable token. Select **Revoke access** to disconnect the device and end its session.
- **Recent activity** in the panel lists enrollments, sessions (who, when, duration) and file transfers. Clipboard contents and file data are never stored.

## Self-hosting notes

Your reverse proxy must allow WebSocket upgrades on `/andromote/relay/websocket`, and requests of at least 60 seconds on `/andromote/poll`. The device waits up to 45 seconds for a session, and the server allows up to 50. With several web servers, set `ANDROMOTE_BRIDGE_PORT` (and optionally `ANDROMOTE_BRIDGE_HOST` and `ANDROMOTE_BRIDGE_SECRET`) so servers can forward sessions to each other. The bridge authenticates servers with an HMAC handshake but does **not** encrypt session data (screen, input, clipboard and files). Run it only on a private network you trust, or protect that link yourself, for example with a VPN or WireGuard tunnel between the servers.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| The panel says **Not installed** | Andromote has never reached the server. Check the network, and check that the app was started once after installation. |
| The panel stays **Offline** | Root was not granted, or the device has no network. The app's main screen shows the last error. |
| The device has a different ID than the player | Andromote is signed with a different key than the player. It falls back to the player's ID when it has root, but sign both apps with the same key. |
| Black screen in the session | Some devices block capture of protected content. The session switches to JPEG when the browser cannot decode H.264. |
