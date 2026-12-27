# Notes for the README

Setup steps found while testing. They go into the project's `README.md`, which is written along with each milestone and finished before the first release. Names below are those of the final app; the test used `hn-app` and `hn-hooks`.

## Tailscale (tested 2026-12-26, Tailscale 1.104.7)

You need a free Tailscale account. Nothing has to be installed on the computer, since Tailscale runs in the app's own containers. It works beside a Tailscale already installed there, also with another account.

1. **Choose the account.** A personal one is best. In a company network, colleagues may reach the login page, and an administrator may have to allow Funnel. If you share your network with others, limit the app's address to your own devices in Tailscale's access rules.
2. **Sign in twice.** The app shows two links, one for the private address and one for the public one. (A third appears only if you switch on opening the app through Funnel.) Open both and check that the page uses the right account.
3. **Allow the two features.** The app shows a link for each: *Serve* with HTTPS certificates (private address) and *Funnel* (public address). Open both and press enable. Being signed in isn't enough; until then Tailscale answers "Serve is not enabled on your tailnet".
   Then open the [DNS page](https://login.tailscale.com/admin/dns) and enable **MagicDNS** and **HTTPS Certificates**, if they aren't on. An older network can have MagicDNS off.
4. **On the phone,** install Tailscale, sign in with the same account and switch it on. It uses one account at a time, so if you also use a work account, switch before opening the app.
5. **Open the private address** on the phone: `https://runvo.<your network>.ts.net`. The first time can take some seconds, while the certificate is made.
   - "This site can't be reached", `DNS_PROBE_FINISHED_NXDOMAIN`: MagicDNS is off (step 3), or Tailscale is off on the phone. After enabling it, switch Tailscale off and on again. If it stays, set Android's *Private DNS* to Automatic.
6. **Check the public address.** Only `/hooks/…` and `/answer/…` may answer; everything else gives "not found". The app's page does this check for you.

To do in the app: show these links in onboarding, notice by itself when a step is done (it can read whether MagicDNS and certificates are on from `tailscale status --json`), give the address only when everything is on, and explain the "not enabled" answer in plain words.

## Signing in to the agents (tested)

| Agent | How |
|---|---|
| Claude | Open the link, paste the code back |
| Codex | Open the page and type the code shown. Device-code sign-in may have to be allowed in the ChatGPT account |
| agy | Open the link, paste the code back |
| OpenCode, pi | Not tested yet |

## Still to write

Requirements (Docker version, disk, filesystem), `./setup` and `./start`, backup and restore, updates, GitHub and GitLab connections, `gh` and `glab`, Gmail, Slack, Telegram, the bot account, the option to open the app through Funnel with a passkey, removing the app.
