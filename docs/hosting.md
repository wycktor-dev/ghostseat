# Hosting your own server

[Português](pt-BR/hosting.md) · [Using the app](using.md) · [Examples](examples.md) · [Common problems](troubleshooting.md)

The server introduces people to each other and serves the web page. No video goes through it, so any computer is strong
enough. What it needs is **an https address that everyone can reach**: browsers refuse cameras and the app refuses servers
without it.

1. [Put a server up](#1-put-a-server-up)
2. [Choose who gets in](#2-choose-who-gets-in)
3. [Set up the apps](#3-set-up-the-apps)

## 1. Put a server up

| Where | Address | Good for |
| --- | --- | --- |
| [Your PC, temporary address](#your-pc) | Made for you, changes each time | Trying it, a single evening |
| [Your PC, own domain](#your-pc-with-a-fixed-address) | Yours, fixed | A PC that stays on |
| [VPS](#vps) | Yours, fixed | Always on, full control |
| [Shared hosting with Node.js](#shared-hosting) | Given by the host, or yours | Always on, no maintenance |

### Your PC

1. Install **Ghostseat Server**.
   - Windows: [Ghostseat-Server-Setup.exe](https://github.com/wycktor-dev/ghostseat/releases/latest/download/Ghostseat-Server-Setup.exe)
   - Linux: `flatpak install --user https://wycktor-dev.github.io/ghostseat/ghostseat-server.flatpakref`
2. Open it. The server is already running, on port 7800.
3. In **Access from the internet**, pick **Temporary address** and accept the download.
4. Wait until it says **Address reachable from the internet**. In our tests that took about ten minutes. Then copy the address: it is what your friends need.

The temporary address is a [Cloudflare quick tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/).
It works behind CGNAT and without touching the router, but Cloudflare offers it for testing, with no guarantee, and the
address changes every time the server opens. If it is not ready after twenty minutes, pick **Off** and then
**Temporary address** again to get another one.

Closing the window leaves the server running in the tray. **Stop server** ends it. It updates by
itself when no room is open.

### Your PC with a fixed address

You need a domain. Then pick one of these and type the address in **Own domain**. **Test**
goes out to the internet and back to check it.

**A named Cloudflare tunnel.** Free with an account, works behind CGNAT, and no port has to be opened. Follow
[their guide](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) and point the
public hostname to `http://localhost:7800`.

**Port forwarding and a reverse proxy.** Only without CGNAT.

1. Point the domain to your public IP. If the IP changes, use a dynamic DNS client.
2. Forward ports 80 and 443 of the router to this PC.
3. Run [Caddy](https://caddyserver.com), which gets the certificate by itself, with this `Caddyfile`:

```
ghostseat.example.com {
	reverse_proxy localhost:7800
}
```

### VPS

Any Linux. Point the domain to the IP of the VPS, and let ports 80 and 443 through its firewall.

**With Docker.** The package brings the server and [Caddy](https://caddyserver.com), which gets the certificate by itself.

```sh
curl -L https://github.com/wycktor-dev/ghostseat/releases/latest/download/Ghostseat-Server.tar.gz | tar -xz
cd ghostseat-server
echo "GHOSTSEAT_DOMAIN=ghostseat.example.com" > .env
docker compose up -d
docker compose logs server | grep admin     # if nothing shows, wait a few seconds and run it again
```

The last line shows a link that ends in `/admin#` and a key. Open `https://your-domain/admin#key` and create the password
of the panel.

Groups, the password and the key of the open rooms are in the `data` volume. To copy them out:
`docker compose cp server:/home/node/data ./backup`. The copy opens your groups to whoever has it, so keep it private.

**Without Docker,** with [Node.js](https://nodejs.org) 20 or later, installed for the whole system. The server runs without a screen and updates itself.

```sh
sudo useradd --system --create-home --home-dir /var/lib/ghostseat --shell /usr/sbin/nologin ghostseat
curl -L https://github.com/wycktor-dev/ghostseat/releases/latest/download/Ghostseat-Server.tar.gz | sudo tar -xz -C /opt
sudo tee /etc/systemd/system/ghostseat.service > /dev/null <<'S'
[Unit]
Description=Ghostseat signaling server
After=network-online.target
Wants=network-online.target

[Service]
User=ghostseat
Environment=GHOSTSEAT_DATA_DIR=/var/lib/ghostseat/data PORT=7800 HOST=127.0.0.1
ExecStart=/usr/bin/env node /opt/ghostseat-server/launch.mjs
Restart=always
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/ghostseat

[Install]
WantedBy=multi-user.target
S
sudo systemctl enable --now ghostseat
sudo journalctl -u ghostseat | grep admin
```

The last line shows the same kind of link as above.

Put [Caddy](https://caddyserver.com) in front for the domain and the certificate, with the same `Caddyfile` as above.

New versions are downloaded to the data folder, checked against the project's signing key, and used as soon as no
room is open. Set `GHOSTSEAT_AUTO_UPDATE=0` to turn that off.

### Shared hosting

Works on any plan that runs Node.js apps, such as Hostinger's.

1. Fork this repository and connect the fork to the host's Node.js app, or upload the content of `Ghostseat-Server.tar.gz`.
2. Start command: `npm start`. There is nothing to build.
3. Set `GHOSTSEAT_DATA_DIR` to a folder outside the app, such as `~/.ghostseat`. Hosts replace the app folder on each update, and that folder keeps the groups, the panel's password and the key of the open rooms.
4. Set `GHOSTSEAT_ADMIN_KEY` with the value from `node scripts/admin-key.mjs https://your-address`, if the host does not show the log where the server prints the setup link.

The app checks for new versions only when it is started by `launch.mjs`. On a host that deploys from Git, update by
syncing the fork.

## 2. Choose who gets in

Until you do this, **anyone with the address can create rooms**. It is done in the panel: the window of Ghostseat Server,
or `/admin` on the address of the server.

1. Click **Add group**. Give it a name, a keyword and how many people fit in it.
2. Turn on **Require a keyword** and confirm.
3. Send your friends the address and the keyword.

Each person types the keyword once and takes a seat in the group. After 7 days away the seat is free for someone else.

- **Taking someone out** ends their access at once and suggests a new keyword. Whoever is already in stays.
- **Several groups** share the same server without seeing each other's rooms: a room is only found with its code or link.

### Limits

**Change limits**, in the panel, sets how many rooms may be open at the same time (40 at first, up to
1,000) and how many people fit in each one (10 at first, up to 30). It counts at once, and lowering it closes no room and
takes nobody out. Think before raising the people per room: the video leaves the computer of whoever streams, once for each
viewer.

The variables `GHOSTSEAT_MAX_ROOMS` and `GHOSTSEAT_MAX_MEMBERS` set the starting numbers, until something is chosen in the panel.

### Copies

**Download copy** saves the groups, the keywords and the people with access in one file, encrypted with the
password you type. **Restore** replaces what the server has with it, also on a new server, after showing what is
inside. Whoever was taken out since then types the keyword again. Without that password, nobody opens the file, not even you.

**Copy key**, only in the panel on the web, makes a key that only downloads that copy, for a program that
saves one before each update. Put the file in `docs/private/copy-key.json` and run
`node scripts/fetch-copy.mjs <output file>`. The copy still opens only with the panel's password. Changing that password
ends the key. Whoever finds the key cannot read the groups or change anything, but keep it private all the same.

### The password of the panel

In the window of Ghostseat Server there is no login, because whoever is at the computer already controls it. To open the
panel from elsewhere, create a password in it first, with **Panel password**.

**Forgot it?** Delete `admin.json` in the data folder and start the server again: the log shows a new link to create one.
If you set `GHOSTSEAT_ADMIN_KEY`, the link that came with it works again. The groups stay.

## 3. Set up the apps

Each person who will **create rooms** does this once:

1. On the first screen of Ghostseat, next to **Server**, click **Change**.
2. Paste the address and click **Use server**.
3. Type the keyword, if there is one.

Or open the address in a browser, on the computer that has the app, and click **Use in the app**.

- **To only join a room, nothing has to change:** its link already leads to the right server. The short code only works in an app set to the same server.
- **To go back** to the server that came with the app: **Change**, then **Use the default**.
- With a temporary address, repeat this whenever it changes.

## When someone cannot connect

The server only introduces people. If both sides are behind CGNAT without IPv6, the video has no way through. A TURN
server solves it, at the cost of its bandwidth: set `GHOSTSEAT_TURN_URL`, `GHOSTSEAT_TURN_USER` and
`GHOSTSEAT_TURN_PASSWORD`. All options are in [.env.example](../.env.example). Other causes are in
[common problems](troubleshooting.md).

## How much it takes

Measured on a small shared plan, one process handles far more people than friends need: 400 connected people used less
than 1% of a core and 90 MB. The limits that matter are the host's own.
