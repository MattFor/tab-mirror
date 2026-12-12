# Tab Mirror

Keeps the open tabs of two Firefox-based browsers the same in real time, through relays you run on your own machines.

## Features

- A tab opened, closed, navigated, pinned, moved, nested, folded, colored, renamed or given a separator on one machine changes the same way on the other, usually within a second.
- Mirrored tabs are created unloaded: the mirror itself never fetches a page. (The browser loads pinned tabs at every start, mirrored or not.)
- A page that changes its own address in the background, like a web app or a login redirect, is not sent. Only the tab you are looking at can send a new address.
- A loaded tab is never swapped out when its address changes on the other machine: it keeps running and follows when you look at it.
- Works through the Sidebery fork [MattFor/sidebery](https://github.com/MattFor/sidebery), which lets other extensions read and lay out its tree. Nesting, pinned sections, folded branches, tab colors, custom titles, separators and containers are mirrored, and a tab is moved in place: nothing is closed, reopened or reloaded for it. Stock Sidebery cannot be asked, and then the tree stays per machine.
- Quitting the browser, closing a window or a crash closes nothing on the other machine. Only closing a tab does.
- Changes made while the machines cannot reach each other are merged when they can; for the same tab the later change wins.
- No third party: each machine runs a small relay, the browser talks to its own over loopback, and the two relays talk over your tailnet with a shared token.

## Requirements

- A Firefox-based browser that installs unsigned extensions (Waterfox, LibreWolf, Firefox Developer Edition).
- Python 3.11 or newer and `zip` on both machines.
- [Tailscale](https://tailscale.com) between them, or any network on which one machine can reach a port of the other.

## Install

On the machine the other one will connect to:

```sh
./install --tailnet
```

It prints nothing secret; the token is in `~/.config/tab-mirror/relay.json`. On the second machine, with that token and the tailscale name of the first:

```sh
./install --peer NAME --token TOKEN
```

Each run writes the relay config, adds the relay to the desktop autostart, starts it, and builds `dist/tab-mirror.xpi`. Open that file in the browser and confirm.

`--first-run replace-pinned` on the second machine makes its pinned tabs give way to the first machine's on the first sync; every other tab on both machines is kept.

## Usage

There is nothing to operate. The toolbar button shows `!` while the relay on this machine cannot be reached.

### What is mirrored

Tabs of normal windows that show an `http` or `https` page, and empty tabs: address, title, pinned state, order, parent (a pinned tab can head a branch), folded branches, Sidebery's custom color and title, and its named separators and containers in any tab list (folded or not, containers inside containers too). Private windows, other internal pages (settings, add-ons, local files) and container assignment are not; a mirrored tab opens in the default container.

### Limits

- Both machines must be on at the same time at some point for changes to cross. Whatever one did alone arrives when they meet.
- The tab you are looking at is never replaced under you. If the other machine navigates it, it follows when you are at this machine. A branch that holds it is not folded until you switch tabs.
- A loaded tab that follows goes to the other machine's address the moment you select it, so anything typed into its old page and not saved is gone.
- The tree changes only in a window whose Sidebery sidebar is open; elsewhere it waits until the sidebar opens.
- Separators and containers need build 5.7.0.914 or later of the Sidebery fork on both machines. With an older build they are not mirrored.
- Tabs of a second window are mirrored into the other machine's main window. Closing that window leaves them open elsewhere, and they return at the next start.
- A tab closed on one machine while the other was away for more than 30 days comes back.

### Testing

```sh
npm test       # sync logic, with a simulated pair of browsers
npm run e2e    # two real browsers with Sidebery on a private display
```

`e2e` needs Waterfox, a build of the Sidebery fork (`SIDEBERY_XPI`, or the fork installed in a local profile), and `xlab` from [agent-tools](https://github.com/MattFor/agent-tools).

## Removal

Remove the extension in the browser, then:

```sh
pkill -f '[t]ab-mirror/relay/relay.py'
rm -r ~/.config/autostart/tab-mirror-relay.desktop ~/.config/tab-mirror ~/.local/state/tab-mirror
```

## License

MIT, see [LICENSE](LICENSE). By [MattFor](https://github.com/MattFor).
