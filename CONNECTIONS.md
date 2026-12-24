# Cloud connections

## Chat toggles and managed local AI access

After enabling Local AI setup, a chat's AI toggle asks you to confirm the chat
name/ID, existing profile, and resulting read/send scope. ON atomically adds that
chat to monitoring and the existing managed local-only profile; OFF removes it.
Turning off the final chat leaves an explicit empty scope. The credential, token
expiry, and unrelated clients' grant definitions are preserved. OFF also blocks
other clients from that chat because monitoring selection is a shared gate.

ON requires an active, matching protected profile. Missing, revoked, expired, or
locked setup produces an actionable error and opens the setup wizard, never
automatic enrollment or replacement credentials. If enabling a previously
disabled chat would also grant it to a manual/remote token or token-free local
client, the toggle stops; review those clients' scopes under **AI 存取** first. The same check applies when the setup wizard first enables Local AI setup and when automatic monitoring adds a newly discovered chat; such chats are skipped and named in the discovery warning. Automatic monitoring adds a new chat for reading only; chats already in the profile keep the permission they have.
OFF remains available with missing or locked credentials. Existing manual-only
configurations must explicitly enable managed Local AI setup before using ON in
this dashboard flow.

To change several chats at once, reopen the setup wizard: an active setup offers
**更新範圍**, which replaces the confirmed scope in place (`PUT
/admin/accounts/:id/local-setup/scope` with `chatIds`, the `currentChatIds` it
was reviewed against, `autoMonitorNewChats` and `confirmed: true`). The profile
name, bearer and expiry stay the same, so local AI clients keep working without
re-enrolling. The confirmation lists newly added chats and every chat whose
monitoring and AI access will stop. Chats monitored outside the managed scope
(possible with releases before 0.7.6) start selected in the wizard, so one
confirmation reconciles them. The same ownership, conflict and stale-scope checks
as a single toggle apply; narrowing never waits on a locked profile.

To let the local AI send to an automatically added chat, tick **允許傳送** beside
it in the wizard's confirmation step and choose **更新範圍**. The request then
carries the complete `sendChatIds` list and the `currentSendChatIds` it was
reviewed against; both must be present, every ID must be in `chatIds`, and a
concurrent change is refused with `chat_access_changed`. An update without them
keeps the sending permission of every chat already in the scope, and chats it
adds may send. Allowing sending needs the unlocked profile and is audited per
chat. Turning a chat's AI toggle on also grants read and send, as its
confirmation says. Disabling and enabling Local AI setup again keeps read-only
chats read-only unless they are ticked.

Saved authorization and LINE receiver health are separate. A saved toggle does
not prove live reception; consult each monitor stream's fresh success/error
evidence. The permission request has a deadline and does not wait for LINE polls.
After a lost response, the UI rereads saved scope without automatically retrying
the change. Concurrent or stale confirmations must be reviewed again. Restart
uses the committed scope. The dashboard-only PATCH requires `confirmed: true`
and the current snapshot from the chat's `/access` endpoint; the old bare
`{enabled: true}` request is rejected.

LineBridge runs on your computer and reaches LINE here. An AI controlling this computer's terminal can use the loopback gateway; a remote cloud AI needs a reachable gateway. The portable bundle includes Node and a tray launcher on Windows/macOS; Linux is headless-only. Tunnel helpers are optional separate installations available through the dashboard. Scoped, expiring Bearer tokens are required by default, including localhost. Create one under **AI 存取**; read grants include archive search, while send grants are independent.

To let a manual token send to fewer chats than it can read, choose **編輯範圍** on it, keep **傳送** on and set **傳送範圍** to **指定聊天室**; **與讀取相同** (the default) makes sending follow the read scope. The dashboard-only `POST /admin/tokens` and `PUT /admin/tokens/:id/grants` accept this as an optional `sendChatIds` list in a grant. It needs `send: true`, at least one chat, no duplicates, and only chats in `chatIds` when that is given. An update that omits a stored `sendChatIds` while `send` stays on is refused with `send_scope_omitted`; to make sending follow the read scope again, also list that account ID in the top-level `sendFollowsRead` array. `currentGrants` must include the current `sendChatIds`, and a concurrent change is refused with `token_scope_changed`.

For portable installs, put the chosen official connector on PATH before starting LineBridge, or set its absolute path using `LINE_BRIDGE_CLOUDFLARED`, `LINE_BRIDGE_TAILSCALE` or `LINE_BRIDGE_NGROK`. The ngrok preparation button can also install its verified binary into the data directory. Account binding and local CLI use do not require a connector.

Forward only the actual gateway port reported by `status` (default 3211). The administrator interface stays on loopback (default port 3210); never forward it. Keep the background service running: closing the browser or choosing **Quit tray (keep service running)** leaves monitoring and owned connectors running. **Stop service and quit** or `linebridge stop --data-dir DIR` stops the verified service, monitoring and its owned connectors; confirm `status: stopped` using the same data directory. The cloud connection's **停止** button stops only that connector. Quick Tunnel, Cloudflare Tunnel + Access, ngrok, Tailscale Funnel and installed-client Tailscale Serve are supported.

