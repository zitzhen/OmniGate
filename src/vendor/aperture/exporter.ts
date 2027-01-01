import { escapeHtml, highlightCode } from './highlight.js';
import { renderMarkdownToHtml } from './markdown.js';
import { redactDocument } from './redact.js';
import type { ConversationDocument, ExportHtmlOptions, ReadingTheme } from './types.js';

interface ThemePalette {
  bg: string;
  surface: string;
  elevated: string;
  code: string;
  ink: string;
  secondary: string;
  muted: string;
  border: string;
  accent: string;
  synKw: string;
  synStr: string;
  synNum: string;
  synFn: string;
  synCm: string;
  synType: string;
  displayFont: string;
}

const PALETTES: Record<ReadingTheme, ThemePalette> = {
  editorial: {
    bg: '#FAF8F5',
    surface: '#F2EFE9',
    elevated: '#FFFFFF',
    code: '#F5F2EC',
    ink: '#1C1B19',
    secondary: '#57534E',
    muted: '#8A847C',
    border: '#E5E0D6',
    accent: '#B84A32',
    synKw: '#9D3A24',
    synStr: '#2D6A4F',
    synNum: '#9A5B13',
    synFn: '#2B4C7E',
    synCm: '#8C867D',
    synType: '#6B427A',
    displayFont: "Georgia, 'Songti SC', serif"
  },
  dark: {
    bg: '#141413',
    surface: '#1C1B19',
    elevated: '#22211E',
    code: '#10100F',
    ink: '#EAE6DF',
    secondary: '#A6A096',
    muted: '#6F6A62',
    border: '#2B2925',
    accent: '#D69A4B',
    synKw: '#E09168',
    synStr: '#8BC49E',
    synNum: '#E2B86B',
    synFn: '#8BB6E6',
    synCm: '#6D6860',
    synType: '#C9A0DC',
    displayFont: "Georgia, 'Songti SC', serif"
  },
  swiss: {
    bg: '#FFFFFF',
    surface: '#F7F7F5',
    elevated: '#FFFFFF',
    code: '#F8F9FA',
    ink: '#111315',
    secondary: '#4B5563',
    muted: '#868E96',
    border: '#E5E7EB',
    accent: '#1D4ED8',
    synKw: '#1D4ED8',
    synStr: '#0F766E',
    synNum: '#B45309',
    synFn: '#4338CA',
    synCm: '#868E96',
    synType: '#7E22CE',
    displayFont: "-apple-system, BlinkMacSystemFont, 'IBM Plex Sans', sans-serif"
  }
};

