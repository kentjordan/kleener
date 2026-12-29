<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="128" height="128" alt="Kleener app icon">
</p>

<h1 align="center">Kleener</h1>

<p align="center">
  See what’s taking up space on your Mac, and safely get it back.<br>
  <strong>Free and open source, forever.</strong>
</p>

<p align="center">
  <a href="../../releases/latest"><img alt="Download for macOS 12 or later" src="https://img.shields.io/badge/download-macOS%2012%2B-007aff?logo=apple&logoColor=white"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-34c759"></a>
  <img alt="Price: free forever" src="https://img.shields.io/badge/price-free%20forever-34c759">
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/smart-dark.png">
  <img src="docs/screenshots/smart-light.png" alt="Kleener’s Smart Cleanup report: the space you can recover, split into the Trash, app caches, browser caches, developer caches, logs, duplicates, app leftovers and large files, with the recommended items selected">
</picture>

Kleener shows what’s using your disk and helps you remove what you don’t need:
caches, logs, leftovers from deleted apps, duplicates, large files and the
Trash. Every number comes from a real scan of your disk (the screenshots are
from a real Mac running macOS 26), and nothing is removed until you’ve
reviewed it. It’s built with Tauri 2, React, TypeScript and Tailwind CSS, and
all filesystem work is done in Rust using native macOS APIs.

## Free and open source, forever

Kleener is free, and it will stay free: no trial, subscription, account, ads or
in-app purchases. All of the source code is here under the
[MIT License](LICENSE), so you can check exactly what Kleener does with your
files, build it yourself, and change or share it.

Kleener never connects to the internet. There are no analytics, update checks
or uploads, so your file names and scan results stay on your Mac.

## Installing

Download the `.dmg` from [Releases](../../releases), open it and drag Kleener to
Applications. Kleener needs macOS 12 or later on Apple silicon (it is tested on
macOS 26).

Release builds are not notarized yet, so macOS blocks the first launch. Open
**System Settings › Privacy & Security** and click **Open Anyway** next to the
message about Kleener.

## Features

### Smart Cleanup

One scan for the Trash, app, browser and developer caches, logs, temporary
files, duplicates, installers, old downloads, app leftovers and large files
(pictured at the top). Results are grouped by category with reasons, and you
approve each item.

### Overview

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/overview-dark.png">
  <img src="docs/screenshots/overview-light.png" alt="Overview: available space on the startup disk, a breakdown by category, the free-space trend and the Smart Cleanup summary">
</picture>

Capacity, used and available space (including purgeable space) and a category
breakdown: Applications, Documents, Photos, Videos, Downloads, System & app
caches, Other files, and macOS & system data. It also shows Smart Cleanup with
its potential recovery, a free-space trend (recorded hourly while Kleener
runs), space cleaned over the last two weeks, recent activity and other
volumes.

### Storage Analyzer

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/analyzer-dark.png">
  <img src="docs/screenshots/analyzer-light.png" alt="Storage Analyzer: a treemap of the whole disk above a sortable list of its folders with item counts, dates and sizes">
</picture>

Scans your home folder, the whole disk or any folder. It has a squarified
treemap two levels deep that zooms into folders, breadcrumbs and the largest
folders. The list can be filtered by name, kind and minimum size and sorted by
size, name, item count or date. Selections are kept as you move between
folders, so items from several folders can be removed together.

### Large Files

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/large-dark.png">
  <img src="docs/screenshots/large-light.png" alt="Large Files: charts by type, folder and last-modified date above a filterable list of the largest files in the home folder">
</picture>

Set a minimum size, then filter by kind, folder, extension, last-modified date
or name, and sort the results. Each file has a details panel, Quick Look and
Show in Finder, and you can select several to remove at once. The charts by
type, folder and age double as filters.

### Duplicates

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/duplicates-dark.png">
  <img src="docs/screenshots/duplicates-light.png" alt="Duplicates: groups of identical files with the copy to keep marked, and charts of where the extra copies are">
</picture>

Compares content: files are grouped by size, then hashed with BLAKE3. Kleener
suggests which copy to keep (with the reason) and always keeps at least one
copy. Charts show where the extra copies are and what kind of files they are.

### Junk Cleaner

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/junk-dark.png">
  <img src="docs/screenshots/junk-light.png" alt="Junk Cleaner: categories on the left; app caches with each app’s icon, Safe and In use labels, and a chart of the largest sources on the right">
</picture>

Caches, browser caches, developer caches, logs, temporary files, installers and
leftovers from uninstalled apps. Each item is marked *Safe* or *Review* and
shows the icon of the app it belongs to. Items in use by a running app are not
preselected.

### Applications

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/apps-dark.png">
  <img src="docs/screenshots/apps-light.png" alt="Applications: installed apps with icons, versions, sizes and last-opened dates, a chart of size against last use, and a chart by last opened">
</picture>

Apps with icons, sizes, versions and last-opened dates. Kleener finds their
support files (Application Support, Caches, Preferences, Containers, Saved
State, Logs, WebKit data, Launch Agents). Uninstalling shows the app separately
from its user data, and only exact identifier matches are preselected. A chart
of size against last use helps find large apps you no longer open.

### Trash

The Trash on each volume, with sizes, a total, and charts by type and by when
items were trashed. Delete selected items or empty the whole Trash. Without Full
Disk Access, Kleener can still empty the Trash through Finder.

