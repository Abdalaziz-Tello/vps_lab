// hello: GNU Hello, the worked example for docs/adding-a-command.md. Ships in the `hello` package (not preinstalled).
import { register } from '../shell/registry';
import { addManPage } from './man';

const HELP = `Usage: hello [OPTION]...
Print a friendly, customizable greeting.

  -g, --greeting=TEXT  use TEXT as the greeting instead of "Hello, world!"

  -h, --help           display this help and exit
  -v, --version        display version information and exit
`;

register('hello', async (ctx) => {
  let greeting = 'Hello, world!';
  const args = ctx.argv.slice(1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') {
      ctx.out(HELP);
      return 0;
    }
    if (a === '-v' || a === '--version') {
      ctx.out('hello (GNU Hello) 2.10\n');
      return 0;
    }
    if (a === '-g' || a === '--greeting') {
      if (i + 1 >= args.length) { ctx.err(`hello: option requires an argument -- 'g'\nTry 'hello --help' for more information.\n`); return 1; }
      greeting = args[++i];
    } else if (a.startsWith('--greeting=')) {
      greeting = a.slice('--greeting='.length);
    } else if (a.startsWith('-g') && a.length > 2) {
      greeting = a.slice(2);
    } else {
      ctx.err(`hello: unrecognized option '${a}'\nTry 'hello --help' for more information.\n`);
      return 1;
    }
  }
  ctx.out(`${greeting}\n`);
  return 0;
}, { pkg: 'hello' });

addManPage('hello', {
  section: '1',
  summary: 'friendly greeting program',
  synopsis: 'hello [OPTION]...',
  description: 'Print a friendly, customizable greeting.',
  options: [['-g, --greeting=TEXT', 'use TEXT as the greeting instead of "Hello, world!"'], ['-h, --help', 'display this help and exit'], ['-v, --version', 'print the version and exit']],
});
