// 依存ライブラリなしの小さなMarkdownレンダラー。
// 先にHTMLを全てエスケープしてから書式を当てるので、メモ本文にHTMLを書いても実行されない。
// 対応: 見出し / 箇条書き / 番号付き / チェックボックス / 引用 / コードブロック /
//       インラインコード / 太字 / 斜体 / 打ち消し / リンク / 区切り線

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

const LINK_ATTRS = 'target="_blank" rel="noopener noreferrer"';

function inline(escaped) {
  return escaped
    .split(/(`[^`]+`)/)
    .map((part) => {
      if (/^`[^`]+`$/.test(part)) return `<code>${part.slice(1, -1)}</code>`;
      return part
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, `<a href="$2" ${LINK_ATTRS}>$1</a>`)
        .replace(/(^|[\s(（])(https?:\/\/[^\s<）)]+)/g, `$1<a href="$2" ${LINK_ATTRS}>$2</a>`)
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
        .replace(/~~([^~]+)~~/g, '<del>$1</del>');
    })
    .join('');
}

/**
 * @param {string} src Markdown文字列
 * @returns {string} HTML。チェックボックスには data-line(元の行番号)が付く
 */
export function renderMarkdown(src) {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  let html = '';
  let list = null; // 'ul' | 'ol' | 'tasks'
  let para = [];

  const flushPara = () => {
    if (para.length) html += `<p>${para.map((l) => inline(escapeHtml(l))).join('<br>')}</p>`;
    para = [];
  };
  const closeList = () => {
    if (list) html += list === 'ol' ? '</ol>' : '</ul>';
    list = null;
  };
  const openList = (kind) => {
    if (list === kind) return;
    flushPara();
    closeList();
    html += kind === 'ol' ? '<ol>' : kind === 'tasks' ? '<ul class="tasks">' : '<ul>';
    list = kind;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    let m;

    if (/^\s*```/.test(raw)) {
      flushPara(); closeList();
      const buf = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) buf.push(escapeHtml(lines[i]));
      html += `<pre><code>${buf.join('\n')}</code></pre>`;
      continue;
    }
    if (!raw.trim()) { flushPara(); closeList(); continue; }
    if ((m = raw.match(/^(#{1,6})\s+(.*)$/))) {
      flushPara(); closeList();
      const n = m[1].length;
      html += `<h${n}>${inline(escapeHtml(m[2]))}</h${n}>`;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(raw)) { flushPara(); closeList(); html += '<hr>'; continue; }
    if (/^\s*>/.test(raw)) {
      flushPara(); closeList();
      const buf = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) buf.push(lines[i].replace(/^\s*>\s?/, ''));
      i--;
      html += `<blockquote>${buf.map((l) => inline(escapeHtml(l))).join('<br>')}</blockquote>`;
      continue;
    }
    if ((m = raw.match(/^\s*[-*+]\s+\[([ xX])\]\s?(.*)$/))) {
      openList('tasks');
      const checked = m[1] !== ' ';
      html += `<li class="${checked ? 'checked' : ''}"><label><input type="checkbox" data-line="${i}"${checked ? ' checked' : ''}><span>${inline(escapeHtml(m[2]))}</span></label></li>`;
      continue;
    }
    if ((m = raw.match(/^\s*[-*+]\s+(.*)$/))) { openList('ul'); html += `<li>${inline(escapeHtml(m[1]))}</li>`; continue; }
    if ((m = raw.match(/^\s*\d+[.)]\s+(.*)$/))) { openList('ol'); html += `<li>${inline(escapeHtml(m[1]))}</li>`; continue; }

    closeList();
    para.push(raw);
  }
  flushPara();
  closeList();
  return html;
}

/** プレビュー上のチェックボックスを押した時に、元テキストの該当行を書き換える */
export function toggleCheckboxLine(src, lineIndex) {
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  const line = lines[lineIndex];
  if (line === undefined) return src;
  lines[lineIndex] = line.replace(/^(\s*[-*+]\s+\[)([ xX])(\])/, (_, a, c, b) => a + (c === ' ' ? 'x' : ' ') + b);
  return lines.join('\n');
}
