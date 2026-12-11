// Learning cards: texts, triggers, seen-store and queue order.
import { describe, it, expect } from 'vitest';
import {
  CARD_IDS, CARD_UI, CardQueue, SeenCards, SEEN_KEY, card, cardsAfter, cardsBefore, simpleCommands, type AfterInfo, type KV,
} from '../../src/lab/guide/cards';
import { I18N } from '../../src/lab/guide/i18n';
import { lab } from '../helpers/lab';
import { looseSshKeys } from '../../src/lab/commands/ssh';

const mem = (init?: string): KV & { data: Record<string, string> } => {
  const data: Record<string, string> = init === undefined ? {} : { [SEEN_KEY]: init };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => { data[k] = v; } };
};
const after = (o: Partial<AfterInfo>): AfterInfo => ({ line: '', exit: 0, output: '', askedSecret: false, sudoAskedBefore: false, count: 1, ...o });

describe('card texts', () => {
  it('every card has a title and body in both languages; Arabic text is Arabic', () => {
    for (const id of CARD_IDS) {
      for (const lang of ['en', 'ar'] as const) {
        const c = card(lang, id);
        expect(c.title.length, `${lang}/${id}`).toBeGreaterThan(3);
        expect(c.body.length).toBeGreaterThan(0);
      }
      expect(card('ar', id).title).toMatch(/[؀-ۿ]/);
      expect(card('ar', id).try).toBe(card('en', id).try); // the try-it command is the same English command
    }
    expect(new Set(CARD_IDS).size).toBe(CARD_IDS.length);
    expect(I18N.ar.learnCards).toBe(CARD_UI.ar.library);
  });
  it('the password card says it is normal and to press Enter', () => {
    expect(card('en', 'password').body.join(' ')).toMatch(/normal[\s\S]*Enter/);
    expect(card('ar', 'password').body.join(' ')).toMatch(/طبيعي[\s\S]*Enter/);
  });
});

describe('cards and Stage 2', () => {
  it('no card id or text refers to Stage 2', () => {
    for (const id of CARD_IDS) {
      expect(id).not.toMatch(/stage|s2/i);
      for (const lang of ['en', 'ar'] as const) {
        const c = card(lang, id);
        expect([c.title, ...c.body, c.try ?? ''].join(' '), `${lang}/${id}`).not.toMatch(/stage 2|المرحلة (?:2|الثانية)/i);
      }
    }
  });
});

describe('simpleCommands', () => {
  it('splits at && || ; | and respects quotes', () => {
    expect(simpleCommands('sudo apt update && sudo apt install -y nginx')).toEqual([['sudo', 'apt', 'update'], ['sudo', 'apt', 'install', '-y', 'nginx']]);
    expect(simpleCommands('cat a | grep "x | y"; ls')).toEqual([['cat', 'a'], ['grep', 'x | y'], ['ls']]);
    expect(simpleCommands('false || true')).toEqual([['false'], ['true']]);
  });
});

describe('cardsBefore', () => {
  it('commands that run until stopped get the Ctrl+C card', () => {
    expect(cardsBefore('ping 8.8.8.8')).toEqual(['ctrl-c']);
    expect(cardsBefore('ping -c 3 8.8.8.8')).toEqual([]);
    expect(cardsBefore('sudo tail -f /var/log/nginx/access.log')).toEqual(['ctrl-c']);
    expect(cardsBefore('tail -n 5 /var/log/syslog')).toEqual([]);
    expect(cardsBefore('journalctl -u nginx -f')).toEqual(['ctrl-c']);
    expect(cardsBefore('docker logs -f web')).toEqual(['ctrl-c']);
    expect(cardsBefore('pm2 logs')).toEqual(['ctrl-c']);
    expect(cardsBefore('pm2 logs --nostream')).toEqual([]);
  });
  it('editors, chmod numbers, localhost, docker ports', () => {
    expect(cardsBefore('sudo vim /etc/ssh/sshd_config')).toEqual(['vim']);
    expect(cardsBefore('vi x')).toEqual(['vim']);
    expect(cardsBefore('sudo nano /etc/nginx/sites-available/app')).toEqual(['nano']);
    expect(cardsBefore('chmod 600 ~/.ssh/authorized_keys')).toEqual(['chmod-numbers']);
    expect(cardsBefore('chmod u+x run.sh')).toEqual([]);
    expect(cardsBefore('curl -I http://localhost')).toEqual(['localhost']);
    expect(cardsBefore('curl 127.0.0.1:3000/health')).toEqual(['localhost']);
    expect(cardsBefore('curl https://example.com')).toEqual([]);
    expect(cardsBefore('docker run -d -p 8080:80 nginx')).toEqual(['docker-ports']);
    expect(cardsBefore('docker run --publish=8080:80 nginx')).toEqual(['docker-ports']);
    expect(cardsBefore('docker run hello-world')).toEqual([]);
    expect(cardsBefore('')).toEqual([]);
  });
});

