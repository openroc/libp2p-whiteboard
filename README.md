# Collaborative Whiteboard (libp2p + Yjs)

A **decentralized infinite canvas** whiteboard: open the same room link and draw together. No data
ever passes through a business server — peers talk over **libp2p** (direct, or relayed through a relay
node) and the shared content is merged automatically by the **Yjs CRDT**, so conflicts need no arbiter.

> **English** | [中文](README.zh-CN.md)
>
> Technical design, protocol details, per-assertion measured output: **[docs/DESIGN.md](docs/DESIGN.md)** (v2.14)
> Development, build, verification and regression conventions: **[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)**

---

## Features

**Draw**

- Infinite canvas — after zooming or panning, what you draw stays aligned
- Shapes: **rectangle / ellipse / freehand pen / text**
- Adjustable color and stroke width; text supports multiple lines
- Select to move an element, or drag any of its 8 handles to resize
- Freehand pen strokes move **with their ink** — dragging a stroke shifts the whole path, not just its box
- Delete the selection: the top-bar "删除" (*Delete*) button, or the **`Delete`** / **`Backspace`** key
  (multi-select supported, one undo step)

**Collaborate**

- Top bar shows, live: **room id / member count / element count / connection state**
- Member list with a stable per-client color (the same member keeps the same color across reloads)
- Join a room in one click with the invite link
- Room chat (messages sync with the room, up to 300 kept)
- Undo / redo (`Ctrl+Z` / `Ctrl+Shift+Z`) — your own actions only
- Joining late pulls in everything already in the room; rejoining after a drop catches up on what
  changed while you were offline

**Deployment & privacy**

- **No centralized business or state server**: a relay only forwards and bootstraps and **holds no
  business data**
- Data is stored locally in the browser's IndexedDB (one click to turn it off)
- Status and error messages ship in zh-CN / en-US

---

## Quick start

### 1. Requirements

| Item | Requirement |
|---|---|
| Node | **>= 24.22.1** (`node --version`) |
| npm | 11+ |
| Browser | Real Chrome / Edge (needs IndexedDB and ESM import maps) |

### 2. Install and build

```powershell
npm install          # install dependencies (npm workspaces)
npm run build        # full build of packages/* (tsc -b)
npm run build:app    # build the browser bundle (produces app/wb-app.js)
```

### 3. Start a relay (forwarding only — it stores nothing)

```powershell
npm run relay
```

It prints its multiaddrs, e.g.:

```
whiteboard relay started
multiaddrs:
   /ip4/0.0.0.0/tcp/9001/p2p/12D3Koo...
   /ip4/0.0.0.0/tcp/9002/ws/p2p/12D3Koo...
```

**Use the `/ws` address for browsers** (browsers can only speak WebSocket) and keep the trailing
`/p2p/<peerId>` segment. Replace `0.0.0.0` with a routable address (`127.0.0.1` for a local-only
session, your LAN IP when other machines connect).

### 4. Serve the page

```powershell
node tools/browser/serve.mjs --port 8788
```

Open **<http://127.0.0.1:8788/app>**.

### 5. Open a room

1. Paste the relay's **`/ws`** address into the sidebar field "relay multiaddr" (leave it empty for a
   single-machine session);
2. Click **"新建房间"** (*New room*) in the top bar;
3. Click **"复制邀请链接"** (*Copy invite link*). The link looks like
   `http://127.0.0.1:8788/wb/<roomId>#k=<key>&p=<peerAddr>&r=<relayAddr>`;
4. **Open another browser window** (also at `/app`), paste the link into the sidebar field "邀请链接"
   (*Invite link*) and click **"加入房间"** (*Join room*);
5. The top bar turns into "已连接 · N 人" (*Connected · N people*) — draw on one side and the other
   side sees it immediately.

> The room key lives in the URL **fragment** (after `#`), so it is never sent to the server in an HTTP
> request.
>
> To let people **open the link directly**, use the release build (`npm run build:release` →
> `npm run release:serve`): its static server falls back to the app for `/wb/<roomId>`. The dev server
> (`tools/browser/serve.mjs`) maps `/wb/*` to the M4 invite-link test page instead, so during
> development use "paste the link → Join room".

---

## Usage

### Layout

| Area | Contents |
|---|---|
| **Top bar** | Room id, member count, element count, connection state and state history; New room / Copy invite link / Undo / Redo / **Delete** / Reset view |
| **Sidebar** | Tools, color and stroke width, text content, room connection, member list, chat, log |
| **Canvas** | The drawing area; a hint strip at the bottom shows the current mouse/keyboard behavior |

### Tools

| Tool | How to use |
|---|---|
| **选择 / Select** | Click to select; drag to move; 8 handles (corners + edges) resize the element |
| **矩形 / Rectangle** | Press and drag on the canvas |
| **椭圆 / Ellipse** | Press and drag on the canvas |
| **画笔 / Pen** | Press and drag to draw freely |
| **文字 / Text** | Type the text (possibly multi-line) in the sidebar "文字内容" box first, then pick the Text tool and click once on the canvas to place it |

### Canvas navigation

| Action | Result |
|---|---|
| **Mouse wheel** | Zoom anchored at the pointer position |
| **Space + drag** or **middle-button drag** | Pan the canvas |
| **顶栏「复位视图」 / "Reset view"** | Reset zoom and pan to the initial state |

### Rooms and collaboration

