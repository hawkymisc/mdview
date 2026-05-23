import { Marked } from "marked";

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// --- HTML preview block ---
function renderHtmlPreviewBlock(text) {
  const source = String(text ?? "");
  // iframe srcdoc は HTML 属性として埋め込むため、属性値のエスケープを行う。
  // srcdoc 内は別ドキュメントとして parse されるため、source 自体の構造は壊さない。
  const attrEscaped = source
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const sourceEscaped = escapeHtml(source);
  return (
    `<div class="mdview-html-block" data-mdview-mode="preview">` +
    `<div class="mdview-html-toolbar" role="tablist" aria-label="HTML 表示モード">` +
    `<button type="button" class="mdview-html-tab" role="tab" data-mdview-target="preview" aria-selected="true" tabindex="0">プレビュー</button>` +
    `<button type="button" class="mdview-html-tab" role="tab" data-mdview-target="source" aria-selected="false" tabindex="-1">ソース</button>` +
    `</div>` +
    // sandbox="allow-same-origin" 単独: JS 不可 / form 不可 / popup 不可。
    // allow-scripts と allow-same-origin の同時指定は sandbox escape を許すため禁止。
    // same-origin を残す目的は、親フレームから contentDocument.documentElement.scrollHeight を読んで
    // iframe の高さをコンテンツに合わせるため。
    `<div class="mdview-html-preview" role="tabpanel">` +
    `<iframe class="mdview-html-frame" sandbox="allow-same-origin" loading="lazy" title="HTML プレビュー" srcdoc="${attrEscaped}"></iframe>` +
    `</div>` +
    `<pre class="mdview-html-source" role="tabpanel" hidden><code class="language-html">${sourceEscaped}</code></pre>` +
    `</div>\n`
  );
}

// --- 見出し slug 生成 ---
function stripHtmlTags(s) {
  return String(s).replace(/<[^>]*>/g, "");
}

function slugify(rawText) {
  const text = stripHtmlTags(rawText);
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug) return slug;
  // 英数を含まない見出し (日本語のみ等) は encodeURIComponent fallback。
  // URL hash として参照できれば十分。
  const trimmed = text.trim();
  return trimmed ? encodeURIComponent(trimmed) : "section";
}

// --- mdview 独自構文 (コメント注釈) ---
//   * 範囲マーク: <span class="mdview-comment-mark" data-mdview-comment-id="N">range</span>
//   * 本体:      <!--mdview-comment[N]: comment body-->
// raw HTML は html() レンダラで一律 escape されるため、自前で pre-process / post-process し
// 我々の専用構文のみ「実 HTML」として復元する。preprocess 後の中間表現には実行時生成の
// nonce 入りセンチネル (§MDVCS<nonce>_<id>§) を使うことで、ユーザ本文との衝突を避ける。

const COMMENT_BODY_RE = /<!--\s*mdview-comment\[(\d+)\]:\s*([\s\S]*?)-->/g;
const COMMENT_SPAN_PAIR_RE =
  /<span\s+class="mdview-comment-mark"\s+data-mdview-comment-id="(\d+)"\s*>([\s\S]*?)<\/span>/g;
// mdview-comment 以外の HTML コメントもテキスト表示しないよう一律で除去する
// (デフォルトの marked + html escape では <!-- foo --> が「<!-- foo -->」というテキストとして
// 可視表示されてしまうため。)
const ANY_HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

function makeNonce() {
  return (
    Math.random().toString(36).slice(2, 8) + Date.now().toString(36)
  ).toLowerCase();
}

function preprocess(source) {
  const comments = new Map();
  let text = source;
  text = text.replace(COMMENT_BODY_RE, (_m, id, body) => {
    comments.set(String(id), body.trim());
    return "";
  });
  text = text.replace(ANY_HTML_COMMENT_RE, "");
  const nonce = makeNonce();
  text = text.replace(
    COMMENT_SPAN_PAIR_RE,
    (_m, id, content) =>
      `§MDVCS${nonce}_${id}§${content}§MDVCE${nonce}_${id}§`,
  );
  return { text, comments, nonce };
}

function postprocess(html, comments, nonce) {
  const open = new RegExp(`§MDVCS${nonce}_(\\d+)§`, "g");
  const close = new RegExp(`§MDVCE${nonce}_(\\d+)§`, "g");
  return html
    .replace(open, (_m, id) => {
      const body = comments.get(String(id)) ?? "";
      return `<span class="mdview-comment-mark" data-mdview-comment-id="${escapeHtml(id)}" data-mdview-comment-text="${escapeHtml(body)}">`;
    })
    .replace(close, (_m, id) => {
      const body = comments.get(String(id)) ?? "";
      return `<span class="mdview-comment-icon" role="img" aria-label="comment" title="${escapeHtml(body)}">💬</span></span>`;
    });
}

// GFM のタスクリストチェックボックスを編集可能にする:
//   - disabled 属性を外す
//   - 連番 data-mdview-task-index を付与 (サーバ側で N 番目を更新するキー)
//   - class を統一して JS / CSS から拾えるようにする
function indexCheckboxes(html) {
  let i = 0;
  return html.replace(/<input\b([^>]*)>/g, (m, attrs) => {
    if (!/type="checkbox"/.test(attrs)) return m;
    const idx = i++;
    const cleaned = attrs
      .replace(/\s*disabled(="[^"]*")?/g, "")
      .replace(/\s*class="[^"]*"/g, "");
    return `<input${cleaned} class="mdview-task-checkbox" data-mdview-task-index="${idx}">`;
  });
}

function createMarked() {
  const instance = new Marked({
    gfm: true,
    breaks: false,
  });

  // 見出し id は同一ドキュメント内で重複しないよう連番付与する。
  // marked instance ごとにカウンタを持ち、parse 呼び出し境界で reset する。
  const slugCounts = new Map();

  const originalParse = instance.parse.bind(instance);
  instance.parse = (...args) => {
    slugCounts.clear();
    return originalParse(...args);
  };

  instance.use({
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const base = slugify(inner);
        const count = slugCounts.get(base) ?? 0;
        slugCounts.set(base, count + 1);
        const id = count === 0 ? base : `${base}-${count + 1}`;
        return `<h${depth} id="${id}">${inner}</h${depth}>\n`;
      },
      code({ text, lang }) {
        const normalized = (lang ?? "").trim().toLowerCase();
        if (normalized === "mermaid") {
          return `<pre class="mermaid">${escapeHtml(text)}</pre>\n`;
        }
        if (normalized === "html") {
          return renderHtmlPreviewBlock(text);
        }
        return false;
      },
      // Markdown 中の生 HTML はすべてエスケープしてテキスト扱いにする。
      // 旧実装は <script>/<iframe>/on*= を regex で strip していたが、
      // 入れ子・部分マッチ等でバイパス可能な構造的問題があり CodeQL に
      // 指摘されていた (js/bad-tag-filter, js/incomplete-multi-character-sanitization)。
      // 「strip ではなく escape」に倒すことで、そもそも危険タグが
      // ライブ HTML として出力されない不変条件が成立する。
      html({ text }) {
        return escapeHtml(text);
      },
    },
  });

  return instance;
}

const defaultMarked = createMarked();

export function renderMarkdown(source) {
  const { text, comments, nonce } = preprocess(source ?? "");
  const html = defaultMarked.parse(text);
  return indexCheckboxes(postprocess(html, comments, nonce));
}