describe('cardsAfter', () => {
  it('quiet successful commands get the silence card, not when they print or fail', () => {
    expect(cardsAfter(after({ line: 'cd /var/www' }))).toEqual(['silence']);
    expect(cardsAfter(after({ line: 'mkdir -p a && cd a' }))).toEqual(['silence']);
    expect(cardsAfter(after({ line: 'sudo systemctl restart nginx' }))).toEqual(['silence']);
    expect(cardsAfter(after({ line: 'ls' }))).toEqual([]);
    expect(cardsAfter(after({ line: 'cd nope', exit: 1, output: '-bash: cd: nope: No such file or directory' }))).toEqual([]);
    expect(cardsAfter(after({ line: 'mkdir a && ls' }))).toEqual([]);
  });
  it('sudo-cache only when sudo succeeded without asking, after it asked before', () => {
    expect(cardsAfter(after({ line: 'sudo apt update', output: 'Hit:1', sudoAskedBefore: true }))).toEqual(['sudo-cache']);
    expect(cardsAfter(after({ line: 'sudo apt update', output: 'Hit:1', sudoAskedBefore: true, askedSecret: true }))).toEqual([]);
    expect(cardsAfter(after({ line: 'sudo apt update', output: 'Hit:1', sudoAskedBefore: false }))).toEqual([]);
    expect(cardsAfter(after({ line: 'sudo -k', sudoAskedBefore: true }))).toEqual([]);
    expect(cardsAfter(after({ line: 'sudo apt update', exit: 1, output: 'E:', sudoAskedBefore: true }))).toEqual([]);
  });
  it('permissions (not ssh publickey), capitalised command not found, nginx -t, history after 10 commands', () => {
    expect(cardsAfter(after({ line: 'cat /etc/shadow', exit: 1, output: 'cat: /etc/shadow: Permission denied' }))).toEqual(['permissions']);
    expect(cardsAfter(after({ line: 'ssh ali@x', exit: 255, output: 'ali@x: Permission denied (publickey).' }))).toEqual([]);
    expect(cardsAfter(after({ line: 'LS', exit: 127, output: 'LS: command not found' }))).toEqual(['case']);
    expect(cardsAfter(after({ line: 'lss', exit: 127, output: 'lss: command not found' }))).toEqual([]);
    expect(cardsAfter(after({ line: 'sudo nginx -t', exit: 0, output: 'nginx: configuration file /etc/nginx/nginx.conf test is successful' }))).toEqual(['nginx-test']);
    expect(cardsAfter(after({ line: 'ls', output: 'a', count: 10 }))).toEqual(['history']);
  });
});

describe('SeenCards', () => {
  it('persists, ignores unknown ids and broken data, works without storage', () => {
    const s = mem();
    const a = new SeenCards(s);
    a.add('password');
    a.add('password');
    expect(JSON.parse(s.data[SEEN_KEY])).toEqual(['password']);
    expect(new SeenCards(s).has('password')).toBe(true);
    expect(new SeenCards(mem('["bogus","vim"]')).size).toBe(1);
    expect(new SeenCards(mem('{not json')).size).toBe(0);
    const none = new SeenCards(null);
    none.add('vim');
    expect(none.has('vim')).toBe(true);
    const throwing: KV = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    const t = new SeenCards(throwing);
    expect(() => t.add('vim')).not.toThrow();
  });
});

