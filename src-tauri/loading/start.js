(function () {
  var panels = {};
  var all = document.querySelectorAll('[data-panel]');
  for (var i = 0; i < all.length; i++) panels[all[i].getAttribute('data-panel')] = all[i];

  var shownError = null; // the last error state rendered, kept for Retry
  var errorRendered = false;

  function show(name) {
    for (var key in panels) panels[key].hidden = key !== name;
  }

  function setText(panel, selector, value) {
    var el = panel.querySelector(selector);
    if (el) el.textContent = value;
  }

  function render(state) {
    if (!state || typeof state !== 'object') return;
    if (state.state === 'error' && panels[state.kind]) {
      var panel = panels[state.kind];
      setText(panel, '[data-min]', state.min == null ? '' : String(state.min));
      setText(panel, '[data-found]', state.found == null ? 'no version' : String(state.found));
      shownError = state;
      errorRendered = true;
      show(state.kind);
    } else if (state.state === 'starting') {
      shownError = null;
      show('starting');
    }
  }

  function retry() {
    var previous = shownError;
    show('starting');
    var internals = window.__TAURI_INTERNALS__;
    var result;
    try {
      result = internals.invoke('retry_start');
    } catch (e) {
      result = Promise.reject(e);
    }
    Promise.resolve(result).then(null, function () {
      if (previous) render(previous);
    });
  }

  function selectText(el) {
    var range = document.createRange();
    range.selectNodeContents(el);
    var sel = window.getSelection();
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }

  function copy(button) {
    var code = button.parentNode.querySelector('[data-command]');
    var command = code ? code.textContent : '';
    var write;
    try {
      write = navigator.clipboard.writeText(command);
    } catch (e) {
      write = Promise.reject(e);
    }
    Promise.resolve(write).then(
      function () {
        var label = button.getAttribute('data-label') || button.textContent;
        button.setAttribute('data-label', label);
        button.textContent = 'Copied';
        setTimeout(function () {
          button.textContent = label;
        }, 1500);
      },
      function () {
        if (code) selectText(code);
      },
    );
  }

  document.addEventListener('click', function (event) {
    var target = event.target;
    var button = target && target.closest ? target.closest('[data-action]') : null;
    if (!button) return;
    var action = button.getAttribute('data-action');
    if (action === 'retry') retry();
    else if (action === 'copy') copy(button);
  });

  // The current shell still marks failure with body.error and sends no state.
  // Until it does, treat that alone as the generic failed panel.
  new MutationObserver(function () {
    if (document.body.classList.contains('error') && !errorRendered) {
      render({ state: 'error', kind: 'failed', found: null, min: '' });
      errorRendered = false;
    }
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });

  window.__mdrStartState = render;
  show('starting');
  if (window.__mdrStartPending) render(window.__mdrStartPending);
})();
