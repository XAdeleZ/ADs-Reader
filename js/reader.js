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
    const markUser = () => {
      if (Date.now() < this.programmaticUntil) return;
      this.userScrollAt = Date.now();
      this._updateFollow();
    };
    scroller.addEventListener('touchmove', markUser, { passive: true });
    scroller.addEventListener('wheel', markUser, { passive: true });
    scroller.addEventListener('scroll', () => this._updateFollow(), { passive: true });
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

  highlight(s, { scroll = true, force = false } = {}) {
    if (s === this.cur && !force) return;
    this.spans[this.cur]?.classList.remove('cur');
    this.cur = s;
    const span = this.spans[s];
    if (!span) return;
    span.classList.add('cur');
    if (scroll) this.scrollToCurrent(force);
  }

  /** Is auto-follow currently suspended because the user scrolled away? */
  get suspended() {
    return Date.now() - this.userScrollAt < USER_SCROLL_GRACE_MS;
  }

  scrollToCurrent(force = false) {
    const span = this.spans[this.cur];
    if (!span) return;
    if (document.hidden) { this.pendingScroll = true; return; }
    this.pendingScroll = false;
    if (!force && (!this.autoScroll || this.suspended)) { this._updateFollow(); return; }
    const sr = this.scroller.getBoundingClientRect();
    const r = span.getBoundingClientRect();
    const top = r.top - sr.top;
    const h = sr.height;
    // Only move when the sentence leaves the comfortable middle band.
    if (!force && top > h * 0.15 && r.bottom - sr.top < h * 0.75) return;
    const target = this.scroller.scrollTop + top - h * 0.3;
    this.programmaticUntil = Date.now() + 800;
    this.scroller.scrollTo({ top: Math.max(0, target), behavior: force ? 'auto' : 'smooth' });
    if (force) this.userScrollAt = 0;
    this._updateFollow();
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