describe('CardQueue', () => {
  it('shows each card once, newest moment first, the card on screen comes back after it', () => {
    const q = new CardQueue(new SeenCards(null));
    expect(q.push(['prompt'])).toBe(true);
    expect(q.next()).toBe('prompt');
    // The password prompt appears while the prompt card is still on screen.
    expect(q.push(['password'], 'prompt')).toBe(true);
    expect(q.next()).toBe('password');
    expect(q.next()).toBe('prompt');
    expect(q.next()).toBeNull();
    expect(q.push(['password', 'prompt'])).toBe(false); // already seen
  });
  it('skips seen cards and duplicates', () => {
    const seen = new SeenCards(null);
    seen.add('vim');
    const q = new CardQueue(seen);
    expect(q.push(['vim'])).toBe(false);
    expect(q.push(['nano', 'nano', 'silence'])).toBe(true);
    expect(q.pending).toBe(2);
    expect(q.next()).toBe('nano');
    expect(seen.has('nano')).toBe(true);
  });
});

describe('placeholder, apt without sudo and loose SSH key cards', () => {
  it('a command with <...> or [...] around a URL or name gets the placeholder card', () => {
    expect(cardsBefore('git clone <https://github.com/me/app.git>')).toEqual(['placeholder']);
    expect(cardsBefore('git clone [https://github.com/me/app.git]')).toEqual(['placeholder']);
    expect(cardsBefore('cd <your-repo>')).toEqual(['placeholder']);
    expect(cardsBefore('sudo chown -R [USER]:www-data /var/www')).toEqual(['placeholder']);
    expect(cardsBefore('cat < notes.txt')).toEqual([]);
    expect(cardsBefore('[ -f x ] && echo yes')).toEqual([]);
    expect(cardsBefore('ls [abc]*')).toEqual([]);
    expect(cardsBefore('cat <<EOF')).toEqual([]);
  });
  it('the placeholder card shows the corrected form in both languages', () => {
    for (const lang of ['en', 'ar'] as const) {
      const text = card(lang, 'placeholder').body.join(' ');
      expect(text).toContain('git clone <https://github.com/you/app.git>');
      expect(text).toContain('git clone https://github.com/you/app.git');
    }
  });
  it('apt install without sudo triggers the permissions card', async () => {
    const { run } = await lab({ user: 'deploy' });
    const r = await run('apt install nginx');
    expect(r.out).toContain('are you root?');
    expect(cardsAfter(after({ line: 'apt install nginx', exit: 100, output: r.out }))).toContain('permissions');
  });
  it('loose ~/.ssh: the card comes once the student moves on from the .ssh commands', async () => {
    const l = await lab();
    await l.run('useradd -m -s /bin/bash deploy');
    expect(looseSshKeys(l.m)).toBe(false);
    await l.run('ssh-keygen -q -N "" -f ~/.ssh/id_ed25519');
    await l.run('mkdir -p /home/deploy/.ssh && cat ~/.ssh/id_ed25519.pub >> /home/deploy/.ssh/authorized_keys');
    expect(looseSshKeys(l.m)).toBe(true); // still root's: deploy cannot manage its own keys
    expect(cardsAfter(after({ line: 'chmod 600 /home/deploy/.ssh/authorized_keys', sshLoose: true }))).not.toContain('ssh-perms');
    expect(cardsAfter(after({ line: 'ufw allow OpenSSH', output: 'Rules updated', sshLoose: true }))).toContain('ssh-perms');
    await l.run('chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh && chmod 600 /home/deploy/.ssh/authorized_keys');
    expect(looseSshKeys(l.m)).toBe(false);
    await l.run('chmod 777 /home/deploy/.ssh');
    expect(looseSshKeys(l.m)).toBe(true); // sshd StrictModes would refuse the key
    expect(cardsAfter(after({ line: 'ls', sshLoose: false }))).not.toContain('ssh-perms');
  });
});
