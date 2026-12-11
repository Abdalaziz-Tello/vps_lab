import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

/** The demo page goes into dist/ too, loading the built file, so `vite preview` serves the real bundle. */
function demoPage(): Plugin {
  return {
    name: 'vps-lab-demo-page',
    apply: 'build',
    generateBundle() {
      const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8').replace('/src/element.ts', './vps-lab.js');
      this.emitFile({ type: 'asset', fileName: 'index.html', source: html });
    },
  };
}

export default defineConfig({
  plugins: [demoPage()],
  build: {
    target: 'es2022',
    // Library mode keeps ES output unminified by default; this file is the end product (one <script>), so minify it.
    rolldownOptions: { output: { minify: true } },
    lib: {
      entry: 'src/element.ts',
      formats: ['es'],
      fileName: () => 'vps-lab.js',
    },
  },
});
