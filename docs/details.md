# Details

## What is mirrored

Tabs of normal windows that show an `http` or `https` page, and empty tabs: address, title, pinned state, order, parent (a pinned tab can head a branch), folded branches, Sidebery's custom colour and title, and its named separators and containers in any tab list (folded or not, containers inside containers too) with their colours. Private windows, other internal pages (settings, add-ons, local files) and container assignment are not; a mirrored tab opens in the default container.

The tree (parents, folds, colours, titles, separators and containers) needs the Sidebery fork [MattFor/sidebery](https://github.com/MattFor/sidebery), which lets other extensions read and lay out its tree. Stock Sidebery cannot be asked, and then the tree stays per machine.

## Addresses

- A page that changes its own address in the background, like a web app or a login redirect, is not sent. Only the tab you are looking at can send a new address.
- A loaded tab is never swapped out when its address changes on the other machine: it keeps running and follows when you look at it.

## First sync

`--first-run replace-pinned` on the second machine makes its pinned tabs give way to the first machine's on the first sync; every other tab on both machines is kept.

## Limits

- Both machines must be on at the same time at some point for changes to cross. Whatever one did alone arrives when they meet.
- The tab you are looking at is never replaced under you. If the other machine navigates it, it follows when you are at this machine. A branch that holds it is not folded until you switch tabs.
- A loaded tab that follows goes to the other machine's address the moment you select it, so anything typed into its old page and not saved is gone.
- The tree changes only in a window whose Sidebery sidebar is open; elsewhere it waits until the sidebar opens.
- Separators and containers need build 5.7.0.914 or later of the Sidebery fork on both machines. With an older build they are not mirrored. Their colours need build 5.7.0.920 or later and Tab Mirror 1.1.0 or later on both machines; update both machines before you give a group a colour.
- Tabs of a second window are mirrored into the other machine's main window. Closing that window leaves them open elsewhere, and they return at the next start.
- A tab closed on one machine while the other was away for more than 30 days comes back.

## Testing

```sh
npm test       # sync logic, with a simulated pair of browsers
npm run e2e    # two real browsers with Sidebery on a private display
```

`e2e` needs Waterfox, a build of the Sidebery fork (`SIDEBERY_XPI`, or the fork installed in a local profile), and `xlab` from [agent-tools](https://github.com/MattFor/agent-tools).
