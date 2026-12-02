# Changelog

## v0.3.0

- A plain scroll now moves around the board and a pinch zooms. To make the scroll wheel zoom again, turn on Scroll wheel zooms under Settings → Canvas.
- Right-click the board, an item, a link or a checklist task for a menu of what you can do there. Shift+F10 and the menu key open it too.
- Line things up: align and distribute a selection, and snap to guides while moving or resizing. Hold Command or Ctrl to turn snapping off.
- New shortcuts for grouping, stacking order, cut, zoom and the shortcut list. Link two items from the menu, reverse a link or choose its type, and copy the reference of any item or group to give to an agent.
- Renaming a board, collection or image now happens in place, so it also works in the desktop app.
- Duplicate now copies notes, diagrams and checklists as well as images, and copying them gives you their text. Deleting from the toolbar and then undoing brings links back too.
- Flip no longer mirrors text, right-click only selects, and several images dropped or pasted at once are laid out in a grid.
- Pasting very long runs of spaces or blank lines can no longer freeze the board.
- Updates a signing library for a security advisory about its AVX-512 code (RUSTSEC-2026-0620).

## v0.2.1

- The desktop app now tells you when an update is out. A window shows what changed in every version since yours and lets you choose: Restart Now, Update on Quit, Remind Me Later (it asks again the next day), or Skip This Version (it asks again only when a newer one comes out). You no longer have to reopen Visarium to install, because your edits are saved before it restarts. Check for Updates is in the app menu as well as in Settings → About, where you can also turn automatic checks off. This release still installs the old way, from Settings → About.
- Frames now decide who is in the group. Drop an item inside a frame and it joins that group; hold a member and drag it out of its frame and it leaves. While you drag, the frame you would join lights up and a frame you would leave is drawn without the item. A frame always surrounds every member, however far apart they are, instead of losing the ones that wander off.

## v0.2.0

- Visarium now has a light theme and follows your computer's light or dark setting, switching when it does. Pick Light or Dark instead under Settings → Appearance; the choice is kept on that device. If your computer is in light mode, Visarium opens light after this update.
- Updates the cookie library for a security advisory about processes that fork (RUSTSEC-2026-0594). Visarium does not fork, so it was not affected.

## v0.1.0

- First release. An infinite canvas for image references, Markdown notes, Mermaid and PlantUML diagrams, and checklists, with typed links that say how items relate.
- Every item and diagram element has a stable reference, such as d2#Server or c1/t3, so you and your agents point at exactly the same thing.
- Agents work on boards through the built-in MCP server. Claude, ChatGPT, Cursor and other MCP apps connect to a self-hosted server by its address alone; you approve them in your browser and revoke them under Settings → Agents. Their edits are credited to them and appear live.
- Notes can be decisions or open questions. Agents propose them, and you settle them.
- A vision model can describe every image, so agents that cannot see pictures still know what they show, and search finds images by their content. Set it up under Instance Settings → Vision model with any OpenAI-compatible endpoint.
- Drag images in from folders and browsers, one at a time or in batches, and drag them back out. Crop, resize and rotate them on the board.
- The desktop app for macOS, Windows and Linux keeps a library on your machine and also connects to self-hosted servers. It updates itself from Settings → About.
- Self-host the server as one Docker image for amd64 and arm64. People sign in through an OpenID Connect provider, or with a password when VISARIUM_AUTH_PASSWORD=on. Admins manage sign-in providers, moderators and a storage limit in Instance Settings.
