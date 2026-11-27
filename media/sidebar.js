(() => {
  const vscode = acquireVsCodeApi();
  const view = document.querySelector('main');
  const expanded = new Map(vscode.getState()?.expanded ?? []);
  let current = '';

  function elapsed(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 60) return seconds + 's';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + 'm ' + seconds % 60 + 's';
    const hours = Math.floor(minutes / 60);
    return hours < 24 ? hours + 'h ' + minutes % 60 + 'm' : Math.floor(hours / 24) + 'd ' + hours % 24 + 'h';
  }

  function remember() {
    vscode.setState({ expanded: [...expanded].slice(-300) });
  }

  function tick() {
    const now = Date.now();
    for (const time of view.querySelectorAll('[data-start]')) {
      const text = elapsed(Number(time.dataset.end ?? now) - Number(time.dataset.start));
      if (time.textContent !== text) time.textContent = text;
    }
    for (const time of view.querySelectorAll('[data-reset]')) {
      const reset = Number(time.dataset.reset);
      const text = reset > now ? 'Resets in ' + elapsed(reset - now) : 'Reset due';
      if (time.textContent !== text) time.textContent = text;
    }
    for (const item of view.querySelectorAll('[data-expires]')) {
      if (now >= Number(item.dataset.expires)) item.remove();
    }
    for (const group of view.querySelectorAll('[data-empty-group]')) {
      group.hidden = !group.querySelector('details, .activity-row, .now');
    }
  }

  window.addEventListener('message', ({ data }) => {
    if (data?.type !== 'sidebar' || typeof data.html !== 'string') return;
    if (data.html !== current) {
      for (const detail of view.querySelectorAll('details[data-key]')) expanded.set(detail.dataset.key, detail.open);
      const focus = document.activeElement?.dataset.focus;
      const scroll = document.scrollingElement?.scrollTop ?? 0;
      const template = document.createElement('template');
      template.innerHTML = data.html;
      for (const detail of template.content.querySelectorAll('details[data-key]')) {
        const open = expanded.get(detail.dataset.key);
        if (open !== undefined) detail.open = open;
      }
      view.replaceChildren(template.content);
      if (focus) [...view.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === focus)?.focus({ preventScroll: true });
      if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
      current = data.html;
    }
    if (data.reveal) {
      const active = view.querySelector('.card.selected')?.closest('details.provider');
      if (active) active.open = true;
    }
    tick();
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
