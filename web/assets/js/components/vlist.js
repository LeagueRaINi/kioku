// Windowed list/grid: only the rows in (and near) the viewport exist in the DOM; elements are
// recycled while scrolling. Handles tens of thousands of items without layout cost.

export class VirtualList {
  /**
   * @param {object} o
   * @param {HTMLElement} o.scroller   element with overflow:auto (gets position:relative)
   * @param {number} o.itemHeight      row height in px (grid: tile height)
   * @param {number} [o.minItemWidth]  >0 enables grid mode with responsive columns
   * @param {number} [o.gap]           gap between grid tiles / rows
   * @param {number} [o.overscan]      extra rows rendered above/below
   * @param {() => HTMLElement} o.createItem
   * @param {(el: HTMLElement, item: any, index: number) => void} o.updateItem
   */
  constructor({ scroller, itemHeight, minItemWidth = 0, gap = 0, overscan = 6, createItem, updateItem }) {
    this.scroller = scroller;
    this.itemHeight = itemHeight;
    this.minItemWidth = minItemWidth;
    this.gap = gap;
    this.overscan = overscan;
    this.createItem = createItem;
    this.updateItem = updateItem;
    this.items = [];
    this.active = new Map(); // index -> element
    this.pool = [];
    this.cols = 1;
    this.itemWidth = 0;
    this.frame = 0;
    this.sizer = document.createElement('div');
    this.sizer.className = 'vlist';
    this.sizer.setAttribute('role', 'presentation');
    // sizer.offsetTop must be measured relative to the scroller.
    if (getComputedStyle(scroller).position === 'static') scroller.style.position = 'relative';
    scroller.append(this.sizer);
    this.onScroll = () => this.schedule();
    scroller.addEventListener('scroll', this.onScroll, { passive: true });
    this.lastWidth = -1;
    this.ro = new ResizeObserver(() => {
      const w = this.sizer.clientWidth;
      if (w !== this.lastWidth) {
        this.lastWidth = w;
        this.render(true);
      } else {
        this.schedule();
      }
    });
    this.ro.observe(scroller);
  }

  schedule() {
    if (!this.frame) {
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.render(false);
      });
    }
  }

  /** Replace the item array; visible rows are re-bound. */
  setItems(items) {
    this.items = items;
    this.render(true);
  }

  /** Re-bind visible rows (items mutated in place). */
  refresh() {
    this.render(true);
  }

  /** Re-bind a single item if it is visible. */
  refreshIndex(index) {
    const el = this.active.get(index);
    if (el) this.updateItem(el, this.items[index], index);
  }

  elementAt(index) {
    return this.active.get(index) ?? null;
  }

  get rowHeight() {
    return this.itemHeight + this.gap;
  }

  layout() {
    const width = this.sizer.clientWidth || this.scroller.clientWidth;
    if (this.minItemWidth > 0) {
      this.cols = Math.max(1, Math.floor((width + this.gap) / (this.minItemWidth + this.gap)));
      this.itemWidth = (width - this.gap * (this.cols - 1)) / this.cols;
    } else {
      this.cols = 1;
      this.itemWidth = 0;
    }
  }

  render(force) {
    const prevCols = this.cols;
    this.layout();
    if (this.cols !== prevCols) force = true;
    const n = this.items.length;
    const rows = Math.ceil(n / this.cols);
    const rowH = this.rowHeight;
    const total = rows ? rows * rowH - this.gap : 0;
    const totalPx = `${total}px`;
    if (this.sizer.style.height !== totalPx) this.sizer.style.height = totalPx;

    const top = this.sizer.offsetTop;
    const viewTop = this.scroller.scrollTop - top;
    const viewH = this.scroller.clientHeight;
    const firstRow = Math.max(0, Math.floor(viewTop / rowH) - this.overscan);
    const lastRow = Math.min(rows - 1, Math.ceil((viewTop + viewH) / rowH) + this.overscan);
    const start = firstRow * this.cols;
    const end = rows ? Math.min(n, (lastRow + 1) * this.cols) : 0;

    for (const [idx, el] of this.active) {
      if (idx < start || idx >= end) {
        this.active.delete(idx);
        el.remove();
        this.pool.push(el);
      }
    }
    for (let i = start; i < end; i++) {
      let el = this.active.get(i);
      let bind = force;
      if (!el) {
        el = this.pool.pop() ?? this.createItem();
        this.active.set(i, el);
        bind = true;
        this.sizer.append(el);
      }
      if (bind) {
        el.__vindex = i;
        const row = Math.floor(i / this.cols);
        const col = i % this.cols;
        const x = col * (this.itemWidth + this.gap);
        el.style.transform = `translate(${x}px, ${row * rowH}px)`;
        if (this.itemWidth) el.style.width = `${this.itemWidth}px`;
        else el.style.removeProperty('width');
        el.style.height = `${this.itemHeight}px`;
        this.updateItem(el, this.items[i], i);
      }
    }
  }

  /** Scroll so item `index` is fully visible. */
  scrollToIndex(index, { block = 'nearest' } = {}) {
    if (index < 0 || index >= this.items.length) return;
    const row = Math.floor(index / this.cols);
    const top = this.sizer.offsetTop + row * this.rowHeight;
    const bottom = top + this.itemHeight;
    const st = this.scroller.scrollTop;
    const vh = this.scroller.clientHeight;
    const pad = this.stickyOffset ?? 0;
    if (block === 'start') this.scroller.scrollTop = top - pad;
    else if (top - pad < st) this.scroller.scrollTop = top - pad;
    else if (bottom > st + vh) this.scroller.scrollTop = bottom - vh;
    this.render(false);
  }

  /** Index of the item element containing `node`, or -1. */
  indexOf(node) {
    let el = node;
    while (el && el !== this.sizer) {
      if (el.__vindex !== undefined && el.parentNode === this.sizer) return el.__vindex;
      el = el.parentNode;
    }
    return -1;
  }

  destroy() {
    cancelAnimationFrame(this.frame);
    this.ro.disconnect();
    this.scroller.removeEventListener('scroll', this.onScroll);
    this.sizer.remove();
    this.active.clear();
    this.pool = [];
  }
}
