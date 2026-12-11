# Adding a command

This guide adds a command to the simulated server. The worked example is GNU `hello`, which lives in the package `hello`: it is not installed at first, and `sudo apt install hello` installs it. The finished code is in `src/lab/commands/hello.ts` and its test in `test/lab/hello.test.ts`.

## How the pieces fit

- `register(name, fn, { pkg?, path?, stub? })` in `src/lab/shell/registry.ts` adds a command to the command table. `fn` is a `CommandFn`: it receives a `Ctx` and returns the exit code (a promise).
- `pkg` is the package that ships the command. While that package is not installed, the shell prints Ubuntu's "Command not found, but can be installed with" hint instead of running it. Leave `pkg` out for a command that is always there.
- `path` is where `which` finds it (default `/usr/bin/<name>`). `stub: true` marks a placeholder that a real command replaces.
- `Ctx` is defined in `src/lab/types.ts`. The parts you usually need: `ctx.argv` (`argv[0]` is the command name), `ctx.out(text)` and `ctx.err(text)` for output, `ctx.stdin`, `ctx.cwd`, `ctx.user`, `ctx.cred`, and `ctx.m` (the machine: files in `ctx.m.fs`, state in `ctx.m.s`).
- The package catalog is `src/lab/sim/catalog-data.ts`. An entry there makes the package installable with `apt install`.
- `man` pages are added with `addManPage(name, page)` from `src/lab/commands/man.ts`.
- Every command module is imported once from `src/lab/commands/index.ts`, which makes it register itself.

## Steps

### 1. Write the test first

Create `test/lab/hello.test.ts`. The `lab()` helper gives you a fresh server; `run(line)` runs a command line and returns `{ out, exit }`. Pass `{ user: 'deploy' }` to run as a normal user.

The "not installed" check should mirror the hint the lab already prints for another installable command. Run `tree` on a fresh server to see the format: for root it is

```
Command 'tree' not found, but can be installed with:

apt install tree

```

and for a normal user the install line starts with `sudo `. So the test expects the same text with `hello`:

```ts
const { run } = await lab();
expect((await run('hello')).out).toBe("Command 'hello' not found, but can be installed with:\n\napt install hello\n\n");
```

Then test the command itself after `apt install -y hello`: `hello` prints `Hello, world!`, `hello -g "Hi"` prints `Hi`, `hello --version` starts with `hello (GNU Hello) 2.10`, `hello --help` prints the usage text, `which hello` prints `/usr/bin/hello`, and `man hello` has a NAME section. Run `npx vitest run test/lab/hello.test.ts` and watch it fail.

### 2. Write the command

Create `src/lab/commands/hello.ts`:

```ts
import { register } from '../shell/registry';
import { addManPage } from './man';

register('hello', async (ctx) => {
  // read ctx.argv, write with ctx.out / ctx.err, return the exit code
  ctx.out('Hello, world!\n');
  return 0;
}, { pkg: 'hello' });
```

Write errors to `ctx.err` and return a non-zero code, as the real tool does. For commands with many options, `parseFlags` from `src/lab/core/flags.ts` and the helpers in `src/lab/commands/util.ts` do the argument handling; `hello.ts` parses its few options (`-g`, `-h`, `-v` and their long forms) by hand because that is all it needs.

Tab completion needs no extra work: `src/lab/tty/complete.ts` completes command names from `commandNames()` in the registry (`src/lab/shell/registry.ts`), so a registered command is offered once its package is installed.

### 3. Add the man page

In the same file call `addManPage('hello', { section: '1', summary, synopsis, description, options })`. The page is rendered with the NAME, SYNOPSIS and DESCRIPTION sections that `man` shows.

### 4. Add the package to the catalog

In `src/lab/sim/catalog-data.ts`, add an entry to the `DATA_PKGS` object (the `// ----- small tools -----` section), next to the other small tools:

```ts
hello: pk('2.10-3build2', '280 kB', '28.7 kB', 'example package based on GNU hello', { section: 'devel', pool: uni, bins: ['/usr/bin/hello'] }),
```

The arguments of `pk` are the version, installed size, download size and description. `bins` lists the files the package installs; `deps` names other catalog packages it needs; `files`, `dirs`, `services` and `postInstall` let a package create config files, directories and services (see the `nginx` and `fail2ban` entries). The fields are documented in `src/lab/sim/catalog-types.ts`.

A package that should already be on a fresh server goes in `src/lab/core/preinstalled.ts` instead of being left out of the catalog.

### 5. Register the module

Add `import './hello';` to `src/lab/commands/index.ts`.

### 6. Run everything

```sh
npx vitest run test/lab/hello.test.ts   # passes now
npm test && npm run typecheck && npm run build
```

Then try it by hand with `npm run dev`: `hello`, `sudo apt install hello`, `hello -g Hi`, `man hello`.
