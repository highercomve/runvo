# Runvo as a desktop app

A window around the web pages, with a tray icon, made with [Electrobun](https://electrobun.dev). It starts the Runvo in `~/.local/share/runvo-desktop` if it doesn't run yet; Docker is needed. That is an ordinary installation: phones, webhooks and Telegram reach it as always, and it goes on running when the window is closed.

    export HUTCH_HOME=~/.cache/runvo-hutch PATH=~/.cache/runvo-hutch/bin:$PATH
    hutch electrobun build --env=dev
    build/dev-linux-x64/Runvo-dev/bin/launcher

`RUNVO_FOLDER` names another installation. `RUNVO_ADDRESS` only shows a Runvo that runs somewhere else.

`hutch` brings the types of Electrobun into `.hutch`. `bun run check` leaves out the files that need them; check those with `bunx tsc -p apps/desktop`.
