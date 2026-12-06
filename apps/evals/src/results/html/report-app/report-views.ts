(() => {
  const tabs = Array.from(document.querySelectorAll('[data-report-tab]'));
  const panels = Array.from(document.querySelectorAll('[data-report-panel]'));
  if (!tabs.length) {
    return;
  }
  let selected = 'results';
  let applying = false;
  const remember = (values) => {
    const params = new URLSearchParams(location.hash.slice(1));
    for (const [key, value] of Object.entries(values)) {
      if (value) {
        params.set(key, value);
      } else {
        params.delete(key);
      }
    }
    const hash = '#' + params.toString();
    if (hash !== location.hash) {
      history.pushState(null, '', hash);
    }
  };
  const show = (name, focus = false) => {
    if (!tabs.some((tab) => tab.dataset.reportTab === name)) {
      return;
    }
    selected = name;
    const takeawayAction = document.querySelector('.report-takeaway [data-report-view]');
    if (takeawayAction) {
      takeawayAction.hidden = name !== 'results';
    }
    tabs.forEach((tab) => {
      const active = tab.dataset.reportTab === name;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) {
        tab.focus();
      }
    });
    panels.forEach((panel) => {
      panel.hidden = panel.dataset.reportPanel !== name;
    });
  };
  const navigate = (name) => {
    show(name);
    remember({ view: name, finding: null, evidence: null, trial: null });
  };
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => navigate(tab.dataset.reportTab));
    tab.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        return;
      }
      event.preventDefault();
      const index = tabs.indexOf(tab);
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? tabs.length - 1
            : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      show(tabs[next].dataset.reportTab, true);
      remember({ view: selected, finding: null, evidence: null, trial: null });
    });
  });
  document.addEventListener('click', (event) => {
    const view = event.target.closest('[data-report-view]');
    if (view) {
      navigate(view.dataset.reportView);
    }
    const source = event.target.closest('[data-analysis-evidence]');
    if (source && !applying) {
      remember({
        view: selected,
        evidence: source.dataset.analysisEvidence,
        trial: source.dataset.openAttempt,
      });
    }
  });
  const dialog = document.getElementById('result-detail');
  let suppressClose = false;
  dialog.addEventListener('close', () => {
    if (suppressClose) {
      suppressClose = false;
      return;
    }
    remember({ evidence: null, trial: null });
  });
  const restore = () => {
    const params = new URLSearchParams(location.hash.slice(1));
    applying = true;
    show(params.get('view') ?? 'results');
    const finding = params.get('finding');
    if (finding) {
      document.getElementById(finding)?.scrollIntoView({ block: 'nearest' });
    }
    const evidence = params.get('evidence');
    const trial = params.get('trial');
    const source = evidence
      ? Array.from(document.querySelectorAll('[data-analysis-evidence]')).find(
          (item) =>
            item.dataset.analysisEvidence === evidence && item.dataset.openAttempt === trial,
        )
      : trial
        ? Array.from(document.querySelectorAll('[data-open-attempt]')).find(
            (item) => item.dataset.openAttempt === trial,
          )
        : null;
    if (source) {
      window.openMalmEvidence?.(source);
    } else if (dialog.open) {
      suppressClose = true;
      dialog.close();
    }
    applying = false;
  };
  window.addEventListener('hashchange', restore);
  window.addEventListener('popstate', restore);
  let printEvidence = null;
  const revealEvidence = () => {
    if (printEvidence) {
      return;
    }
    printEvidence = Array.from(document.querySelectorAll('.analysis-evidence:not([open])'));
    printEvidence.forEach((details) => {
      details.open = true;
    });
  };
  const preparePrint = window.prepareMalmPrint;
  window.prepareMalmPrint = () => {
    preparePrint();
    revealEvidence();
  };
  window.addEventListener('beforeprint', revealEvidence);
  window.addEventListener('afterprint', () => {
    printEvidence?.forEach((details) => {
      details.open = false;
    });
    printEvidence = null;
    show(selected);
  });
  restore();
})();
