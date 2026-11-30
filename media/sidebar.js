(() => {
  const vscode = acquireVsCodeApi();
  const view = document.querySelector('main');
  // Only the Overview, Session and card sections keep their open state across reloads; every other section starts closed.
  const lasting = key => key === 'overview' || key === 'sessions' || key.endsWith(':card');
  const expanded = new Map((vscode.getState()?.expanded ?? []).filter(([key]) => lasting(key)));
  const durationUnits = [[86400, 'd'], [3600, 'h'], [60, 'm'], [1, 's']];
  let current = '';
  let dragSource;
  let dropRow;
  let pending;

  function formatDuration(ms, includeRemainder = false) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    const index = durationUnits.findIndex(([size]) => seconds >= size);
    if (index === -1) return '0s';
    const [size, unit] = durationUnits[index];
    const next = durationUnits[index + 1];
    const primary = Math.floor(seconds / size) + unit;
    return includeRemainder && next ? primary + ' ' + Math.floor((seconds % size) / next[0]) + next[1] : primary;
  }

  function resetClock(reset, now) {
    const date = new Date(reset);
    const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    return date.toDateString() === new Date(now).toDateString() ? time :
      date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }) + ' at ' + time;
  }

  function remember() {
    vscode.setState({ expanded: [...expanded].filter(([key]) => lasting(key)).slice(-300) });
  }

  function tick() {
    const now = Date.now();
    for (const time of view.querySelectorAll('[data-start]')) {
      const text = formatDuration(Number(time.dataset.end ?? now) - Number(time.dataset.start));
      if (time.textContent !== text) time.textContent = text;
    }
    for (const time of view.querySelectorAll('[data-reset]')) {
      const reset = Number(time.dataset.reset);
      const text = reset > now ? 'Resets in ' + formatDuration(reset - now, true) + ' (' + resetClock(reset, now) + ')' : 'Reset due';
      if (time.textContent !== text) time.textContent = text;
    }
    for (const item of view.querySelectorAll('[data-expires]')) {
      if (now >= Number(item.dataset.expires)) item.remove();
    }
    for (const group of view.querySelectorAll('[data-empty-group]')) {
      group.hidden = !group.querySelector('details');
    }
  }

  function render(data) {
    if (data.html !== current) {
      for (const detail of view.querySelectorAll('details[data-key]')) expanded.set(detail.dataset.key, detail.open);
      const focus = document.activeElement?.dataset.focus;
      const scroll = document.scrollingElement?.scrollTop ?? 0;
      const lists = ['.overview-selected', '.overview-available'];
      const overviewScroll = lists.map(selector => view.querySelector(selector)?.scrollTop ?? 0);
      const template = document.createElement('template');
      template.innerHTML = data.html;
      for (const detail of template.content.querySelectorAll('details[data-key]')) {
        const open = expanded.get(detail.dataset.key);
        if (open !== undefined) detail.open = open;
      }
      view.replaceChildren(template.content);
      lists.forEach((selector, index) => {
        const list = view.querySelector(selector);
        if (list) list.scrollTop = overviewScroll[index];
      });
      if (focus) {
        const target = [...view.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === focus);
        const add = target?.closest('.overview-add:not([open])');
        (add?.querySelector('summary') ?? target)?.focus({ preventScroll: true });
      }
      if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
      current = data.html;
    }
    if (data.reveal) {
      const active = view.querySelector('.card.selected')?.closest('details.sessions');
      if (active) active.open = true;
    }
    tick();
  }

  window.addEventListener('message', ({ data }) => {
    if (data?.type !== 'sidebar' || typeof data.html !== 'string') return;
    if (dragSource) pending = data;
    else render(data);
  });

  function selectedRow(target) {
    return target instanceof Element ? target.closest('.overview-selected > .overview-row') : null;
  }

  function markDrop(row, after) {
    if (dropRow !== row) dropRow?.classList.remove('drop-before', 'drop-after');
    dropRow = row;
    row?.classList.toggle('drop-before', !after);
    row?.classList.toggle('drop-after', after);
  }

  function move(source, target, after) {
    vscode.postMessage({ type: after ? 'move-after' : 'move-before', key: source, target: target.dataset.session });
  }

  view.addEventListener('dragstart', event => {
    const handle = event.target instanceof Element && event.target.closest('.reorder-handle');
    if (!handle || !event.dataTransfer) return;
    dragSource = selectedRow(handle)?.dataset.session;
    if (!dragSource) return;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', dragSource);
  });

  view.addEventListener('dragover', event => {
    if (!dragSource) return;
    const row = selectedRow(event.target);
    if (!row || row.dataset.session === dragSource) { markDrop(null, false); return; }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const bounds = row.getBoundingClientRect();
    markDrop(row, event.clientY >= bounds.top + bounds.height / 2);
  });

  view.addEventListener('drop', event => {
    if (!dragSource || !dropRow || selectedRow(event.target) !== dropRow) return;
    event.preventDefault();
    move(dragSource, dropRow, dropRow.classList.contains('drop-after'));
  });

  view.addEventListener('dragend', () => {
    if (!dragSource) return;
    dragSource = undefined;
    markDrop(null, false);
    if (pending) {
      const data = pending;
      pending = undefined;
      render(data);
    }
  });

  view.addEventListener('keydown', event => {
    const handle = event.target instanceof Element && event.target.closest('.reorder-handle');
    if (!handle || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    const row = selectedRow(handle);
    if (!row) return;
    event.preventDefault();
    const after = event.key === 'ArrowDown';
    const neighbor = after ? row.nextElementSibling : row.previousElementSibling;
    if (neighbor) move(row.dataset.session, neighbor, after);
  });

  view.addEventListener('toggle', event => {
    const detail = event.target;
    if (detail instanceof HTMLDetailsElement && detail.dataset.key) {
      expanded.set(detail.dataset.key, detail.open);
      if (expanded.size > 300) expanded.delete(expanded.keys().next().value);
      remember();
    }
  }, true);

  view.addEventListener('click', event => {
    const button = event.target instanceof Element && event.target.closest('button[data-action]');
    if (button) vscode.postMessage({ type: button.dataset.action, key: button.dataset.key });
  });

  setInterval(tick, 250);
  vscode.postMessage({ type: 'ready' });
})();