- **新建房间 / New room** — generates a room id and key; the URL updates accordingly.
- **复制邀请链接 / Copy invite link** — copies the link carrying room id, key and relay address.
- **加入房间 / Join room** — paste an invite link and click the button. When the link already carries
  a relay address, the sidebar relay field can be left empty.
- **成员栏 / Member list** — shows who is online; colors are derived from a stable hash of the
  clientId, so a member keeps the same color.
- **持久化：开 / 关 / Persistence: on / off** — toggles writing the local content into the browser's
  IndexedDB.

### Chat

- **Enter** sends, **Shift+Enter** inserts a newline; the "发送" (*Send*) button works too.
- Messages are synced to every member of the room; at most **300** are kept (the oldest are dropped
  first).
- Chat is **not part of the undo stack** — `Ctrl+Z` never removes a chat message.

### Undo / redo

- `Ctrl+Z` undoes, `Ctrl+Shift+Z` redoes (the top-bar buttons do the same).
- Only **your own** drawing / editing / deletion is affected — never anyone else's.

### Moving and resizing

- **Select** an element and drag it: the element moves as a whole. For a **freehand pen stroke** the ink
  follows the pointer — the path points are translated together with the frame, so the stroke never detaches
  from its bounding box.
- Moving is **one undo step**: `Ctrl+Z` restores the element — a pen stroke's path included — exactly where it
  was.
- The 8 handles **resize the frame**. ⚠️ For pen strokes the frame resizes but the **ink is not scaled**:
  the stroke keeps its original shape. This is a known v1 limitation.

### Delete

- **Select** elements on the canvas first (`Shift`-click for multi-select), then click the top-bar
  **"删除"** (*Delete*) button, or press **`Delete`** / **`Backspace`**.
- Deleting a multi-selection counts as **one undo step**: `Ctrl+Z` restores the whole selection.
- On the protocol level a delete is a **tombstone** (`deleted: true`), not a physical erase: it syncs to
  everyone in the room, and a node that was offline when the delete happened converges to "deleted" when
  it comes back — elements never resurrect.
- The top-bar element count only counts **live** (non-deleted) elements, and while a text box has
  focus `Delete` / `Backspace` edits the text instead of deleting shapes.

---

## FAQ

**The top bar stays "未连接" (*Not connected*)?**
Make sure the relay is running (`npm run relay`) and that the sidebar holds the relay's **`/ws`**
multiaddr (including `/p2p/<peerId>`). It may stay empty for a local-only session; it is required
when connecting from another machine.

**"Port in use" / `EncryptionFailedError`?**
The relay's TCP (9001), WS (9002) and monitoring port (9201) **must be different** — the relay
refuses to start on a port clash instead of silently hijacking the transport. Override with
`WB_RELAY_TCP_PORT` / `WB_RELAY_WS_PORT` / `WB_RELAY_STATS_PORT` (set the last one to `0` to disable
monitoring).

**The page loads but nothing responds?**
The page loads a **build artifact**, `app/wb-app.js`. After changing `app/index.html` or any app-layer
source, run `npm run build:app` before reloading.

**Both of us are in the room but see nothing from each other?**
Check the sidebar log and the top-bar state: a wrong relay address, or two peers that are neither on
the same network nor on a reachable path, is the usual cause.
The invite link must carry **both** `r=` (the relay address) **and** `p=` (the other side's
relay-circuit address). The relay is a **circuit relay only** — it forwards `p2p-circuit` connections
but does not relay GossipSub messages, so two browsers that only know `r=` both sit on the relay and
stay invisible to each other. The app puts both parameters into the link it generates, so always share
the link produced by "复制邀请链接" / "Copy invite link".

**I changed the link but the page still shows the old room?**
Changing only the part after `#` does **not** reload the page, and the app parses the invite link once
at startup. Reload the page (F5) after editing the fragment.

**The shared invite link stopped working after I restarted the relay?**
The relay prints a **new peer id** on every start, so the `r=` and `p=` addresses baked into links
shared earlier point at a peer that no longer exists. Generate a fresh link from the app.

**The sidebar log keeps printing `awareness-publish-failed` / `publish-failed`?**
That is `NoPeersSubscribedToTopic`: you are alone in the room, so the topic has no subscriber to
publish to. It stops as soon as a second browser joins through a link that carries `p=`. Harmless.

**The vertical scrollbar is thick and always visible on a small screen?**
It has been narrowed to 7px and now hides itself when idle; it appears when the pointer moves over
the sidebar.

---

## Documentation

| Document | Contents |
|---|---|
| **[docs/DESIGN.md](docs/DESIGN.md)** | Full technical design: feasibility corrections, dependency version matrix, Provider implementation, room discovery, security, performance, acceptance criteria, **all measured output** |
| **[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)** | Development guide: directory layout, build, full command list, milestones and measured numbers, regression records, known gaps and conventions |
| **[docs/STRESS-TEST.md](docs/STRESS-TEST.md)** | Stress-test report: canvas element capacity, measured render/memory/sync ceilings, bottleneck analysis and improvement priorities |

## License

[MIT](LICENSE) © 2026 openroc

## References

- libp2p docs: https://libp2p.io/docs/
- GossipSub / pub-sub semantics: https://libp2p.io/docs/pubsub/
- Browser WebRTC connectivity: https://libp2p.io/docs/webrtc-browser-connectivity
- Browser node reachability: https://libp2p.io/docs/browser-connectivity