export function exportToHtml(rawDoc: ConversationDocument, options: ExportHtmlOptions = {}): string {
  const theme: ReadingTheme = options.theme ?? 'editorial';
  const doc = options.redact ? redactDocument(rawDoc) : rawDoc;
  const title = options.title?.trim() || doc.title;
  const p = PALETTES[theme];

  const systemHtml = doc.systemPrompts
    .map(
      (sp) => `
    <details class="ap-dossier"${options.expandSystem ? ' open' : ''}>
      <summary>
        <span class="ap-mono ap-label">${escapeHtml(sp.role.toUpperCase())} PROMPT</span>
        <span class="ap-mono ap-muted">${sp.content.length} chars</span>
      </summary>
      <div class="ap-dossier-body ap-prose">${renderMarkdownToHtml(sp.content)}</div>
    </details>`
    )
    .join('\n');

  const turnsHtml = doc.turns
    .map((turn) => {
      const imagesHtml = (turn.images ?? [])
        .map(
          (img) =>
            `<figure class="ap-figure"><img src="${escapeHtml(img.url)}" alt="Attached image" loading="lazy" /></figure>`
        )
        .join('');

      const toolsHtml = turn.toolCalls
        .map((tc) => {
          const statusClass = tc.result ? (tc.result.isError ? 'err' : 'ok') : 'ok';
          const statusText = tc.result ? (tc.result.isError ? 'ERROR' : 'OK') : 'PENDING';
          return `
        <details class="ap-tool">
          <summary>
            <span class="ap-mono ap-tool-sig"><strong>${escapeHtml(tc.name)}</strong><span class="ap-muted">(${escapeHtml(tc.argSummary)})</span></span>
            <span class="ap-tool-meta">
              ${tc.result?.durationMs != null ? `<span class="ap-mono ap-muted">${tc.result.durationMs}ms</span>` : ''}
              <span class="ap-pill ${statusClass}">${statusText}</span>
            </span>
          </summary>
          <div class="ap-tool-body">
            <div class="ap-mono ap-muted ap-sub-label">ARGUMENTS</div>
            <pre class="ap-tool-pre"><code class="hljs">${highlightCode(tc.formattedArguments, tc.argumentsIsJson ? 'json' : 'text')}</code></pre>
            ${
              tc.result
                ? `<div class="ap-mono ap-muted ap-sub-label">TOOL RESULT</div>
            <pre class="ap-tool-pre"><code class="hljs">${highlightCode(tc.result.formatted, tc.result.isJson ? 'json' : 'text')}</code></pre>`
                : ''
            }
          </div>
        </details>`;
        })
        .join('\n');

      const reasoningHtml = turn.reasoning
        ? `<details class="ap-thinking"><summary class="ap-mono ap-muted">REASONING TRACE (${turn.reasoning.length} chars)</summary><div class="ap-thinking-body">${escapeHtml(turn.reasoning).replace(/\n/g, '<br/>')}</div></details>`
        : '';

      return `
      <article class="ap-turn" data-role="${escapeHtml(turn.role)}" data-has-tools="${turn.toolCalls.length > 0 ? '1' : '0'}">
        <div class="ap-turn-head">
          <span class="ap-mono ap-role ${turn.role === 'user' ? 'is-user' : ''}">${String(turn.index).padStart(2, '0')} · ${escapeHtml(turn.role.toUpperCase())}</span>
          ${turn.timestamp ? `<span class="ap-mono ap-muted">${escapeHtml(turn.timestamp)}</span>` : ''}
        </div>
        <div class="${turn.role === 'user' ? 'ap-user-box' : 'ap-assistant-flow'} ap-prose">
          ${reasoningHtml}
          ${imagesHtml}
          ${turn.content ? renderMarkdownToHtml(turn.content) : ''}
          ${toolsHtml}
        </div>
      </article>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Aperture</title>
  <style>
    :root {
      --bg: ${p.bg}; --surface: ${p.surface}; --elevated: ${p.elevated}; --code: ${p.code};
      --ink: ${p.ink}; --secondary: ${p.secondary}; --muted: ${p.muted};
      --border: ${p.border}; --accent: ${p.accent};
      --syn-kw: ${p.synKw}; --syn-str: ${p.synStr}; --syn-num: ${p.synNum};
      --syn-fn: ${p.synFn}; --syn-cm: ${p.synCm}; --syn-type: ${p.synType};
    }
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, 'IBM Plex Sans', 'PingFang SC', sans-serif; line-height: 1.76; -webkit-font-smoothing: antialiased; }
    .ap-bar { position: sticky; top: 0; z-index: 10; background: var(--bg); border-bottom: 1px solid var(--border); padding: 10px 20px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .ap-brand { font-family: ${p.displayFont}; font-size: 16px; font-weight: 600; letter-spacing: -0.01em; }
    .ap-search { width: 280px; max-width: 55vw; height: 30px; padding: 0 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--ink); font-size: 13px; outline: none; }
    .ap-search:focus { border-color: var(--accent); }
    main { max-width: 740px; margin: 0 auto; padding: 40px 24px 96px; }
    header.ap-doc { border-bottom: 1px solid var(--border); padding-bottom: 22px; margin-bottom: 28px; }
    h1.ap-title { margin: 10px 0 0; font-family: ${p.displayFont}; font-size: 28px; line-height: 1.25; letter-spacing: -0.02em; }
    .ap-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    .ap-muted { color: var(--muted); }
    .ap-label { letter-spacing: 0.06em; font-weight: 600; }
    .ap-pill-model { display: inline-block; padding: 2px 8px; border: 1px solid var(--border); border-radius: 4px; background: var(--surface); color: var(--ink); font-weight: 500; }
    .ap-dossier, .ap-tool { border: 1px solid var(--border); border-radius: 6px; background: var(--surface); margin: 16px 0; overflow: hidden; }
    .ap-dossier summary, .ap-tool summary { padding: 11px 14px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; gap: 10px; list-style: none; }
    .ap-dossier-body, .ap-tool-body { padding: 14px 16px; border-top: 1px solid var(--border); background: var(--elevated); }
    .ap-turn { margin-bottom: 38px; }
    .ap-turn[hidden] { display: none; }
    .ap-turn-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 9px; }
    .ap-role { letter-spacing: 0.06em; font-weight: 600; color: var(--muted); }
    .ap-role.is-user { color: var(--accent); }
    .ap-user-box { background: var(--surface); border: 1px solid var(--border); border-radius: 6px; padding: 16px 20px; }
    .ap-prose p { margin: 0 0 14px; }
    .ap-prose p:last-child { margin-bottom: 0; }
    .ap-prose h1, .ap-prose h2, .ap-prose h3 { font-family: ${p.displayFont}; margin: 24px 0 10px; line-height: 1.3; }
    .ap-prose blockquote { margin: 14px 0; padding: 2px 0 2px 14px; border-left: 2px solid var(--border); color: var(--secondary); font-style: italic; }
    .ap-prose ul, .ap-prose ol { margin: 0 0 14px; padding-left: 22px; }
    .ap-prose a { color: var(--accent); }
    .ap-inline-code { font-family: ui-monospace, Menlo, monospace; font-size: 0.87em; padding: 1px 5px; border-radius: 3px; background: var(--code); border: 1px solid var(--border); }
    .ap-code-block { margin: 16px 0; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; background: var(--code); }
    .ap-code-head { padding: 6px 12px; border-bottom: 1px solid var(--border); background: var(--surface); font-family: ui-monospace, monospace; font-size: 11px; color: var(--muted); }
    .ap-code-pre, .ap-tool-pre { margin: 0; padding: 14px; overflow-x: auto; font-family: ui-monospace, Menlo, monospace; font-size: 13px; line-height: 1.58; }
    .ap-tool-pre { background: var(--code); border: 1px solid var(--border); border-radius: 4px; margin-bottom: 12px; }
    .ap-tool-pre:last-child { margin-bottom: 0; }
    .ap-sub-label { margin-bottom: 6px; letter-spacing: 0.05em; }
    .ap-tool-sig { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ap-tool-meta { display: inline-flex; align-items: center; gap: 8px; flex-shrink: 0; }
    .ap-pill { font-family: ui-monospace, monospace; font-size: 11px; font-weight: 600; padding: 2px 7px; border-radius: 3px; }
    .ap-pill.ok { color: #2D6A4F; background: rgba(45,106,79,0.12); }
    .ap-pill.err { color: #B91C1C; background: rgba(185,28,28,0.12); }
    .ap-thinking { margin-bottom: 14px; border: 1px dashed var(--border); border-radius: 6px; padding: 8px 12px; }
    .ap-thinking summary { cursor: pointer; }
    .ap-thinking-body { margin-top: 10px; font-style: italic; color: var(--secondary); font-size: 14px; }
    .ap-figure { margin: 0 0 12px; }
    .ap-figure img { max-width: 100%; border-radius: 6px; border: 1px solid var(--border); }
    .hljs-keyword, .hljs-selector-tag, .hljs-literal { color: var(--syn-kw); font-weight: 500; }
    .hljs-string, .hljs-regexp { color: var(--syn-str); }
    .hljs-number { color: var(--syn-num); }
    .hljs-title, .hljs-title\\.function_, .hljs-section { color: var(--syn-fn); }
    .hljs-comment, .hljs-quote { color: var(--syn-cm); font-style: italic; }
    .hljs-type, .hljs-built_in, .hljs-class { color: var(--syn-type); }
    .hljs-attr, .hljs-property { color: var(--ink); }
    footer { margin-top: 64px; padding-top: 18px; border-top: 1px solid var(--border); }
  </style>
</head>
<body>
  <div class="ap-bar">
    <span class="ap-brand">Aperture</span>
    <input id="ap-filter" class="ap-search" type="search" placeholder="Filter turns..." aria-label="Filter turns" />
  </div>
  <main>
    <header class="ap-doc">
      <div class="ap-mono ap-muted">
        <span class="ap-pill-model">${escapeHtml(doc.model)}</span>
        ${doc.created ? ` · ${escapeHtml(doc.created)}` : ''}
        · ${doc.stats.turns} turns
        ${doc.stats.toolCalls > 0 ? ` · ${doc.stats.toolCalls} tool calls` : ''}
        · ~${doc.stats.estTokens.toLocaleString()} tokens
      </div>
      <h1 class="ap-title">${escapeHtml(title)}</h1>
    </header>
    ${systemHtml}
    ${turnsHtml}
    <footer class="ap-mono ap-muted">Exported with Aperture · Self-contained offline HTML</footer>
  </main>
  <script>
    (function () {
      var input = document.getElementById('ap-filter');
      var turns = Array.prototype.slice.call(document.querySelectorAll('.ap-turn'));
      if (!input) return;
      input.addEventListener('input', function () {
        var q = input.value.trim().toLowerCase();
        turns.forEach(function (el) {
          el.hidden = q.length > 0 && el.textContent.toLowerCase().indexOf(q) === -1;
        });
      });
    })();
  </script>
</body>
</html>`;
}
