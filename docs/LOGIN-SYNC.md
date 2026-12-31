# Login sync

Sign in once in your own Chrome and the browser on your host can use that login. You choose each site. Signing out in your Chrome signs the host out too.

It is a browser extension on your device and a part of the browser host that takes logins, keeps them encrypted and moves them into the host's browser. Only [sites with a recipe](../recipes/README.md) can sync. None ships yet, so for now this is for testing with recipes of your own.

## Set it up

1. The host needs an address your device can reach, the same as for [pairing a phone](HANDOFF.md#pair-a-phone).
2. In Chrome 137 or later, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked** and pick `dist/login-sync` in the install (or in a checkout after `npm run build`).
3. On the browser host, run `browser-relay sync pair --label "My laptop"`. Enter the address and the 6-digit code in the extension's page. A code works once, for 5 minutes. One wrong guess uses it up.
4. In the extension, choose **Sync this login** for a site. Chrome asks you to let the extension reach that site.

Where [latch decides](PROTOCOL.md#leases-from-latch), the device also waits until you let it in there. Until then the extension shows no sites, and the host does not tell it which ones sync.

## What to expect

- **The host already signed in?** It keeps that login. The extension asks before it replaces one that works.
- **A login the site does not accept** is undone at once: the host gets back what it had. Sign in on the host instead.
- **Host away?** The extension keeps the login, encrypted to the host, for at most 24 hours.
- **Signing out** in your Chrome deletes that login from the host. It leaves a login someone made on the host by hand, and logins from other devices.
- Agents wait while a login is moved in or deleted. Pages of that site that are open on the host go to its front page.
- A session that uses a [browser elsewhere](INSTALL.md#another-browser-for-one-identity) takes no logins.

## Take it back

| To | Run on the host |
|---|---|
| See sites, and each device with its full key ID and whether it is allowed | `browser-relay sync` |
| Remove a device, with every login it sent | `browser-relay revoke --device ID` (IDs are in `browser-relay devices`) |
| Remove it in latch too, where latch lets devices in | `latch browser revoke device ID`, on the machine latch runs on. For a device `latch browser` does not list, give the full key ID from `browser-relay sync` |
| Delete one site's login | `browser-relay sync delete SITE` |
| Stop, for one session or all | `browser-relay sync off [--all]` |
| Stop for good on this host | `browser-relay sync lock` |
| Use a new encryption key | `browser-relay sync new-key` |
| Pair a device again as the same one | `browser-relay sync pair --replaces ID` |

A session that is not running, or a host that was offline when latch removed a device, deletes the logins when it next starts or connects, before any agent can act.

If you turn latch off for a session (`browser-relay latch off`), every device latch let in has to pair again once the session restarts: without latch, the host cannot know whether latch removed one in the meantime. `browser-relay sync` lists those devices. In the extension choose **Forget this host**, then pair with `browser-relay sync pair --replaces ID`. The logins they sent stay on the host. To delete them, run `browser-relay revoke --device ID` with the old ID.

If the host's browser, or a part of it that keeps logins, crashes within a minute of a login being moved in or deleted, the session ends. At the next start that site starts signed out, and then gets its stored login back if it has one. A login someone made there by hand has to be made again.

Deleting a login here signs this browser out. The site may still accept a copy: use its own "sign out everywhere" to end it there.

## What is protected, and how

- The extension reads only the items the site's recipe names, encrypts them to the host's key (HPKE) and signs each message with a key that cannot leave the browser. What carries them, such as the viewer's server or Tailscale, sees only encrypted data.
- On the host each login is a file encrypted with a key from the macOS Keychain or Secret Service, the same store as [generated passwords](PROTOCOL.md#passwords-the-agent-never-sees). Only the current login of a site is kept, and the previous one while a new one is checked.
- Login values never go to an agent, a log, a command line or an error message.
- Treat a paired Chrome as trusted: until you remove it, it can send the host any login it holds. A lost laptop is a device to remove.
- Chrome's own protection of cookies on disk does not limit an extension you gave access to a site.
