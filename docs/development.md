# Development

You need [Node.js](https://nodejs.org) 24, [Go](https://go.dev) 1.26 and the GStreamer development files
(Fedora: `gstreamer1-devel gstreamer1-plugins-base-devel`).

```sh
npm start                                                # signaling server on http://localhost:7800
(cd engine && go build -o bin/ghostseat-engine ./cmd/engine)
cd app && npm install && npm start                       # the app, using the server above
```

`GHOSTSEAT_SERVER=https://address` makes the app use another server.

## Tests

```sh
npm test                          # server, updater and interface logic
(cd engine && go test ./...)       # engine
cd tests && npm install          # screen tests: real apps and a browser, with no window and no noise
```

| Screen test | What it covers |
| --- | --- |
| `end-to-end.mjs` | Create, join, stream, watch, and a server that dies and comes back |
| `room.mjs`, `clicks.mjs`, `dialogs.mjs` | Tiles, buttons that answer over their whole area, dialogs that never resize on their own |
| `panel.mjs` | Keyword in the app and in the browser, and the owner's panel from the first password to removing someone |
| `host.mjs` | The server app: port, address, panel without a login, and a client that changes to it |
| `settings.mjs`, `camera.mjs` | Limits, warnings, camera |
| `floating-window.mjs` | Floating window beside a fake Discord, inside an invisible KWin |
| `sound-split.mjs` | Discord and the app itself stay out of the captured sound, in a private PipeWire |
| `flatpak-update.mjs`, `file-update.mjs` | Install one version, update to the next, open again |
| `two-homes.mjs` | Two simulated homes, each behind its router: the camera and the screen arrive with common and difficult routers. Linux only, not in CI |
| `slow-network.mjs` | The picture does not freeze when a simulated home connection loses packets |
| `hide-and-show.mjs`, `crash.mjs`, `av-sync.mjs` | Picture after hiding, crash of the app, audio and video delay |

## Releases

Push a tag such as `v0.5.0-beta`. The [workflow](../.github/workflows/release.yml) builds everything, installs it on
clean Windows and Linux machines, runs the screen tests, updates from that version to a later one, and only then
publishes. A push to the `rehearsal` branch does the same without publishing.

Repository secrets: `GHOSTSEAT_SERVER` (server address placed in the app), `GHOSTSEAT_UPDATE_KEY` (Ed25519) and
`GHOSTSEAT_FLATPAK_KEY` (GPG). In a fork, create your own keys and replace `app/update-key.pub`.
