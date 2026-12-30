# Runvo as a desktop app

A window around the web pages, with a tray icon, made with [Electrobun](https://electrobun.dev). It starts the Runvo in `~/.local/share/runvo-desktop` if it doesn't run yet; Docker is needed. That is an ordinary installation: phones, webhooks and Telegram reach it as always, and it goes on running when the window is closed.

    export HUTCH_HOME=~/.cache/runvo-hutch PATH=~/.cache/runvo-hutch/bin:$PATH
    hutch electrobun build --env=dev
    build/dev-linux-x64/Runvo-dev/bin/launcher

`RUNVO_FOLDER` names another installation. `RUNVO_ADDRESS` only shows a Runvo that runs somewhere else.

`hutch` brings the types of Electrobun into `.hutch`. `bun run check` leaves out the files that need them; check those with `bunx tsc -p apps/desktop`.

## Notifications

Sign in and open Inbox → Notifications → Turn on. After you confirm, a key named **Runvo desktop notifications** appears under Keys. It reads only notification messages. Turn off revokes it, and you can also revoke it under Keys. The app keeps its key and last notification position in a mode-600 file under `$XDG_CONFIG_HOME/runvo-desktop` (usually `~/.config/runvo-desktop`). Each Runvo address, including a remote `RUNVO_ADDRESS`, has its own file. The sandboxed web view receives only the key's fingerprint for approval.

Notifications arrive while the tray is running, even with the window closed. Runvo keeps the newest 256 notification events on the server. Requests from one step are grouped and the tray shows at most one notification per step per minute. After a break, more than three waiting notifications become one summary. Answered requests are skipped. If the desktop service rejects a notification on Linux, the app retries with growing pauses. A crash after the service accepts a banner and before Runvo saves progress can show that banner again.

On Linux, install `notify-send` (usually from `libnotify-bin` or `libnotify`) and `gdbus` (usually from the GLib tools package). Runvo calls them directly with arguments and checks whether the notification service treats the body as plain text or markup. Electrobun 2.0.8 uses a shell for its Linux notification sender and exposes click events on macOS. On Linux, **Open Runvo** on a notification opens its item when the service offers actions and `stdbuf` is available. The tray's **Open Runvo** works as usual.

On a real desktop, install the packaged app and approve notifications once as the owner. Create a question, an approval, and a failed run and check the system banners. On a desktop that reports clicks, click each kind of banner or choose its **Open Runvo** action and check that the matching item opens with Runvo in the foreground. Repeat with the window closed and the tray still running. The banners should appear without another approval.
