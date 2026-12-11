# Contributing

Thanks for helping. This is a small TypeScript project: no framework, one runtime dependency set (`@xterm/xterm`, `@xterm/addon-fit`, `yaml`).

## Setup

You need Node.js (a current LTS or newer) and npm.

```sh
npm install
npm run dev       # Vite dev server with the demo page (index.html)
```

## Check your change

```sh
npm test            # vitest, all tests under test/
npm run typecheck   # tsc --noEmit
npm run build       # produces dist/vps-lab.js
npm run smoke       # real-browser check of the built file (needs Google Chrome)
```

`npm run smoke` serves `dist/` and drives Chrome with puppeteer-core, so run `npm run build` first. If Chrome is not in the default place, set `CHROME_PATH`.

Run one test file with `npx vitest run test/lab/hello.test.ts`. Tests build a simulated server with the `lab()` helper in `test/helpers/lab.ts`: `const { run } = await lab(); await run('apt update')` returns `{ out, exit }`.

## Code style

- Match the code around you: naming, comment style, small functions, plain TypeScript.
- Every behaviour change comes with a test. A new command gets a test file in `test/lab/`, a bug fix gets a test that failed before the fix.
- Simulated output should match real Ubuntu 24.04 output as closely as you can check. Do not invent output you have not seen.
- No network calls at runtime and no personal data in the repository.

## Where to start

- A missing command or option: [docs/adding-a-command.md](docs/adding-a-command.md).
- Wording, steps, cards, theme: [docs/customizing.md](docs/customizing.md).
- Browse `src/lab/commands/` to see how existing commands are written; `src/lab/commands/hello.ts` is the smallest.
- The entry points: `src/element.ts` (the custom element), `src/lab/main.ts` (`bootLab`), `src/lab/store.ts` (saving in the browser).
