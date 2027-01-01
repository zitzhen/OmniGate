import { escapeHtml, highlightCode } from './highlight.js';

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'quote'; text: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'code'; lang: string; code: string }
  | { type: 'hr' };

export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  if (!text) return [];
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    const fenceMatch = line.match(/^```([A-Za-z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || 'text';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i] ?? '')) {
        codeLines.push(lines[i] ?? '');
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    if (/^[-*_]{3,}\s*$/.test(line.trim())) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      blocks.push({
        type: 'heading',
        level: hMatch[1]!.length as 1 | 2 | 3,
        text: hMatch[2]!.trim()
      });
      i++;
      continue;
    }

    if (line.startsWith('> ')) {
      const qLines: string[] = [];
      while (i < lines.length && (lines[i] ?? '').startsWith('> ')) {
        qLines.push((lines[i] ?? '').slice(2));
        i++;
      }
      blocks.push({ type: 'quote', text: qLines.join('\n') });
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').replace(/^\s*[-*]\s+/, ''));
        i++;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').replace(/^\s*\d+\.\s+/, ''));
        i++;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    const pLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() &&
      !/^```/.test(lines[i] ?? '') &&
      !/^#{1,3}\s+/.test(lines[i] ?? '') &&
      !(lines[i] ?? '').startsWith('> ') &&
      !/^\s*[-*]\s+/.test(lines[i] ?? '') &&
      !/^\s*\d+\.\s+/.test(lines[i] ?? '') &&
      !/^[-*_]{3,}\s*$/.test((lines[i] ?? '').trim())
    ) {
      pLines.push(lines[i] ?? '');
      i++;
    }
    blocks.push({ type: 'paragraph', text: pLines.join('\n') });
  }

  return blocks;
}

export function renderInlineHtml(text: string, query?: string): string {
  let html = escapeHtml(text);
  // Inline code
  html = html.replace(/`([^`]+)`/g, '<code class="ap-inline-code">$1</code>');
  // Safe links [label](https://...)
  html = html.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  );
  // Bold & italic
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');

  if (query && query.trim().length > 0) {
    const escapedQ = query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(${escapedQ})`, 'gi');
    html = html.replace(/(<[^>]+>)|([^<]+)/g, (_match, tag: string | undefined, txt: string | undefined) => {
      if (tag) return tag;
      return (txt ?? '').replace(re, '<mark class="ap-highlight">$1</mark>');
    });
  }

  return html;
}

export function renderMarkdownToHtml(text: string, query?: string): string {
  const blocks = parseMarkdownBlocks(text);
  return blocks
    .map((b) => {
      switch (b.type) {
        case 'heading':
          return `<h${b.level}>${renderInlineHtml(b.text, query)}</h${b.level}>`;
        case 'paragraph':
          return `<p>${renderInlineHtml(b.text, query).replace(/\n/g, '<br/>')}</p>`;
        case 'quote':
          return `<blockquote>${renderInlineHtml(b.text, query).replace(/\n/g, '<br/>')}</blockquote>`;
        case 'ul':
          return `<ul>${b.items.map((it) => `<li>${renderInlineHtml(it, query)}</li>`).join('')}</ul>`;
        case 'ol':
          return `<ol>${b.items.map((it) => `<li>${renderInlineHtml(it, query)}</li>`).join('')}</ol>`;
        case 'hr':
          return '<hr />';
        case 'code':
          return `<div class="ap-code-block"><div class="ap-code-head"><span>${escapeHtml(b.lang.toUpperCase())}</span></div><pre class="ap-code-pre"><code class="hljs">${highlightCode(b.code, b.lang)}</code></pre></div>`;
      }
    })
    .join('\n');
}