### Settings

Theme, default scan locations, excluded folders, size thresholds, confirmation
preferences, app behaviour, Full Disk Access status, history (with a weekly
chart of space cleaned) and the hash cache.

## Safety model

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/junk-review-dark.png">
  <img src="docs/screenshots/junk-review-light.png" alt="The review dialog: 24 junk items grouped by category, each with its full path and size, and the 3.1 GB total that will be moved to the Trash">
</picture>

* **Nothing is removed automatically.** Every removal goes through a review dialog. It lists each item with its full path, the total size, any warnings and the items that will be skipped. Large or permanent removals need an extra checkbox, and permanent deletion can require typing “Delete”.
* **Trash first.** Items are moved to the Trash with `NSFileManager`. Permanent deletion is only possible for items that are already in a Trash folder.
* **Only scanned items can be removed.** The backend accepts removal only for paths that one of its scans registered during this session. It records each path's device, inode and modification time. Each item is checked again just before removal. If it changed, was replaced, moved outside the scanned folder or became protected, it is skipped.
* **Protected locations.** Items can only be removed from your home folder, `/Applications`, `/Users/Shared`, external drives and your temporary folders. System locations (`/System`, `/Library`, `/usr`, …) are never modified. Some locations inside those areas are protected too:
  * your home folder and its standard folders
  * credential stores (`.ssh`, `.gnupg`, Keychains, …)
  * personal data managed by macOS (Mail, Messages, Photos libraries, …)
  * containers of built-in Apple apps, except their caches
  * the insides of app bundles and libraries
  * cloud storage roots
  * Kleener's own files
* **Symbolic links are never followed.** Directories are opened with `O_NOFOLLOW_ANY`. Scans don't cross into other volumes or trigger automounts or iCloud downloads.
* **One copy of every duplicate is always kept.** This is enforced in the UI and again in the backend.
* **Conservative junk rules.** Only locations whose purpose can be identified are suggested. System and security caches (iCloud, keychain, Mail, Messages, Photos, password managers, …) are never suggested. Temporary files must be untouched for days and not open in any process.
* **Clear permission errors.** Locations that macOS privacy protection hides are counted and explained. The app links to the Full Disk Access setting.

## Permissions

Kleener works without special permissions. Grant **Full Disk Access** (System Settings › Privacy & Security › Full Disk Access) to also measure Mail, Messages, Safari data, app containers and the Trash. If Kleener isn't in that list, click **+** and choose it, or drag it into the list from Finder. macOS asks for **Automation** permission the first time Kleener asks Finder to empty the Trash or to move an item that needs an administrator password.

A development build (`npm run tauri dev`) is not a separate app: macOS applies the permissions of the app that started it, such as Terminal, and the app explains this in place of the usual instructions.

## Architecture

```
src-tauri/src
├── commands.rs        Tauri commands (the only interface to the web view)
├── cleanup.rs         prepare → review → execute removal plans
├── registry.rs        items registered by scans, with identity checks
├── safety.rs          protected-location rules
├── store.rs           settings, history (JSON in the app data folder)
├── context.rs         shared environment (home, locations, caches)
├── platform/          getattrlistbulk reader, NSFileManager, Finder, volumes, processes
└── scan/              walker, overview, tree (analyzer), large files, duplicates,
                       junk, apps, trash, smart cleanup
src
├── lib/               typed API bindings, formatting, path helpers, treemap layout
├── stores/            zustand stores: app, one per scan type, cleanup flow, toasts
├── components/        UI kit, charts (capacity bar, treemap), cleanup dialog, shell
└── pages/             one file per section
```

* **Scanning** runs on background threads with progress updates every 150 ms and can be cancelled. Directory entries are read in bulk with `getattrlistbulk` and processed in parallel with rayon. Sizes are allocated bytes, and hard links are counted once.
* **Duplicate hashes** are cached by path, size, modification time and inode. Repeat scans only hash files that changed.
* **Data files** (settings, history, the last overview and Smart Cleanup summary, and the hash cache) live in the app's data and cache folders. *Settings › About* shows where.

## Development

Requirements: Rust (stable), Node.js 20+, Xcode Command Line Tools.

```sh
npm install
npm run tauri dev        # run the app
npm run tauri build      # build Kleener.app and a .dmg in src-tauri/target/release/bundle
```

Tests:

```sh
npm test                                   # frontend unit tests (vitest)
cd src-tauri && cargo test                 # backend unit and integration tests
cd src-tauri && cargo test --lib -- --ignored --nocapture e2e   # read-only end-to-end scans of your real home folder
```

The backend tests that remove files work in temporary folders with a fake home and a fake Trash. They never touch your real Trash.

Builds are signed ad hoc (`signingIdentity: "-"` in `tauri.conf.json`). macOS ties privacy permissions such as Full Disk Access to that signature, so after installing a new build you may need to remove Kleener from the Full Disk Access list and add it again.

The app icon is drawn in [`src-tauri/icons/icon.svg`](src-tauri/icons/icon.svg). After changing it, run `npx tauri icon src-tauri/icons/icon.svg` to regenerate the icon files, then delete the `android` and `ios` folders and `64x64.png` that it also creates, which Kleener doesn't use.

## License

Kleener is free and open source software, released under the [MIT License](LICENSE).
