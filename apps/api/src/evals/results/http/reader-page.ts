const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

const style = `
:root { color-scheme: light; }
* { box-sizing: border-box; }
html, body { height: 100%; }
body {
  margin: 0;
  display: flex;
  flex-direction: column;
  min-height: 100dvh;
  overflow: hidden;
  background: #faf9f6;
  color: #1f1d1a;
  font: 14px/1.45 system-ui, sans-serif;
}
.reader-header {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
  padding: 12px 16px;
  border-bottom: 1px solid #d9d4ca;
}
.reader-header h1 { margin: 0; font-size: 15px; font-weight: 650; }
.reader-header p { margin: 2px 0 0; color: #5c574f; font-size: 12px; }
.reader-header code { overflow-wrap: anywhere; }
.reader-header a {
  flex: none;
  padding: 7px 12px;
  border: 1px solid #1f1d1a;
  border-radius: 6px;
  color: #1f1d1a;
  text-decoration: none;
}
.reader-header a:hover, .reader-header a:focus-visible { background: #1f1d1a; color: #faf9f6; }
.reader-labels { margin: 8px 0 0; padding: 0 0 0 18px; color: #5c574f; font-size: 12px; }
.reader-labels li + li { margin-top: 2px; }
/* The frame background is the placeholder; the page needs no loading script. */
.reader-frame { position: relative; flex: 1 1 auto; min-height: 0; background: #faf9f6; }
.reader-frame iframe { display: block; width: 100%; height: 100%; border: 0; background: #faf9f6; }
.error-page { display: grid; place-items: center; padding: 24px; text-align: center; }
.error-page h1 { margin: 0 0 8px; font-size: 18px; }
.error-page p { margin: 0; max-width: 42ch; color: #5c574f; }
`;

/** The optional analysis variant: names the analysis and its server-computed state labels. */
export type ReaderAnalysis = { id: string; labels: readonly string[] };

/** The reader shell; the report itself is served separately as a sandboxed frame. */
export const readerPage = (revision: string, analysis?: ReaderAnalysis): string => {
  const title = analysis ? 'Evaluation analysis' : 'Evaluation report';
  const identity = analysis
    ? `<p>Analysis <code>${escapeHtml(analysis.id)}</code></p>`
    : `<p>Revision <code>${escapeHtml(revision)}</code></p>`;
  const labels = analysis?.labels.length
    ? `<ul class="reader-labels">${analysis.labels.map((label) => `<li>${escapeHtml(label)}</li>`).join('')}</ul>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>${style}</style>
</head>
<body>
<header class="reader-header">
<div>
<h1>${title}</h1>
${identity}
${labels}
</div>
<a href="?download=1">${analysis ? 'Download analysis report' : 'Download report'}</a>
</header>
<main class="reader-frame">
<iframe id="report-frame" title="${title}" src="?view=frame" sandbox="allow-scripts allow-modals" referrerpolicy="no-referrer" allow=""></iframe>
</main>
</body>
</html>
`;
};

/**
 * The reader is static: its inline styles are allowed, no script may run, and only
 * the same-origin frame may be embedded. The iframe background is the placeholder.
 */
export const readerHeaders: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/**
 * A denial page for browser requests. Every not-found cause uses the same body,
 * so the page cannot enumerate organizations, reports or access state. The page may
 * be framed by the reader itself so a denial inside the report frame stays readable.
 */
export const reportErrorHeaders: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'private, no-store',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
};

/** The single denial page; only the 503 wording differs from the uniform 404. */
export const reportErrorPage = (status: 404 | 503): string => {
  const heading = status === 503 ? 'Report temporarily unavailable' : 'Report unavailable';
  const message =
    status === 503
      ? 'The report service is unavailable. Try again later.'
      : 'This report could not be found, or you do not have access to it.';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${heading}</title>
<style>${style}</style>
</head>
<body class="error-page">
<main>
<h1>${heading}</h1>
<p>${message}</p>
</main>
</body>
</html>
`;
};
