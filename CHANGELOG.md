# Changelog

## 2.1.0 (2026-12-16)

### Added
- **World map** (`W`): every project has its own village, with a flag, a level and buildings (forge, workshop, library) that reflect the work done there. Villages left alone for a month are overgrown.
- **Build mode** (`B`): place your furniture in a village. Spots unlock with the village level.
- **Companion evolution**: the equipped companion grows with every tool call (Baby, Grown at 300, Ascended at 1500).
- **Token bosses**: crossing a daily token tier (25M, 50M, 100M, 150M, 200M, then every 100M) summons a tougher boss.
- **Levels past 99**, with a new banner every 25 levels.
- 35 shop items (121 in total), including two new boss drops.
- **Claude Code mod support**: the server can share its profile with the `crab-quest` mod without counting anything twice, and relays its permission prompts.
- `npm run sync -- --rewards` credits tool calls that were never counted, once.

### Changed
- Statistics use local calendar days and count work on the day it happened.

### Fixed
- Progress from the last second was lost when the Claude Code mod connected.
- Changing a setting while the mod was playing could overwrite what the mod had just saved.
- The furniture picker stayed on screen after leaving the game view.
- Furniture could be placed by accident from inside the house while build mode was on.
