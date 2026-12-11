// The sample repositories (docs/lab-samples) served through a stubbed repo fetch, as a repo fetcher would.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { RepoFetcher, RepoFile } from '../../src/lab/types';

const SAMPLES = join(__dirname, '../../docs/lab-samples');
export const STATIC_URL = 'https://github.com/example/lab-static-sample';
export const NODE_URL = 'https://github.com/example/lab-node-sample';
export const SAMPLE_SHA = 'ab12cd34'.repeat(5);

/** The sample repo files exactly as they sit in docs/lab-samples/<dir>. */
export function sampleFiles(dir: string): RepoFile[] {
  const out: RepoFile[] = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(join(SAMPLES, dir, rel)).sort()) {
      const p = rel ? `${rel}/${name}` : name;
      const full = join(SAMPLES, dir, p);
      if (statSync(full).isDirectory()) walk(p);
      else out.push({ path: p, mode: 0o664, data: readFileSync(full, 'utf8') });
    }
  };
  walk('');
  return out;
}

export const fetchSamples: RepoFetcher = async (owner, repo) => {
  if (owner !== 'example') return { ok: false, error: 'not_found' };
  if (repo === 'lab-static-sample') return { ok: true, sha: SAMPLE_SHA, ref: 'main', files: sampleFiles('static') };
  if (repo === 'lab-node-sample') return { ok: true, sha: SAMPLE_SHA, ref: 'main', files: sampleFiles('node') };
  return { ok: false, error: 'not_found' };
};
