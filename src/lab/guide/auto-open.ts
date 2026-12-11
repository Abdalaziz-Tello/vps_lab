// Popups that open by themselves (Lab limits) wait for a moment when they cannot eat keystrokes: the shell's own
// prompt with nothing typed, no password prompt, no other dialog open. Latest request wins.
export class AutoOpenQueue<T> {
  private item: { v: T } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** @param canOpen whether opening now is safe @param open shows the item @param retryMs how often to look again */
  constructor(private readonly canOpen: () => boolean, private readonly open: (v: T) => void, private readonly retryMs = 500) {}

  get pending(): boolean { return this.item !== null; }

  request(v: T): void {
    this.item = { v };
    this.flush();
  }

  /** Opens the pending item if allowed now (call it when the prompt becomes idle); otherwise looks again later. */
  flush(): void {
    if (!this.item) return;
    if (!this.canOpen()) { this.arm(); return; }
    const { v } = this.item;
    this.item = null;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.open(v);
  }

  /** Drops the pending item and its timer (the lab is torn down). */
  cancel(): void {
    this.item = null;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, this.retryMs);
  }
}
