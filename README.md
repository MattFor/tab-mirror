# Tab Mirror

[![CI](https://github.com/MattFor/tab-mirror/actions/workflows/ci.yml/badge.svg)](https://github.com/MattFor/tab-mirror/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/MattFor/tab-mirror)](https://github.com/MattFor/tab-mirror/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Keeps the open tabs of two Firefox-based browsers the same in real time, through relays you run on your own machines.

![Two Waterfox windows whose Sidebery sidebars show the same tabs, branches, colours and separator](docs/images/mirrored-tabs.png)

## Features

- Open, close, move or pin a tab on one machine, and the other machine does the same, usually within a second.
- With the [Sidebery fork](https://github.com/MattFor/sidebery), the tree crosses too: nesting, pinned sections, folds, colours, custom titles, separators and containers. Tabs move in place, so nothing closes, reopens or reloads.
- Mirrored tabs open unloaded. The mirror never loads a page by itself.
- Quitting the browser, closing a window or a crash closes nothing on the other machine. Only closing a tab does.
- Changes made while the machines are apart merge when they meet. For one tab, the later change wins.
- Your tabs pass through no third party. Each browser talks to its own relay on loopback, and the two relays talk over your tailnet with a shared token.

## Requirements

- A Firefox-based browser that installs unsigned extensions (Waterfox, LibreWolf, Firefox Developer Edition)
- Python 3.11 or newer and `zip` on both machines
- [Tailscale](https://tailscale.com) between the machines, or any network on which one machine can reach a port of the other

## Install

On the machine that the other one connects to:

```sh
git clone https://github.com/MattFor/tab-mirror
cd tab-mirror
./install --tailnet
```

It prints nothing secret. The token is in `~/.config/tab-mirror/relay.json`. On the second machine, clone the repo, then give the token and the Tailscale name of the first machine:

```sh
./install --peer NAME --token TOKEN
```

Each run writes the relay config, starts the relay now and at login, and builds `dist/tab-mirror.xpi`. Open that file in the browser and confirm.

To change the token, run `./install --token NEWTOKEN` on both machines. Then open the new `dist/tab-mirror.xpi` in both browsers. The tabs do not sync until both have it.

## Usage

After the install, Tab Mirror runs by itself. The toolbar button shows `!` while the relay on this machine is not available. [docs/details.md](docs/details.md) tells what is mirrored, how addresses cross, the limits and how to run the tests.

## Removal

Remove the extension in the browser, then:

```sh
pkill -f '[t]ab-mirror/relay/relay.py'
rm -r ~/.config/autostart/tab-mirror-relay.desktop ~/.config/tab-mirror ~/.local/state/tab-mirror
```

## License

MIT, see [LICENSE](LICENSE). By [MattFor](https://github.com/MattFor).
