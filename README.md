# Date Prefix Refresh · v0.3.0

Refresh SiYuan titles in the form `YYMMDD-title`. The date comes from the last edit to a content block, or the document creation time if there are no such edits. A title change alone does not advance the date.

## Preview and update

1. Click the calendar icon in the top bar or run the date prefix command. The plugin scans open notebooks automatically and groups proposed changes by notebook. Use the refresh icon to scan again.
2. All candidates start checked. Uncheck a document to skip it this time, or use the footer to select or deselect all.
3. Click **Update** and confirm in the same footer. For more than 30 selected documents, enter the exact selected count first.

The plugin rescans before renaming. If any selected document has changed or disappeared from the candidates, the whole update stops and the preview refreshes. Each batch is checked again before renaming. Afterward, the plugin checks the index for about 30 seconds, even if you close the dialog.

Containers, date-only journals (`YYYY-MM-DD`), untitled documents, invalid timestamps and already correct prefixes are skipped.

## Persistent scope

Open **Scope** from the preview or click the plugin's settings icon in the SiYuan Bazaar. Changes are saved immediately to `config.json` using SiYuan plugin storage and can sync through SiYuan Cloud. Returning after a change starts a new scan.

- **Exclude selected** (default): scan everything except the selected notebooks, directories and documents. Hover over a preview row or focus its **Permanently exclude** button to add a single document.
- **Only selected**: use the same rules as an allowlist. An empty list includes nothing. Single-document exclusions become inclusions when you switch modes.
- A directory covers all descendants. Counts exclude containers. Checking a parent replaces its nested directory rules; unchecking it later does not restore them. Individual document rules stay separate.
- Rules follow live document IDs across moves and renames. If a directory is unavailable, its saved notebook and path are used. Remove individual or unavailable rules in Scope, or clear all rules.

Author: [zhuxiucai](https://github.com/zhuxiucai)
