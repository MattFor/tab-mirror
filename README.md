# Tab Mirror

Keeps the open tabs of two Firefox-based browsers the same in real time, through relays you run on your own machines.

## Features

- A tab opened, closed, navigated, pinned, moved or nested on one machine changes the same way on the other, usually within a few seconds.
- Mirrored tabs are created unloaded: the mirror itself never fetches a page. (The browser loads pinned tabs at every start, mirrored or not.)
- A page that changes its own address in the background, like a web app or a login redirect, is not sent. Only the tab you are looking at can send a new address.
- A loaded tab is never swapped out when its address changes on the other machine: it keeps running and follows when you look at it.
- Works with [Sidebery](https://github.com/mbnuqw/sidebery): nesting is read from and written through the opener of each tab, and a branch is rebuilt rather than dragged apart.
- Folded branches are mirrored too where Sidebery is the fork [sidebery-fold-api](https://github.com/MattFor/sidebery-fold-api); stock Sidebery cannot be asked about folds, and then they stay per machine.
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

Tabs of normal windows that show an `http` or `https` page, and empty tabs: address, title, pinned state, order and parent. Private windows, other internal pages (settings, add-ons, local files) and container assignment are not; a mirrored tab opens in the default container.

### Limits

- Both machines must be on at the same time at some point for changes to cross. Whatever one did alone arrives when they meet.
- The tab you are looking at is never replaced under you. If the other machine navigates it, it follows when you are at this machine, and a change to its place in the tree waits until you switch tabs.
- A loaded tab that follows goes to the other machine's address the moment you select it, so anything typed into its old page and not saved is gone.
- A tab re-nested on one machine is closed and reopened unloaded on the other, because an extension can only set a tab's parent when creating it.
- Tabs of a second window are mirrored into the other machine's main window. Closing that window leaves them open elsewhere, and they return at the next start.
- A tab closed on one machine while the other was away for more than 30 days comes back.

### Testing

```sh
npm test       # sync logic, with a simulated pair of browsers
npm run e2e    # two real browsers with Sidebery on a private display
```

`e2e` needs Waterfox with Sidebery installed in a local profile, and `xlab` from [agent-tools](https://github.com/MattFor/agent-tools).

## Removal

Remove the extension in the browser, then:

```sh
pkill -f '[t]ab-mirror/relay/relay.py'
rm -r ~/.config/autostart/tab-mirror-relay.desktop ~/.config/tab-mirror ~/.local/state/tab-mirror
```

## License

MIT, see [LICENSE](LICENSE). By [MattFor](https://github.com/MattFor).
