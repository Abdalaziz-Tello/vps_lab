# vps-lab

A practice Ubuntu 24.04 server that runs entirely in the browser. It ships as one web component, `<vps-lab>`, so you can put it in any web page with a script tag. There is no backend and no network call at runtime: the server, its files, its packages and its commands are all simulated in JavaScript.

A visitor gets a terminal and a guide panel. They can run real-looking Linux commands (`apt`, `adduser`, `ssh-keygen`, `ufw`, `systemctl`, `nginx`, `curl`, `nano`, `vim`, and many more), break things and fix them, and follow a guided course that sets up and secures a fresh server. The panel explains what each step does and why. Learning cards explain behaviour that surprises beginners. The interface and the guide are available in English and Arabic (the terminal output is always English, like a real server).

## Embed it

Build it (see below), then copy `dist/vps-lab.js` next to your page:

```html
<script type="module" src="vps-lab.js"></script>
<vps-lab lang="en"></vps-lab>
```

`dist/index.html` is a working demo page. Use `npm run preview` to open it.

### Attributes

| Attribute     | Values                | Default   | What it does |
|---------------|-----------------------|-----------|--------------|
| `lang`        | `en` or `ar`          | `en`      | Language of the panel, the buttons and the learning cards. `ar` shows the panel text right-to-left. |
| `storage-key` | any string            | `vps-lab` | The localStorage key the server is saved under. Give each lab on a site its own key to keep their progress apart. |
| `height`      | any CSS size          | `600px`   | Height of the lab. |

Changing an attribute while the page is open remounts the lab (the saved server is kept).

### Theming

The lab follows the visitor's light or dark preference. Force one with `data-theme` on the element:

```html
<vps-lab data-theme="dark"></vps-lab>
```

The colours are CSS variables defined on `:host` in `src/styles/lab.css`. Set them from your page's CSS to restyle the lab:

```css
vps-lab { --accent: #e5484d; --surface: #101010; }
```

| Variable      | Used for |
|---------------|----------|
| `--bg`        | Background behind the lab |
| `--surface`   | Panels and cards |
| `--line`      | Borders and dividers |
| `--text`, `--text-2` | Main and secondary text |
| `--muted`     | Quiet text |
| `--accent`, `--on-accent` | Buttons and highlights, and the text on them |
| `--second`    | Success and "done" colour |
| `--sans`, `--mono` | Font stacks for the panel (`--mono` is used by its code and command text; the terminal font is `MONO_FONT` in `src/lab/main.ts`) |

## Build and test

```sh
npm install
npm run dev         # dev server with the demo page
npm test            # unit tests (vitest)
npm run typecheck   # tsc --noEmit
npm run build       # writes dist/vps-lab.js and dist/index.html
npm run smoke       # drives the built file in Chrome; run npm run build first
```

## Extend it

- [CONTRIBUTING.md](CONTRIBUTING.md): setup, tests, code style, where to start.
- [docs/adding-a-command.md](docs/adding-a-command.md): add a simulated command and a package for it.
- [docs/customizing.md](docs/customizing.md): change the guide steps, learning cards, seed files, packages, theme and texts.

## Limits

- Only Stage 1 (set up and secure a new server) is included.
- `git clone` from the internet is not available; it explains that the lab is offline.
- Progress and the server are saved per browser (in localStorage). Another browser or device starts fresh.
- The learning cards' "seen" state and card position use fixed localStorage keys (`lab-cards-seen`, `lab-card-pos`), so every lab on the same site shares them, whatever its `storage-key`.
- Tested in Chrome only so far.

## License

MIT, see [LICENSE](LICENSE).

Created by Abdalaziz Tello
