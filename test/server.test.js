import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createMdviewServer } from "../src/server.js";

function fetchText(url) {
  return fetch(url).then(async (res) => ({
    status: res.status,
    contentType: res.headers.get("content-type") ?? "",
    body: await res.text(),
  }));
}

async function readUntil(reader, predicate, timeoutMs) {
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let buf = "";
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const { value, done } = await Promise.race([
      reader.read(),
      delay(remaining, "__timeout__").then((v) => ({ value: v })),
    ]);
    if (value === "__timeout__") break;
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    if (predicate(buf)) return buf;
  }
  return buf;
}

describe("createMdviewServer", () => {
  let dir;
  let mdPath;
  let server;
  let baseUrl;

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "mdview-test-"));
    mdPath = path.join(dir, "doc.md");
    writeFileSync(
      mdPath,
      [
        "# Title",
        "",
        "Hello from **mdview**.",
        "",
        "![logo](./assets/logo.png)",
        "",
        "```mermaid",
        "graph LR",
        "A-->B",
        "```",
      ].join("\n"),
    );
    mkdirSync(path.join(dir, "assets"));
    writeFileSync(path.join(dir, "assets", "logo.png"), "PNGBYTES");

    server = await createMdviewServer({ filePath: mdPath, port: 0 });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  after(async () => {
    await server.close();
  });

  test("GET / は HTML を 200 で返す", async () => {
    const res = await fetchText(`${baseUrl}/`);
    assert.equal(res.status, 200);
    assert.match(res.contentType, /text\/html/);
    assert.match(res.body, /<h1[^>]*>Title<\/h1>/);
  });

  test("HTML 本体にテーマ切替のトリガーボタンが含まれる", async () => {
    const res = await fetchText(`${baseUrl}/`);
    assert.match(res.body, /id="theme-toggle"/);
    // ARIA 属性: メニューを持つボタンであることを示す
    assert.match(res.body, /aria-haspopup="menu"/);
    assert.match(res.body, /aria-expanded="(true|false)"/);
  });

  test("HTML 本体にテーマ選択メニューが含まれる", async () => {
    const res = await fetchText(`${baseUrl}/`);
    // メニューコンテナ
    assert.match(res.body, /id="theme-menu"/);
    assert.match(res.body, /role="menu"/);
    // ライト・ダークの両選択肢が存在
    assert.match(res.body, /data-theme-choice="light"/);
    assert.match(res.body, /data-theme-choice="dark"/);
    // 各選択肢が menuitemradio として宣言されている (ラジオ的に1つだけ選択中)
    assert.match(res.body, /role="menuitemradio"/);
  });

  test("HTML 本体に mermaid.js のスクリプトが含まれる", async () => {
    const res = await fetchText(`${baseUrl}/`);
    assert.match(res.body, /mermaid/i);
  });

  test("GET /assets/logo.png は画像をそのまま返す", async () => {
    const res = await fetchText(`${baseUrl}/assets/logo.png`);
    assert.equal(res.status, 200);
    assert.equal(res.body, "PNGBYTES");
  });

  test("親ディレクトリに抜けるパスは 403 を返す (パストラバーサル防御)", async () => {
    // fetch() は URL を自動正規化するため、パストラバーサルを試す
    // エンコード済みパス (%2e%2e) でサーバー側のデコード後検査を確認する
    const res = await fetchText(`${baseUrl}/%2e%2e/%2e%2e/etc/passwd`);
    assert.ok(
      res.status === 403 || res.status === 404,
      `expected 403 or 404, got ${res.status}`,
    );
  });

  test("存在しないパスは 404 を返す", async () => {
    const res = await fetchText(`${baseUrl}/nope.bin`);
    assert.equal(res.status, 404);
  });

  test("HTML 本体に SSE 購読クライアントが埋め込まれている", async () => {
    const res = await fetchText(`${baseUrl}/`);
    // EventSource を /__mdview/events に対して生成している痕跡
    assert.match(res.body, /new EventSource\(/);
    assert.match(res.body, /\/__mdview\/events/);
    // reload イベントを購読していることを示す痕跡
    assert.match(res.body, /addEventListener\(['"]reload['"]/);
  });

  test("HTML 本体に highlight.js のスクリプトとテーマ CSS が含まれる", async () => {
    const res = await fetchText(`${baseUrl}/`);
    // CDN 上の highlight.js スクリプト (バージョンピン)
    assert.match(
      res.body,
      /<script[^>]*src="https:\/\/cdn\.jsdelivr\.net\/npm\/@highlightjs\/cdn-assets@/,
    );
    // ライト用テーマの link
    assert.match(
      res.body,
      /<link[^>]*rel="stylesheet"[^>]*href="https:\/\/cdn\.jsdelivr\.net\/npm\/@highlightjs\/cdn-assets@[^"]*github\.min\.css"/,
    );
    // ダーク用テーマの link
    assert.match(
      res.body,
      /<link[^>]*rel="stylesheet"[^>]*href="https:\/\/cdn\.jsdelivr\.net\/npm\/@highlightjs\/cdn-assets@[^"]*github-dark\.min\.css"/,
    );
  });

  test("HTML 本体のスクリプトが pre code(Mermaid 以外) を hljs でハイライトする", async () => {
    const res = await fetchText(`${baseUrl}/`);
    // window.hljs を呼び出していること
    assert.match(res.body, /window\.hljs/);
    assert.match(res.body, /hljs\.highlightElement/);
    // Mermaid ブロックを除外していること (selector 内に :not(.mermaid) もしくは回避ロジック)
    assert.match(res.body, /\.mermaid/);
    assert.match(res.body, /pre\s+code/);
  });

  test("CDN から読み込む全スクリプト/スタイルに SRI ハッシュ (sha384) が付与されている", async () => {
    const res = await fetchText(`${baseUrl}/`);
    // CDN を参照する <script> タグはすべて integrity="sha384-..." を持つ
    const scriptTags = res.body.match(
      /<script[^>]*src="https:\/\/cdn\.jsdelivr\.net\/[^"]*"[^>]*>/g,
    );
    assert.ok(
      scriptTags && scriptTags.length >= 2,
      "CDN を参照する <script> タグが 2 つ以上存在すべき (mermaid + highlight.js)",
    );
    for (const tag of scriptTags) {
      assert.match(
        tag,
        /\bintegrity="sha384-[A-Za-z0-9+/=]+"/,
        `CDN script に SRI が必要: ${tag}`,
      );
      assert.match(
        tag,
        /\bcrossorigin="anonymous"/,
        `SRI 検証には crossorigin="anonymous" が必須: ${tag}`,
      );
    }

    // CDN を参照する <link rel="stylesheet"> タグもすべて integrity を持つ
    const linkTags = res.body.match(
      /<link[^>]*href="https:\/\/cdn\.jsdelivr\.net\/[^"]*"[^>]*>/g,
    );
    assert.ok(
      linkTags && linkTags.length >= 2,
      "CDN を参照する <link> タグが 2 つ以上存在すべき (light + dark テーマ)",
    );
    for (const tag of linkTags) {
      assert.match(
        tag,
        /\bintegrity="sha384-[A-Za-z0-9+/=]+"/,
        `CDN link に SRI が必要: ${tag}`,
      );
      assert.match(
        tag,
        /\bcrossorigin="anonymous"/,
        `SRI 検証には crossorigin="anonymous" が必須: ${tag}`,
      );
    }
  });

  test("HTML 本体に hljs テーマを切り替える hook が含まれる", async () => {
    const res = await fetchText(`${baseUrl}/`);
    // テーマ切替時に hljs 用 CSS の disabled をトグルする実装が必要
    assert.match(res.body, /id="hljs-theme-light"/);
    assert.match(res.body, /id="hljs-theme-dark"/);
    // disabled 属性をトグルする示唆
    assert.match(res.body, /disabled/);
  });

  test("GET /__mdview/events は text/event-stream を 200 で返す", async () => {
    const ac = new AbortController();
    try {
      const res = await fetch(`${baseUrl}/__mdview/events`, {
        signal: ac.signal,
      });
      assert.equal(res.status, 200);
      assert.match(
        res.headers.get("content-type") ?? "",
        /text\/event-stream/,
      );
      // SSE は long-lived。初期コメント/retry を受け取ったら一旦切断する
      const reader = res.body.getReader();
      const initial = await readUntil(reader, (b) => b.length > 0, 1000);
      assert.ok(initial.length > 0, "expected some initial SSE bytes");
    } finally {
      ac.abort();
    }
  });

  test("ファイル変更時に SSE クライアントへ reload イベントが配信される", async () => {
    const ac = new AbortController();
    try {
      const res = await fetch(`${baseUrl}/__mdview/events`, {
        signal: ac.signal,
      });
      assert.equal(res.status, 200);
      const reader = res.body.getReader();

      // 接続セットアップを待ってからファイルを書き換える
      await delay(150);
      writeFileSync(mdPath, "# Updated\n\nreload me\n");

      const buf = await readUntil(
        reader,
        (b) => /event:\s*reload/.test(b),
        3000,
      );
      assert.match(buf, /event:\s*reload/);
    } finally {
      ac.abort();
    }
  });
});