An unsupported provider saved by an older installation falls back to local access. Choose a supported provider in the dashboard to restore remote access; saved Cloudflare named-tunnel settings remain available.

## MCP client setup

LineBridge exposes stateless Streamable HTTP MCP at the gateway's `/mcp` endpoint, using JSON responses. A local Codex host on Windows/macOS can use the supported [preview/install/verify/uninstall flow](CODEX.md): its stdio adapter reuses an existing protected profile, defaults to read tools, and requires explicit consent for persistent configuration. Other compatible HTTP MCP clients can use `/mcp` with a scoped Bearer token supplied through private credential settings; include Cloudflare Access credentials when required. The adapter is a local process and does not register a cloud Dot/ChatGPT connector.

An AI with terminal access on the same Windows/Mac computer can use the existing protected CLI profile without MCP registration or a tunnel. A cloud-only agent needs a reachable HTTPS gateway and separately authorized credentials; the local wizard profile cannot be used through a tunnel. Linux hosts can use HTTP/MCP clients, and the supported LineBridge CLI and service now run on Linux too (headless `serve`; no tray). Creating a tunnel or granting remote access requires the user's authorization and is not implied by local installation.

## Test from the cloud VM

Choose a provider, start it, then click **複製雲端 AI 測試指令**. Give the non-secret instructions to the cloud AI; inject its scoped LineBridge token through the client’s private credential settings or protected environment, never conversation text, command arguments or logs. A successful connection from this PC does not establish that the VM can reach it. Each VM/network may filter different hostnames, IP addresses or protocols.

The dependency-free `examples/probe-connection.mjs` runs on Node 18+ from the VM. Set `LINE_BRIDGE_TOKEN` in its environment and run `node examples/probe-connection.mjs URL`. It checks DNS, LineBridge health, unauthenticated rejection, scoped API, admin isolation and MCP tool discovery. It does not contact LINE or send messages. Without a token, it checks reachability and unauthenticated rejection only.

## ngrok

Choose **ngrok · HTTPS 公開網址**, click **準備 ngrok 連接器**, and enter the account's **Authtoken** locally. It is encrypted in SQLite and passed through the child process environment; it is not written into YAML, command arguments, audit logs or status responses. The local download checks the pinned archive SHA-256 and version 3.39.11 before installation. Changed downloads are refused until LineBridge's pins are updated. An already installed native ngrok can also be selected with `LINE_BRIDGE_NGROK`. One-click ngrok installation is not available on Linux in this release (no verified Linux download yet); install ngrok yourself and put it on PATH or set `LINE_BRIDGE_NGROK` to its absolute path.

Optionally enter an account-assigned/custom ngrok domain without a scheme; leave blank for ngrok's default. Start obtains the HTTPS URL from the owned agent. The agent forwards only the gateway; request inspection, stored inspection bodies, remote management and update checks are disabled. AI requests include `ngrok-skip-browser-warning: LineBridge` along with the LineBridge Bearer token. Stopping the connector or gracefully stopping the service stops this agent; quitting only the tray leaves it running. [ngrok agent configuration](https://ngrok.com/docs/gateway/agent/config/v3).

## Tailscale Funnel

Choose **Tailscale Funnel · HTTPS 公開網址**. It reuses the installed, signed-in client and defaults to HTTPS **443**, which is separate from Serve's default 8443. Ports 8443/10000 can also be chosen. The AI needs no Tailscale client or tailnet membership. Funnel device authorization and HTTPS capability must be available; when approval is needed the app returns the validated Tailscale consent link.

