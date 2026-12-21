# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- `./install --token` now changes the token on a machine that is already set up. Before, it did nothing.
- The relay starts when its saved state is damaged. It keeps the damaged file as `state.bad` and gets the tabs back from the browsers.
- The relay saves again after the disk was full. Before, it stopped saving until the next start.

### Security

- Only your user can read `dist/tab-mirror.xpi`, because it holds the token.

## [1.1.0] - 21:36 CET 19-12-2026

### Added

- The colour of a separator or container now crosses to the other machine. Both machines need the Sidebery fork 5.7.0.920 or later.

## [1.0.3] - 15:53 CET 19-12-2026

### Fixed

- After a crash, tabs moved just before it no longer go back to their old place on both machines.

## [1.0.2] - 15:14 CET 19-12-2026

### Fixed

- After a crash, the browser no longer sends the older session it restored to the other machine. Before, a fold, parent, pin, colour or container undone just before the crash could come back on both machines, and a tab closed just before it could reopen on both.

## [1.0.1] - 13:31 CET 19-12-2026

### Fixed

- A container pinned or unpinned whole now keeps its frame on the other machine. Before, both machines lost it.

## [1.0.0] - 20:04 CET 13-12-2026

### Added

- Browser extension and relay that keep the open tabs of two Firefox-based browsers the same in real time.
- Address, title, pinned state and order cross to the other browser. Mirrored tabs open unloaded.
- With the Sidebery fork, the tree crosses too: nesting, pinned sections, folds, colours, custom titles, separators and containers. Tabs move in place.
- Changes made while the machines are apart merge when they meet. For one tab, the later change wins.
- `install` script that writes the relay config, starts the relay at login and builds the extension package.

[1.1.0]: https://github.com/MattFor/tab-mirror/releases/tag/v1.1.0
[1.0.2]: https://github.com/MattFor/tab-mirror/releases/tag/v1.0.2
[1.0.1]: https://github.com/MattFor/tab-mirror/releases/tag/v1.0.1
[1.0.0]: https://github.com/MattFor/tab-mirror/releases/tag/v1.0.0
