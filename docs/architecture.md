# How it works

| Part | Folder | What it is |
| --- | --- | --- |
| Signaling server | `server/` | Plain Node.js, no dependencies, no database. Creates rooms, checks passwords, relays the connection data and serves the page. **No video ever goes through it.** |
| Interface | `web/` | One interface in plain JavaScript, used by the browser and by the app. |
| App | `app/` | Electron. Shows the interface, runs the engine, updates itself. |
| Server app | `host/` | Electron. The signaling server and its panel in a window, for whoever wants to host one. |
| Engine | `engine/` | Go, with [pion](https://github.com/pion/webrtc) and GStreamer, and parts of [Openlive](https://github.com/henriquefps/openlive)'s helper. Captures, encodes once per quality and sends a copy to each viewer. |

```mermaid
sequenceDiagram
    participant V as Viewer
    participant S as Signaling server
    participant B as Streamer (engine)
    V->>S: watch: SDP offer + ICE candidates
    S->>B: relayed on the next poll, announced by a WebSocket "bell"
    B->>S: SDP answer + ICE candidates
    S->>V: relayed
    V-->>B: ICE checks over LAN, IPv6 and IPv4 (STUN)
    B->>V: H.264 + Opus over SRTP, directly
```

**What is a signaling server?** Two PCs that have never met cannot find each other. WebRTC needs a common place to
swap a few kilobytes of connection data first. That place is the signaling server. Once the PCs are connected, it
only keeps track of who is in the room.

## Connection

- The topology is a mesh. A connection exists only while someone is watching that stream, so closing or hiding a tile gives the upload back.
- The viewer makes the offer, which saves a round trip.
- The window and the engine are two programs for a firewall. If the window does not connect in about 4 seconds, it tries again with one more address, opened by its own engine (`engine/internal/bridge`). They talk with TURN inside the computer, and the video still goes straight from one person to the other.
- There is no relay (TURN) by default. If both sides are behind symmetric NAT or CGNAT without IPv6, the connection fails and the app says so. A TURN server can be set on the signaling server.

## Signaling protocol

JSON over HTTPS, all `POST` under `/api/`:

| Call | What it does |
| --- | --- |
| `rooms` | Creates a room and returns the seat token, the link and the short code |
| `access`, `access/enter` | Says if this device needs a keyword, and takes the keyword of a group |
| `look` | Says if a room exists and has a password |
| `join` | Enters a room and returns a seat token |
| `sync` | The only call that repeats. Sends state and outgoing messages, returns the member list when it changed and the new messages |
| `leave`, `remove` | Leaves, or takes someone out (only who created the room) |
| `admin/*` | The owner's panel, behind a session cookie |

`GET /api/wake` is a WebSocket that carries no data. It only rings when there is news, so `sync` runs every 10 s
instead of every 0.5 to 2 s. If the host closes WebSockets, everything still works a little slower.

Rooms live in memory. Each person holds a **seat token**, encrypted by the server with AES-GCM, with everything needed
to rebuild the room. When the server restarts, the first one to come back recreates it, with the same password and the
same seats. Streams do not notice.

## Groups and the owner's panel

By default anyone with the address can use a server. The owner can close it: at `/admin`, create groups, each with a
keyword and a number of seats, and turn on the switch that requires one. From then on, everyone types a keyword once.

- The right keyword gives the device a **pass** that lasts 7 days and is renewed at each visit. The browser keeps it in an `HttpOnly` cookie, and the app in its settings. The server stores only its SHA-256.
- A pass is good for one person in one room at a time, their own or someone else's. Entering another room leaves the one before.
- Whoever was in a room when the keyword was turned on finishes that call, and types it next time.
- A seat belongs to the device. The app also sends a hash of the system's installation id, made for that server only, so a reinstall gets the same seat back. After 7 days away the seat is free, and after 60 the record is erased.
- Removing someone ends their room at once and blocks that pass and that computer.
- The panel has one account. The password is stored as a salted scrypt hash, sessions are `HttpOnly` and `SameSite=Strict`, and wrong tries are limited. The first password needs a one-time link: the server prints it when it starts, or it comes from `node scripts/admin-key.mjs`.
- Everything is in `groups.json` and `admin.json`, in the data folder, readable only by the user running the server. Keywords are encrypted there. Forgot the password? Delete `admin.json` and restart.

## Capture

- **Linux:** the ScreenCast portal for the image. For the sound, PipeWire nodes are linked one by one, after a rule judges the program and its whole process family. When in doubt, the sound stays out. KWin scripts give the position of windows. The Flatpak runs only the interface in the sandbox: the engine needs to see processes and KWin, so it runs on the host (`app/sandbox.mjs`).
- **Windows:** the desktop duplication for a whole screen and Windows Graphics Capture for a window. Each new picture is copied once, on a device of its own, and turned into the size and colours of the encoder in the queue of the card that computes (`engine/internal/media/cardqueue`). For the sound, WASAPI process loopback.
- Two layers: the chosen quality and a light one for thumbnails (480p30, 1.2 Mbps), encoded only when someone needs it. With a graphics card, up to two more for viewers who pick another quality. Bandwidth estimation is pion's GCC, with a faster recovery on top.

## Updates

`app/updates.mjs` looks for a version when the app opens and every few hours, and never downloads while you are in a
room. The Flatpak repository is signed with GPG and checked by Flatpak. The other two read `update.json` from the
latest release: an Ed25519 signature covers the version, sizes and SHA-256 of the files, and the public key ships
inside the app. A file that does not match is thrown away, and the current version keeps working.

## Why it is like this

- **The viewer starts the conversation.** It saves a round trip through the signaling server.
- **Short HTTP polls first, WebSocket only as a bell.** The shared host allows 10 requests at a time and cuts each at 55 s, so long polling would freeze the site. Everything about talking to the server is in one module (`web/js/session.mjs`).
- **Rooms in memory.** Each person holds an encrypted seat token. After a restart, the first one to come back recreates the room, with the same password and seats. No database.
- **Groups in one small JSON file.** It is written whole and swapped, so a crash never leaves half a file. A few dozen people do not need a database, and one more thing to install would drive away whoever hosts it.
- **Only the app streams.** The server refuses streams from a browser by the origin of the request, not just by hiding the button.
- **The engine is a separate process.** It opens when a stream starts and closes after. If it crashes, the room stays.
- **Sound: when in doubt, silence.** Without certainty that Discord is out, the stream goes without sound.
- **A connection exists only while someone watches.** Closing or hiding a tile gives the upload back to the streamer.
- **One encode per quality in use**, never one per viewer. Each viewer gets the layer that fits.
- **In the Flatpak, the engine runs outside the sandbox.** It needs `/proc`, PipeWire links and KWin. The interface stays inside.
- **Updates never act alone.** They wait while someone is in a room and need the person to restart or close the app.

## Risks and the way out

| Risk | Way out |
| --- | --- |
| Both sides behind CGNAT | Try IPv6. If that fails too, a TURN server, which costs bandwidth. |
| The host stops an idle process | Polls keep it alive, and rooms rebuild themselves. |
| More than one process on the host | Measured: only one. If that changes, rooms need sticky routing. |
| Discord inside a browser | It cannot be separated from the rest of the browser. The app says so. |
| Weak computer | A quick test on first use, then warnings with a button to lower the quality. Nothing is reduced by itself. |
