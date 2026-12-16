// Renders one chapter into the reading pane, wraps every sentence in a <span>,
// highlights the current sentence and keeps it in view.

const USER_SCROLL_GRACE_MS = 6000;

export class ReaderView {
  /**
   * @param {HTMLElement} scroller  the scrolling container
   * @param {HTMLElement} article   where chapter content goes
   * @param {(s:number) => void} onTap  called with the sentence index tapped
   */
  constructor(scroller, article, onTap) {
    this.scroller = scroller;
    this.article = article;
    this.onTap = onTap;
    this.spans = [];
    this.ch = -1;
    this.cur = -1;
    this.autoScroll = true;
    this.userScrollAt = 0;
    this.programmaticUntil = 0;
    this.pendingScroll = false;
    this.onFollowChange = () => {};

    article.addEventListener('click', (e) => {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return; // user is selecting text
      const span = e.target.closest?.('.s');
      if (span) this.onTap(Number(span.dataset.i));
    });
    // A finger on the text always wins over a running smooth scroll.
    scroller.addEventListener('touchstart', () => { this.programmaticUntil = 0; }, { passive: true });
    const markUser = () => {
      if (Date.now() < this.programmaticUntil) return;
      this.userScrollAt = Date.now();
      this._followSoon();
    };
    scroller.addEventListener('touchmove', markUser, { passive: true });
    scroller.addEventListener('wheel', markUser, { passive: true });
    // Don't measure layout on every scroll frame; check once scrolling pauses.
    scroller.addEventListener('scroll', () => this._followSoon(), { passive: true });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.pendingScroll) this.scrollToCurrent(false);
    });
  }

  render(chapter, ch, lang) {
    this.ch = ch;
    this.cur = -1;
    this.spans = [];
    this.article.lang = lang || '';
    const frag = document.createDocumentFragment();
    let i = 0;
    for (const block of chapter.blocks) {
      const el = document.createElement(block.t === 'h' ? 'h2' : 'p');
      for (const s of block.s) {
        const span = document.createElement('span');
        span.className = 's';
        span.dataset.i = i++;
        // Keep the original trailing whitespace outside the highlight.
        const m = s.match(/^([\s\S]*?)(\s*)$/);
        span.textContent = m[1];
        el.appendChild(span);
        if (m[2]) el.appendChild(document.createTextNode(' '));
        this.spans.push(span);
      }
      frag.appendChild(el);
    }
    this.article.replaceChildren(frag);
    this.scroller.scrollTop = 0;
  }

  /**
   * @param {object} o
   * @param {boolean} o.scroll   move the sentence into view if needed
   * @param {boolean} o.force    center it even if visible / user scrolled away
   * @param {boolean} o.instant  jump without animation (opening a book)
   */
  highlight(s, { scroll = true, force = false, instant = false } = {}) {
    if (s === this.cur && !force) return;
    this.spans[this.cur]?.classList.remove('cur');
    this.cur = s;
    const span = this.spans[s];
    if (!span) return;
    span.classList.add('cur');
    if (scroll) this.scrollToCurrent(force, instant);
  }

  /** Is auto-follow currently suspended because the user scrolled away? */
  get suspended() {
    return Date.now() - this.userScrollAt < USER_SCROLL_GRACE_MS;
  }

  scrollToCurrent(force = false, instant = false) {
    const span = this.spans[this.cur];
    if (!span) return;
    if (document.hidden) { this.pendingScroll = true; return; }
    this.pendingScroll = false;
    if (!force && (!this.autoScroll || this.suspended)) { this._followSoon(); return; }
    const sr = this.scroller.getBoundingClientRect();
    const r = span.getBoundingClientRect();
    const top = r.top - sr.top;
    const h = sr.height;
    // Only move once the sentence has drifted past ~55% of the pane (or above it),
    // then bring it back to ~30% from the top.
    if (!force && top > h * 0.08 && r.bottom - sr.top < h * 0.55) return;
    const max = this.scroller.scrollHeight - this.scroller.clientHeight;
    const target = Math.max(0, Math.min(max, this.scroller.scrollTop + top - h * 0.3));
    if (Math.abs(target - this.scroller.scrollTop) < 2) return;
    if (force) this.userScrollAt = 0;
    // Native smooth scrolling runs on the compositor, so it stays fluid even
    // while the page is busy (highlight changes, audio prefetch).
    this.programmaticUntil = Date.now() + (instant ? 150 : 900);
    this.scroller.scrollTo({ top: target, behavior: instant ? 'auto' : 'smooth' });
    this._followSoon();
  }

  /** Re-check the "back to current" button once scrolling has settled. */
  _followSoon() {
    clearTimeout(this._followTimer);
    this._followTimer = setTimeout(() => this._updateFollow(), 180);
  }

  _updateFollow() {
    const span = this.spans[this.cur];
    let offscreen = false;
    if (span) {
      const sr = this.scroller.getBoundingClientRect();
      const r = span.getBoundingClientRect();
      offscreen = r.bottom < sr.top || r.top > sr.bottom;
    }
    this.onFollowChange(offscreen);
  }
}