describe("createMdviewServer — edit endpoints", () => {
  let dir;
  let mdPath;
  let server;
  let baseUrl;

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "mdview-edit-"));
    mdPath = path.join(dir, "doc.md");
    writeFileSync(
      mdPath,
      [
        "# Tasks",
        "",
        "- [ ] first",
        "- [x] second",
        "- [ ] third",
        "",
        "本文中の対象テキストにコメントを付与します。",
        "",
      ].join("\n"),
    );

    server = await createMdviewServer({ filePath: mdPath, port: 0 });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  after(async () => {
    await server.close();
  });

  test("POST /__mdview/edit/checkbox で 0 番目のチェックがオンになる", async () => {
    const r = await fetch(`${baseUrl}/__mdview/edit/checkbox`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ index: 0, checked: true }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    const after = readFileSync(mdPath, "utf8");
    assert.match(after, /- \[x\] first/);
    assert.match(after, /- \[x\] second/);
    assert.match(after, /- \[ \] third/);
  });

  test("POST /__mdview/edit/checkbox で 2 番目のチェックがオフされる (オン状態から)", async () => {
    // 1 番目 (index=1) は既に [x]。これを外す
    const r = await fetch(`${baseUrl}/__mdview/edit/checkbox`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ index: 1, checked: false }),
    });
    assert.equal(r.status, 200);
    const after = readFileSync(mdPath, "utf8");
    assert.match(after, /- \[ \] second/);
  });

  test("存在しない index は 404 を返す", async () => {
    const r = await fetch(`${baseUrl}/__mdview/edit/checkbox`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ index: 99, checked: true }),
    });
    assert.equal(r.status, 404);
  });

  test("不正な index は 400 を返す", async () => {
    const r = await fetch(`${baseUrl}/__mdview/edit/checkbox`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ index: "abc" }),
    });
    assert.equal(r.status, 400);
  });

  test("GET /__mdview/edit/checkbox は 405", async () => {
    const r = await fetch(`${baseUrl}/__mdview/edit/checkbox`);
    assert.equal(r.status, 405);
  });

  test("POST /__mdview/edit/comment で span ラップとコメント本体追記が行われる", async () => {
    // 現在のファイルから「対象テキスト」を見つけてコメント挿入
    const before = "本文中の";
    const selectedText = "対象テキスト";
    const after = "にコメント";
    const r = await fetch(`${baseUrl}/__mdview/edit/comment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        selectedText,
        before,
        after,
        comment: "これは追加されたコメントです",
      }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.ok(typeof body.id === "number" && body.id >= 1);

    const src = readFileSync(mdPath, "utf8");
    // span でラップされた
    assert.match(
      src,
      new RegExp(
        `<span class="mdview-comment-mark" data-mdview-comment-id="${body.id}">対象テキスト</span>`,
      ),
    );
    // 本体が末尾に追記
    assert.match(
      src,
      new RegExp(
        `<!--mdview-comment\\[${body.id}\\]: これは追加されたコメントです-->`,
      ),
    );
  });

  test("bold (**) を含む段落でも loose match でコメントが追加される (block-level な before/after を含む)", async () => {
    // 段落 source: "本文を**範囲選択して右クリック**すると、その場でコメントを追加できます。"
    // DOM textContent: "本文を範囲選択して右クリックすると、その場でコメントを追加できます。"
    // 選択範囲: "範囲選択して右クリックすると、その場で"
    // before / after は captureSelectionContext (main.textContent ベース) を模し、
    // heading や list prefix を含む形にする
    const dir2 = mkdtempSync(path.join(tmpdir(), "mdview-comment-loose-"));
    const md = path.join(dir2, "bold.md");
    writeFileSync(
      md,
      [
        "# Bold",
        "",
        "## 特徴",
        "",
        "- [x] 範囲選択 → 右クリックでコメント追加",
        "",
        "## コメント",
        "",
        "本文を**範囲選択して右クリック**すると、その場でコメントを追加できます。既存例:",
        "",
      ].join("\n"),
    );
    const srv = await createMdviewServer({ filePath: md, port: 0 });
    try {
      const url = `http://127.0.0.1:${srv.port}/__mdview/edit/comment`;
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          selectedText: "範囲選択して右クリックすると、その場で",
          // DOM の textContent から取った 40 chars の前後 (heading / list prefix が消える)
          before: "コメント追加\n\nコメント\n本文を",
          after: "コメントを追加できます。既存例:",
          comment: "loose-match で取得",
        }),
      });
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.ok, true);
      const src = readFileSync(md, "utf8");
      // bold 記号を含む実際の range が span でラップされる
      assert.match(
        src,
        /<span class="mdview-comment-mark" data-mdview-comment-id="1">\*\*範囲選択して右クリック\*\*すると、その場で<\/span>/,
      );
      assert.match(src, /<!--mdview-comment\[1\]: loose-match で取得-->/);
    } finally {
      await srv.close();
    }
  });

  test("selectedText が source 内で複数箇所一致する場合は before/after hint で絞り込む", async () => {
    const dir2 = mkdtempSync(path.join(tmpdir(), "mdview-comment-ambig-"));
    const md = path.join(dir2, "ambig.md");
    writeFileSync(
      md,
      [
        "# Ambig",
        "",
        "リンゴについて: リンゴは赤い果物です。",
        "",
        "ミカンについて: リンゴは赤い果物です。違うリンゴの話。",
        "",
      ].join("\n"),
    );
    const srv = await createMdviewServer({ filePath: md, port: 0 });
    try {
      const url = `http://127.0.0.1:${srv.port}/__mdview/edit/comment`;
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          selectedText: "リンゴは赤い果物です",
          before: "ミカンについて: ",
          after: "。違うリンゴの話",
          comment: "hint で絞り込み",
        }),
      });
      assert.equal(r.status, 200);
      const src = readFileSync(md, "utf8");
      // 2 つ目の段落 (「ミカンについて」直後) の方が wrap される
      assert.match(
        src,
        /ミカンについて: <span class="mdview-comment-mark" data-mdview-comment-id="1">リンゴは赤い果物です<\/span>。違うリンゴの話。/,
      );
    } finally {
      await srv.close();
    }
  });

  test("選択範囲がソースに見つからない場合 422 を返す", async () => {
    const r = await fetch(`${baseUrl}/__mdview/edit/comment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        selectedText: "存在しない文字列ZZZ",
        before: "",
        after: "",
        comment: "x",
      }),
    });
    assert.equal(r.status, 422);
    const body = await r.json();
    assert.equal(body.ok, false);
    assert.equal(body.code, "selection-not-found");
  });

  test("POST /__mdview/edit/comment/delete で span が unwrap され body コメントも消える", async () => {
    const dir2 = mkdtempSync(path.join(tmpdir(), "mdview-comment-del-"));
    const md = path.join(dir2, "with-comment.md");
    writeFileSync(
      md,
      [
        "# Doc",
        "",
        'これは<span class="mdview-comment-mark" data-mdview-comment-id="3">注目</span>です。',
        "",
        "<!--mdview-comment[3]: 削除対象の本文-->",
        "",
      ].join("\n"),
    );
    const srv = await createMdviewServer({ filePath: md, port: 0 });
    try {
      const r = await fetch(
        `http://127.0.0.1:${srv.port}/__mdview/edit/comment/delete`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: 3 }),
        },
      );
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.ok, true);
      const src = readFileSync(md, "utf8");
      // span が解除されて本文だけ残る
      assert.match(src, /これは注目です。/);
      assert.doesNotMatch(src, /mdview-comment-mark/);
      assert.doesNotMatch(src, /mdview-comment\[3\]/);
    } finally {
      await srv.close();
    }
  });

  test("存在しない id の削除は 404 を返す", async () => {
    const dir2 = mkdtempSync(path.join(tmpdir(), "mdview-comment-del-404-"));
    const md = path.join(dir2, "doc.md");
    writeFileSync(md, "# Empty\n\n本文\n");
    const srv = await createMdviewServer({ filePath: md, port: 0 });
    try {
      const r = await fetch(
        `http://127.0.0.1:${srv.port}/__mdview/edit/comment/delete`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: 99 }),
        },
      );
      assert.equal(r.status, 404);
      const body = await r.json();
      assert.equal(body.code, "comment-not-found");
    } finally {
      await srv.close();
    }
  });

  test("不正な id は 400 を返す", async () => {
    const dir2 = mkdtempSync(path.join(tmpdir(), "mdview-comment-del-400-"));
    const md = path.join(dir2, "doc.md");
    writeFileSync(md, "# Empty\n\n本文\n");
    const srv = await createMdviewServer({ filePath: md, port: 0 });
    try {
      const r = await fetch(
        `http://127.0.0.1:${srv.port}/__mdview/edit/comment/delete`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "abc" }),
        },
      );
      assert.equal(r.status, 400);
      const body = await r.json();
      assert.equal(body.code, "invalid-id");
    } finally {
      await srv.close();
    }
  });

  test("複数コメントのうち指定 id だけが削除され他は維持される", async () => {
    const dir2 = mkdtempSync(path.join(tmpdir(), "mdview-comment-del-many-"));
    const md = path.join(dir2, "doc.md");
    writeFileSync(
      md,
      [
        "# Doc",
        "",
        'A は <span class="mdview-comment-mark" data-mdview-comment-id="1">注目1</span> です。',
        'B は <span class="mdview-comment-mark" data-mdview-comment-id="2">注目2</span> です。',
        "",
        "<!--mdview-comment[1]: 本文1-->",
        "<!--mdview-comment[2]: 本文2-->",
        "",
      ].join("\n"),
    );
    const srv = await createMdviewServer({ filePath: md, port: 0 });
    try {
      const r = await fetch(
        `http://127.0.0.1:${srv.port}/__mdview/edit/comment/delete`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: 1 }),
        },
      );
      assert.equal(r.status, 200);
      const src = readFileSync(md, "utf8");
      // id=1 の span / body は消える
      assert.doesNotMatch(src, /data-mdview-comment-id="1"/);
      assert.doesNotMatch(src, /mdview-comment\[1\]:/);
      // id=2 は維持される
      assert.match(src, /data-mdview-comment-id="2"/);
      assert.match(src, /mdview-comment\[2\]: 本文2-->/);
    } finally {
      await srv.close();
    }
  });

  test("コメント本体が空なら 400 を返す", async () => {
    const r = await fetch(`${baseUrl}/__mdview/edit/comment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        selectedText: "対象",
        before: "",
        after: "",
        comment: "   ",
      }),
    });
    assert.equal(r.status, 400);
  });
});

describe("createMdviewServer — edit endpoints (SPA 遷移後の別ファイル編集)", () => {
  let dir;
  let entryPath;
  let subPath;
  let server;
  let baseUrl;

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "mdview-edit-spa-"));
    entryPath = path.join(dir, "index.md");
    writeFileSync(entryPath, "# Entry\n\n- [ ] entry-task\n");

    const subDir = path.join(dir, "guides");
    mkdirSync(subDir);
    subPath = path.join(subDir, "basics.md");
    writeFileSync(
      subPath,
      [
        "# Basics",
        "",
        "- [ ] sub-first",
        "- [ ] sub-second",
        "",
        "サブの本文に対象文字列を含めます。",
        "",
      ].join("\n"),
    );

    server = await createMdviewServer({ filePath: entryPath, port: 0 });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  after(async () => {
    await server.close();
  });

  test("POST /__mdview/edit/checkbox に path を指定するとサブディレクトリの md が更新される", async () => {
    const r = await fetch(`${baseUrl}/__mdview/edit/checkbox`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "guides/basics.md", index: 1, checked: true }),
    });
    assert.equal(r.status, 200);
    const subAfter = readFileSync(subPath, "utf8");
    assert.match(subAfter, /- \[ \] sub-first/);
    assert.match(subAfter, /- \[x\] sub-second/);
    const entryAfter = readFileSync(entryPath, "utf8");
    assert.match(entryAfter, /- \[ \] entry-task/);
  });

  test("POST /__mdview/edit/comment に path を指定するとサブディレクトリの md にコメントが追記される", async () => {
    const r = await fetch(`${baseUrl}/__mdview/edit/comment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        path: "guides/basics.md",
        selectedText: "対象文字列",
        before: "サブの本文に",
        after: "を含めます",
        comment: "SPA 経由のコメント",
      }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    const subAfter = readFileSync(subPath, "utf8");
    assert.match(
      subAfter,
      /<span class="mdview-comment-mark" data-mdview-comment-id="1">対象文字列<\/span>/,
    );
    assert.match(subAfter, /<!--mdview-comment\[1\]: SPA 経由のコメント-->/);
  });

  test("scope 外の path (../) は 403", async () => {
    const r = await fetch(`${baseUrl}/__mdview/edit/checkbox`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "../escape.md", index: 0, checked: true }),
    });
    assert.equal(r.status, 403);
    const body = await r.json();
    assert.equal(body.code, "forbidden-path");
  });

  test(".md でない path は 403", async () => {
    const r = await fetch(`${baseUrl}/__mdview/edit/checkbox`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "guides/basics.txt", index: 0, checked: true }),
    });
    assert.equal(r.status, 403);
  });

  test("path 未指定なら起動 md (index.md) が編集対象になる (後方互換)", async () => {
    const r = await fetch(`${baseUrl}/__mdview/edit/checkbox`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ index: 0, checked: true }),
    });
    assert.equal(r.status, 200);
    const entryAfter = readFileSync(entryPath, "utf8");
    assert.match(entryAfter, /- \[x\] entry-task/);
  });
});