Existing routes on the selected port are never overwritten. An exact matching external route may be reused without claiming ownership; otherwise choose another port. Stopping the connector or gracefully stopping the service removes only the matching route created in this run, and refuses cleanup if another process changed it. Quitting only the tray leaves the route running. Private Serve routes on other ports remain intact. Bearer authentication and admin isolation apply to public Funnel traffic. [Funnel CLI](https://tailscale.com/docs/reference/tailscale-cli/funnel).

**同一台主機 · 直接連線** is available for local use with a Bearer token. The CLI alone has an explicit `--trust-local` development opt-in restricted to direct loopback, the local provider, and requests without browser/proxy metadata. Services started by the tray enforce tokens. Selecting a tunnel does not grant token-free access, and an invalid supplied token never falls back to local trust.

## Quick Tunnel

Install the official cloudflared separately and make it available on PATH before starting LineBridge, or set its absolute path with `LINE_BRIDGE_CLOUDFLARED`; it is not included in the portable bundle. Select **Cloudflare Quick Tunnel · 免帳號**, then **啟動連線**. The connector obtains a temporary `https://….trycloudflare.com` URL without an account or domain. Copy it and append `/mcp` or `/api/v1` in the AI client, alongside its Bearer token. Stop closes the owned connector and clears the URL; restarting obtains another URL. Public DNS may need time to propagate.

The URL is Internet-reachable; authentication comes from the LineBridge token, without Cloudflare Access. Quick Tunnel is temporary, has no uptime guarantee, limits concurrency and does not support SSE. LineBridge uses JSON MCP responses. See [Cloudflare Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/).

## Cloudflare account sign-in

The OAuth Client ID is a local setting, not bundled with the npm distribution. Existing settings and encrypted grants carry over when the same data directory and vault are reused on the same OS.

Use **連接 Cloudflare** to authorize in the browser. The dashboard opens a browser tab and also shows a login link. The callback is `http://127.0.0.1:3210/oauth/cloudflare/callback` (use the same loopback hostname through the SSH forward when managing a VM). LineBridge verifies a ten-minute, one-use state and PKCE S256 before exchanging the authorization code. OAuth and connector tokens are encrypted in SQLite; the interface exposes status and expiration only. Expired authorization needs another sign-in; automatic refresh is not implemented. An already configured tunnel uses its separate connector token.

To configure a different account or a separately installed copy, register a private client using **Authorization Code**, response **Code**, authentication **None (PKCE)**, and the exact callback above. Save its Client ID under **OAuth 應用程式設定**. Private Cloudflare clients are limited to members of their owning account. A distributable public OAuth application requires a separate verified-domain registration. See [Cloudflare client registration](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/) and [OAuth integration](https://developers.cloudflare.com/fundamentals/oauth/integrate-with-cloudflare/).

Required permissions:

| Cloudflare permission | OAuth scope |
| --- | --- |
| Account Settings Read | `account-settings.read` |
| Cloudflare One Connectors Write | `teams-connectors.write` |
| Access: Apps Write | `access-app.write` |
| Access: Policies Write | `access-policy.write` |
| Access: Organizations Read | `access-org.read` |
| Access: Service Tokens Write | `access-service-token.write` |
| Zone Read | `zone.read` |
| DNS Write | `dns.write` |

Scope names follow [Cloudflare's canonical scope catalog](https://github.com/cloudflare/mcp/blob/main/src/auth/derived-oauth-scopes.json).

## Create a protected hostname later

After sign-in, select an authorized account and its domain. Complete Cloudflare Zero Trust organization setup first if the account does not have one. Enter a new full subdomain and click **建立受保護連線**. LineBridge refuses existing DNS records and an existing Access application for that hostname.

Setup creates an Access application, a 30-day service token and Service Auth policy, a remotely managed tunnel, its gateway-only ingress, then the proxied CNAME. Access is installed before DNS. The connector remains stopped until **啟動連線**. If setup fails partway, the interface reports its saved stage; inspect the recorded resources in Cloudflare before attempting another setup. LineBridge does not delete or overwrite existing resources automatically.

**顯示 AI 連線憑證** reveals the service credentials locally in a temporary dialog. Store these on the trusted AI host, together with its scoped LineBridge token:

```text
Authorization: Bearer <LineBridge AI token>
CF-Access-Client-Id: <Cloudflare service token ID>
CF-Access-Client-Secret: <Cloudflare service token secret>
```

Cloudflare supplies an Access assertion at the origin. LineBridge validates its signature, issuer, audience and expiry. The UI distinguishes connector readiness from an actual validated Access request. Service credentials need replacement when their 30-day lifetime ends. **撤銷 OAuth 連線** revokes account API authorization; it does not remove a created tunnel, DNS, Access policy or service token. Stop a connector with **停止**.

Manual configuration of an existing Tunnel + Access application remains available in its disclosure panel.

## Installed Tailscale client

Select **Tailscale Serve · 私人 tailnet**. **連接 Tailscale** reuses the installed client and its saved account. An already connected client needs no browser sign-in. Otherwise LineBridge runs `tailscale up --json --timeout=4s`, preserving existing preferences, and opens only a validated Tailscale login URL if authentication is needed. Device approval is shown separately.

Once connected, **啟動連線** configures private HTTPS Serve on port 8443. The AI host must belong to the same tailnet. The app refuses a conflicting route or Funnel on that port and stops only its own matching route. It does not enable public Funnel. See the [Tailscale CLI](https://tailscale.com/docs/reference/tailscale-cli) and [Serve documentation](https://tailscale.com/docs/reference/tailscale-cli/serve).

## Verification

Node tests exercise the OAuth code exchange, state/PKCE replay protection, encrypted secrets, provisioning order, DNS conflict refusal and partial failures using a synthetic HTTP transport. HTTP tests cover the loopback callback exception and gateway authentication. `tests/tunnel-smoke.mjs` explicitly starts a disposable Quick Tunnel with a synthetic-only database and checks live HTTPS, token enforcement, inaccessible admin routes, official-client MCP and cleanup.

```powershell
node tests/tunnel-smoke.mjs
```

For a test host whose OS resolver cannot resolve newly issued Quick Tunnel names, the test supports a per-process Cloudflare DNS-over-HTTPS lookup. TLS hostname verification stays enabled and OS DNS settings are unchanged:

```powershell
$env:LINE_BRIDGE_TUNNEL_DOH = '1'
node tests/tunnel-smoke.mjs
Remove-Item Env:LINE_BRIDGE_TUNNEL_DOH
```

The live check on this PC used that option. Named-tunnel provisioning is covered by mocks; the deferred hostname means real DNS/Access provisioning and protected named-tunnel traffic are not yet verified. No live LINE message was sent.
