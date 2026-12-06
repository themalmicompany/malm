(() => {
  const rows = Array.from(document.querySelectorAll('.scenario-row'));
  const results = Array.from(document.querySelectorAll('.scenario-result'));
  const resultMarkup = new Map(
    results.map((cell) => [cell, cell.querySelector('.result-value').innerHTML]),
  );
  const filter = document.querySelector('#filter'),
    search = document.querySelector('#search'),
    size = document.querySelector('#page-size'),
    metric = document.querySelector('#metric'),
    previous = document.querySelector('#previous'),
    next = document.querySelector('#next');
  let page = 1;
  const apply = () => {
    const visible = rows.filter(
      (row) =>
        (!search || row.dataset.search.includes(search.value.trim().toLowerCase())) &&
        (filter.value === 'all' || row.dataset.filters.split(' ').includes(filter.value)),
    );
    const limit = size ? Number(size.value) : Math.max(visible.length, 1),
      pages = Math.max(1, Math.ceil(visible.length / limit));
    page = Math.min(page, pages);
    rows.forEach((row) => {
      row.hidden = true;
    });
    visible.slice((page - 1) * limit, page * limit).forEach((row) => {
      row.hidden = false;
    });
    const count = document.querySelector('#count');
    const pageLabel = document.querySelector('#page');
    if (count) {
      count.textContent = `${visible.length ? (page - 1) * limit + 1 : 0}–${Math.min(page * limit, visible.length)} of ${visible.length} cases`;
    }
    if (pageLabel) {
      pageLabel.textContent = `${page} / ${pages}`;
    }
    document.querySelector('#empty').hidden = visible.length !== 0;
    if (previous) {
      previous.disabled = page === 1;
    }
    if (next) {
      next.disabled = page === pages;
    }
  };
  [filter, size].filter(Boolean).forEach((control) =>
    control.addEventListener('change', () => {
      page = 1;
      apply();
    }),
  );
  search?.addEventListener('input', () => {
    page = 1;
    apply();
  });
  previous?.addEventListener('click', () => {
    page -= 1;
    apply();
  });
  next?.addEventListener('click', () => {
    page += 1;
    apply();
  });
  const applyMetric = () => {
    results.forEach((cell) => {
      const value = cell.querySelector('.result-value');
      if (metric.value === 'result') {
        value.innerHTML = resultMarkup.get(cell);
      } else {
        value.textContent = cell.dataset[metric.value];
      }
      cell.setAttribute('aria-label', `${cell.dataset[metric.value]}. ${cell.title}`);
    });
  };
  metric.addEventListener('change', applyMetric);
  document.querySelector('#theme').addEventListener('click', (event) => {
    const dark = document.documentElement.classList.toggle('dark');
    event.currentTarget.setAttribute('aria-pressed', String(dark));
  });
  const dialog = document.querySelector('#result-detail');
  const detailText = document.querySelector('#detail-text');
  const closeDetail = document.querySelector('#close-detail');
  const updateTraceOverflow = () => {
    dialog.querySelectorAll('.trace-viewport').forEach((viewport) => {
      viewport.classList.toggle(
        'has-more',
        viewport.clientHeight > 0 &&
          viewport.scrollHeight - viewport.scrollTop > viewport.clientHeight + 1,
      );
    });
  };
  dialog.addEventListener('scroll', updateTraceOverflow, true);
  closeDetail.addEventListener('click', () => dialog.close());
  const selectAttempt = (id) => {
    dialog.querySelectorAll('.trial-detail').forEach((attempt, index) => {
      attempt.hidden = id ? attempt.dataset.attempt !== id : index !== 0;
    });
    dialog.scrollTop = 0;
    detailText.scrollTop = 0;
    updateTraceOverflow();
  };
  const openDetail = (cell) => {
    if (cell.hasAttribute('popovertarget')) {
      return;
    }
    const detail = document.getElementById(cell.dataset.detail);
    document.querySelector('#detail-title').textContent = detail.dataset.title;
    detailText.replaceChildren(detail.content.cloneNode(true));
    if (cell.dataset.openAttempt) {
      cell.closest('[popover]')?.hidePopover();
    }
    if (!dialog.open) {
      dialog.showModal();
    }
    selectAttempt(cell.dataset.openAttempt);
    if (cell.dataset.analysisEvidence) {
      const source = document.getElementById(`analysis-source-${cell.dataset.analysisEvidence}`);
      if (source) {
        detailText.prepend(source.content.cloneNode(true));
      }
    }
    closeDetail.focus({ preventScroll: true });
  };
  window.openMalmEvidence = openDetail;
  document.querySelectorAll('.scenario-result, [data-open-attempt]').forEach((cell) => {
    cell.addEventListener('click', () => openDetail(cell));
  });
  const selectTab = (detail, name, focus = false) => {
    detail.querySelectorAll('[data-tab]').forEach((tab) => {
      const selected = tab.dataset.tab === name;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focus) {
        tab.focus();
      }
    });
    detail.querySelectorAll('[data-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.panel !== name;
    });
    updateTraceOverflow();
  };
  dialog.addEventListener('click', (event) => {
    const copy = event.target.closest('[data-copy-rerun]');
    if (copy) {
      const status = copy.parentElement.querySelector('[role="status"]');
      const command = copy.parentElement.querySelector('code');
      const showCommand = () => {
        command.hidden = false;
        status.textContent = 'Copy this command:';
      };
      const copied = () => {
        command.hidden = true;
        status.textContent = 'Command copied.';
      };
      const trySelectionCopy = () => {
        const field = document.createElement('textarea');
        field.value = copy.dataset.copyRerun;
        field.readOnly = true;
        field.style.position = 'fixed';
        field.style.opacity = '0';
        copy.parentElement.append(field);
        try {
          field.select();
          return document.execCommand('copy');
        } finally {
          field.remove();
        }
      };
      try {
        if (trySelectionCopy()) {
          copied();
          return;
        }
      } catch {
        // Some browsers block selection copying; try their clipboard API next.
      }
      if (!navigator.clipboard) {
        showCommand();
        return;
      }
      navigator.clipboard.writeText(copy.dataset.copyRerun).then(copied, showCommand);
      return;
    }
    const attempt = event.target.closest('[data-select-attempt]');
    if (attempt) {
      attempt.closest('[popover]').hidePopover();
      selectAttempt(attempt.dataset.selectAttempt);
      closeDetail.focus({ preventScroll: true });
      return;
    }
    const control = event.target.closest('[data-tab], [data-show-trace]');
    if (!control) {
      return;
    }
    selectTab(control.closest('.trial-detail'), control.dataset.tab ?? 'trace', true);
  });
  document.addEventListener('click', (event) => {
    const trigger = event.target.closest('[popovertarget]');
    if (!trigger) {
      return;
    }
    const menu = document.getElementById(trigger.getAttribute('popovertarget'));
    requestAnimationFrame(() => {
      const rect = trigger.getBoundingClientRect();
      menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 288))}px`;
      menu.style.top = `${Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - menu.scrollHeight - 8))}px`;
    });
  });
  dialog.addEventListener('keydown', (event) => {
    const tab = event.target.closest('[data-tab]');
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
      return;
    }
    event.preventDefault();
    const name =
      event.key === 'Home'
        ? 'feedback'
        : event.key === 'End'
          ? 'trace'
          : tab.dataset.tab === 'feedback'
            ? 'trace'
            : 'feedback';
    selectTab(tab.closest('.trial-detail'), name, true);
  });
  let printing = false;
  const preparePrint = () => {
    if (printing) {
      return;
    }
    printing = true;
    rows.forEach((row) => {
      row.hidden = false;
    });
    document.querySelectorAll('.scenario-result').forEach((cell) => {
      cell.querySelector('.result-value').textContent = cell.dataset.result;
    });
  };
  const restoreScreen = () => {
    if (!printing) {
      return;
    }
    printing = false;
    applyMetric();
    apply();
  };
  window.prepareMalmPrint = preparePrint;
  window.addEventListener('beforeprint', preparePrint);
  window.addEventListener('afterprint', restoreScreen);
  document.querySelector('#print-report').addEventListener('click', () => window.print());
  apply();
})();