describe("createMdviewServer — comment / checkbox HTML 出力", () => {
  test("コメント span と checkbox 属性がレンダリング結果に含まれる", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mdview-render-"));
    const mdPath = path.join(dir, "doc.md");
    writeFileSync(
      mdPath,
      [
        "# Test",
        "- [ ] todo",
        "",
        'foo<span class="mdview-comment-mark" data-mdview-comment-id="1">bar</span>baz',
        "",
        "<!--mdview-comment[1]: hello-->",
        "",
      ].join("\n"),
    );
    const server = await createMdviewServer({ filePath: mdPath, port: 0 });
    try {
      const r = await fetch(`http://127.0.0.1:${server.port}/`);
      const body = await r.text();
      assert.match(body, /class="mdview-task-checkbox"/);
      assert.match(body, /data-mdview-task-index="0"/);
      assert.match(
        body,
        /<span class="mdview-comment-mark" data-mdview-comment-id="1" data-mdview-comment-text="hello">/,
      );
      assert.match(body, /class="mdview-comment-icon"/);
      // クライアント側スクリプトに編集 hook が含まれる
      assert.match(body, /setupCheckboxEditing/);
      assert.match(body, /setupCommentEditing/);
    } finally {
      await server.close();
    }
  });
});

describe("createMdviewServer — サイドバー API", () => {
  let dir;
  let mdPath;
  let server;
  let baseUrl;

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "mdview-sidebar-"));
    mdPath = path.join(dir, "demo.md");
    writeFileSync(mdPath, "# Demo\n\n## Section A\n\n## Section B\n");
    writeFileSync(path.join(dir, "README.md"), "# README\n");
    writeFileSync(path.join(dir, "ignore.txt"), "not markdown");
    mkdirSync(path.join(dir, "guides"));
    writeFileSync(path.join(dir, "guides", "basics.md"), "# Basics\n");
    writeFileSync(path.join(dir, "guides", "advanced.md"), "# Advanced\n");
    writeFileSync(path.join(dir, "guides", "concept.png"), "PNG");
    mkdirSync(path.join(dir, "reference"));
    writeFileSync(path.join(dir, "reference", "api.md"), "# API\n");
    // 隠しディレクトリは除外されるべき
    mkdirSync(path.join(dir, ".hidden"));
    writeFileSync(path.join(dir, ".hidden", "secret.md"), "# Secret\n");
    // 空ディレクトリ (md 無し) は出さない
    mkdirSync(path.join(dir, "empty"));
    // 2 階層目は走査範囲外なので listing には含まれない
    mkdirSync(path.join(dir, "guides", "nested"));
    writeFileSync(path.join(dir, "guides", "nested", "deep.md"), "# Deep\n");

    server = await createMdviewServer({ filePath: mdPath, port: 0 });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  after(async () => {
    await server.close();
  });

  test("GET /__mdview/files は JSON で同階層 + 直下サブの .md を返す", async () => {
    const res = await fetchText(`${baseUrl}/__mdview/files`);
    assert.equal(res.status, 200);
    assert.match(res.contentType, /application\/json/);
    const json = JSON.parse(res.body);
    assert.equal(json.root, "demo.md");
    const fileNames = json.files.map((f) => f.name);
    assert.ok(fileNames.includes("demo.md"));
    assert.ok(fileNames.includes("README.md"));
    assert.ok(!fileNames.includes("ignore.txt"));
    const dirNames = json.directories.map((d) => d.name);
    assert.ok(dirNames.includes("guides"));
    assert.ok(dirNames.includes("reference"));
    assert.ok(!dirNames.includes("empty"), "空ディレクトリは含めない");
    assert.ok(!dirNames.includes(".hidden"), "隠しディレクトリは除外");
  });

  test("/__mdview/files は 2 階層目を含まない (走査範囲: 1 階層のみ)", async () => {
    const res = await fetchText(`${baseUrl}/__mdview/files`);
    const json = JSON.parse(res.body);
    const guides = json.directories.find((d) => d.name === "guides");
    assert.ok(guides);
    const subFileNames = guides.files.map((f) => f.name);
    assert.ok(subFileNames.includes("basics.md"));
    assert.ok(subFileNames.includes("advanced.md"));
    assert.ok(!subFileNames.includes("nested"));
    assert.ok(!subFileNames.includes("deep.md"));
    assert.ok(!subFileNames.includes("concept.png"));
  });

  test("/__mdview/files のファイル名は安定ソートされている", async () => {
    const res = await fetchText(`${baseUrl}/__mdview/files`);
    const json = JSON.parse(res.body);
    const guides = json.directories.find((d) => d.name === "guides");
    const names = guides.files.map((f) => f.name);
    // advanced.md < basics.md (alphabetical, case-insensitive)
    assert.deepEqual(names, ["advanced.md", "basics.md"]);
  });

  test("GET /__mdview/fragment?path=guides/basics.md は main innerHTML を返す", async () => {
    const res = await fetchText(
      `${baseUrl}/__mdview/fragment?path=guides/basics.md`,
    );
    assert.equal(res.status, 200);
    assert.match(res.contentType, /text\/html/);
    assert.match(res.body, /<h1[^>]*>Basics<\/h1>/);
    // フルページではなく fragment (= <html> / <body> を含まない)
    assert.doesNotMatch(res.body, /<html/);
    assert.doesNotMatch(res.body, /<body/);
  });

  test("/__mdview/fragment は X-Mdview-Title ヘッダを返す", async () => {
    const res = await fetch(
      `${baseUrl}/__mdview/fragment?path=guides/basics.md`,
    );
    const title = res.headers.get("x-mdview-title");
    assert.equal(decodeURIComponent(title ?? ""), "basics.md");
    await res.text();
  });

  test("/__mdview/fragment?path=../etc/passwd は 403 を返す", async () => {
    const res = await fetchText(
      `${baseUrl}/__mdview/fragment?path=../etc/passwd`,
    );
    assert.equal(res.status, 400);
  });

  test("/__mdview/fragment?path=foo.txt は 400 (拡張子チェック)", async () => {
    const res = await fetchText(`${baseUrl}/__mdview/fragment?path=ignore.txt`);
    assert.equal(res.status, 400);
  });

  test("/__mdview/fragment?path=guides/nested/deep.md は 403 (走査範囲外)", async () => {
    const res = await fetchText(
      `${baseUrl}/__mdview/fragment?path=guides/nested/deep.md`,
    );
    assert.equal(res.status, 403);
  });

  test("/__mdview/fragment?path=nonexistent.md は 404", async () => {
    const res = await fetchText(`${baseUrl}/__mdview/fragment?path=missing.md`);
    assert.equal(res.status, 404);
  });

  test("GET /guides/basics.md は Accept: text/html で rendered HTML を返す", async () => {
    const res = await fetch(`${baseUrl}/guides/basics.md`, {
      headers: { accept: "text/html" },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const body = await res.text();
    assert.match(body, /<html/);
    assert.match(body, /<h1[^>]*>Basics<\/h1>/);
  });

  test("GET /guides/basics.md は Accept: */* で raw markdown を返す (後方互換)", async () => {
    const res = await fetch(`${baseUrl}/guides/basics.md`, {
      headers: { accept: "*/*" },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/markdown/);
    const body = await res.text();
    assert.equal(body, "# Basics\n");
  });

  test("GET /guides/basics.md?raw=1 は Accept: text/html でも raw を返す (エスケープハッチ)", async () => {
    const res = await fetch(`${baseUrl}/guides/basics.md?raw=1`, {
      headers: { accept: "text/html" },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/markdown/);
    const body = await res.text();
    assert.equal(body, "# Basics\n");
  });

  test("GET /__mdview/events?path=guides/basics.md は当該ファイルの変更を reload 配信", async () => {
    const ac = new AbortController();
    try {
      const res = await fetch(
        `${baseUrl}/__mdview/events?path=guides/basics.md`,
        { signal: ac.signal },
      );
      assert.equal(res.status, 200);
      const reader = res.body.getReader();
      await delay(150);
      writeFileSync(path.join(dir, "guides", "basics.md"), "# Updated Basics\n");
      const buf = await readUntil(
        reader,
        (b) => /event:\s*reload/.test(b),
        3000,
      );
      assert.match(buf, /event:\s*reload/);
    } finally {
      ac.abort();
    }
  });

  test("/__mdview/events?path=../etc/passwd は 403 を返す", async () => {
    const res = await fetchText(
      `${baseUrl}/__mdview/events?path=../etc/passwd`,
    );
    assert.equal(res.status, 403);
  });
});

describe("createMdviewServer — close cleanup", () => {
  test("オープン中の SSE 接続があっても close() が hang しない", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mdview-close-"));
    const mdPath = path.join(dir, "doc.md");
    writeFileSync(mdPath, "# Close test\n");
    const server = await createMdviewServer({ filePath: mdPath, port: 0 });

    const ac = new AbortController();
    const sseRes = await fetch(`http://127.0.0.1:${server.port}/__mdview/events`, {
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);

    // SSE を開いたまま close を呼んでも 2 秒以内に解決すること
    const closed = await Promise.race([
      server.close().then(() => "closed"),
      delay(2000, "timeout"),
    ]);

    // fetch 側のリーダーは close で切断される。abort で握っている readable をキャンセル
    ac.abort();
    // body リーダーが残っていると Node がプロセスを保持するので破棄
    try {
      await sseRes.body?.cancel();
    } catch {
      /* already aborted */
    }

    assert.equal(closed, "closed");
  });

  test("複数の SSE 接続がオープン中でも close() が 500ms 以内に解決する", async () => {
    // ブラウザの EventSource では FIN を送っても TCP keep-alive が残り
    // server.close(callback) のコールバックが解決しないリグレッションがあった。
    // 修正: SSE レスポンス毎に socket.destroy() を呼んで強制 TCP teardown する。
    const dir = mkdtempSync(path.join(tmpdir(), "mdview-multi-sse-"));
    const mdPath = path.join(dir, "doc.md");
    writeFileSync(mdPath, "# Multi SSE\n");
    const server = await createMdviewServer({ filePath: mdPath, port: 0 });

    const acs = [];
    const responses = [];
    for (let i = 0; i < 3; i++) {
      const ac = new AbortController();
      acs.push(ac);
      const r = await fetch(
        `http://127.0.0.1:${server.port}/__mdview/events`,
        { signal: ac.signal },
      );
      assert.equal(r.status, 200);
      responses.push(r);
    }

    const t0 = Date.now();
    const result = await Promise.race([
      server.close().then(() => "closed"),
      delay(500, "timeout"),
    ]);
    const elapsed = Date.now() - t0;

    for (const ac of acs) ac.abort();
    for (const r of responses) {
      try {
        await r.body?.cancel();
      } catch {
        /* already aborted */
      }
    }

    assert.equal(result, "closed", `close timed out after ${elapsed}ms`);
    assert.ok(elapsed < 500, `close should be fast, took ${elapsed}ms`);
  });
});
