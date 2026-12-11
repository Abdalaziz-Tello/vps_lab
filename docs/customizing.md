# Customizing the lab

Everything here is plain TypeScript or text files; there is no configuration format. After a change run `npm test` and `npm run typecheck`. Several tests check the guide steps and texts, so they will tell you if a step is incomplete.

## Guide steps

The steps of Stage 1 are the `STAGE1` array in `src/lab/guide/steps-stage1.ts` (ids `s1.update` to `s1.verify`). A step is an object of the type `Step` from `src/lab/guide/progress.ts`:

- `id` (`'s1.something'`), `stage: 1`, and `optional` if the guide may skip it.
- `title`, `body`, `what`, `why`: each is `{ en, ar }`, so both languages live next to the step.
- `hints`: example commands shown in the panel. `hintNotes` has one `{ en, ar }` line per hint, keyed by the hint exactly as written.
- `check(m)`: looks at the machine state and returns `{ pass: true }` or `{ pass: false, reason: { en, ar } }`. It reads the server (files, packages, services), never the commands typed, so any command that reaches the state passes. Helpers in the same file (`humans`, `labUser`) find the student's user.
- `sticky(m)` (optional): if a done step stops being true, the panel shows a warning.

To add a step, put a new object in `STAGE1` at the place it should appear; the first undone step is the current one. To edit one, change its texts or check. To remove one, delete the object. Steps are ticked once and never unticked.

Panel strings that are not part of a step (buttons, titles, the "Stage 1 complete" message) are in `src/lab/guide/i18n.ts`: `en` and `ar` objects with the same keys.

## Learning cards

Cards are in `src/lab/guide/cards.ts`. Each card has an id in the `CardId` type, an English text in `EN` and an Arabic text in `AR` (`title`, `body` paragraphs, optional `try` command). `CARD_IDS` sets the order in the library. `cardsBefore` and `cardsAfter` decide when a card pops up (by the command typed or the result). Add the id to `CardId`, both text tables and `CARD_IDS`, then add a trigger.

## Seed files

The server starts from the text files in `src/lab/seed/`, which `src/lab/core/machine.ts` writes into the file system (`Machine.fresh`):

| File | Becomes |
|------|---------|
| `hostname.txt` | `/etc/hostname` |
| `motd.txt` | `/run/motd.dynamic` (the login message) |
| `passwd.txt`, `group.txt`, `shadow.txt` | `/etc/passwd`, `/etc/group`, `/etc/shadow` (the users) |
| `sudoers.txt` | `/etc/sudoers` |
| `sshd_config.txt`, `60-cloudimg-settings.conf.txt` | `/etc/ssh/sshd_config` and the cloud-image override in `sshd_config.d` |
| `hosts.txt`, `os-release.txt`, `ubuntu.sources.txt` | `/etc/hosts`, `/etc/os-release`, the apt sources |
| `skel-*.txt`, `root-profile.txt` | the shell profile files for new users and root |
| `nginx/` | nginx's defaults (`nginx.conf`, `sites-available-default`, the welcome page, mime types), written when nginx is installed (`src/lab/sim/catalog.ts`) |

A saved server keeps the files it already has, so after editing a seed file use "Reset environment" in the panel to see it.

## Packages

- Preinstalled packages are the `PREINSTALLED` table in `src/lab/core/preinstalled.ts` (name to version). Each is installed on a fresh server and can be removed with `apt remove`.
- Installable packages are in the catalog: `src/lab/sim/catalog-data.ts` for most, `src/lab/sim/catalog.ts` for nginx. See [adding-a-command.md](adding-a-command.md) for the fields.

## Theme

The colours are CSS variables on `:host` in `src/styles/lab.css`: `--bg`, `--surface`, `--line`, `--text`, `--text-2`, `--muted`, `--accent`, `--on-accent`, `--second`, `--sans`, `--mono`. There are three blocks: dark (the default), `:host([data-theme='light'])`, and the same light values inside `@media (prefers-color-scheme: light)` when `data-theme` is not `dark`. Change a colour in all that apply, or override from your page without touching the library: `vps-lab { --accent: #e5484d; }`. A visitor's choice is forced with `data-theme="light"` or `data-theme="dark"` on the element.

The terminal does not use `--mono` for its font: that is `MONO_FONT` in `src/lab/main.ts`. Its background, text and cursor colours are read from the variables above (`--bg` or `--surface`, `--text`, `--accent`), but its 16 ANSI colours are the fixed `DARK_ANSI` and `LIGHT_ANSI` palettes in `src/lab/ui/theme.ts`; edit those to recolour command output.

## UI texts

Texts outside the guide panel (loading and error messages, the Undo button, terminal labels, the reconnect message) are in `src/lab/ui/texts.ts`, the `UI` object with `en` and `ar` entries. Keep both languages in step. Terminal output is always English and comes from the command modules in `src/lab/commands/`.
