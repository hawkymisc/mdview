import http from "node:http";
import { createReadStream, watch as fsWatch } from "node:fs";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { renderMarkdown } from "./render.js";
import { renderPage } from "./template.js";
import { isInScannedScope, normalizeMdPath } from "./paths.js";

const SSE_PATH = "/__mdview/events";
const EDIT_CHECKBOX_PATH = "/__mdview/edit/checkbox";
const EDIT_COMMENT_PATH = "/__mdview/edit/comment";
const EDIT_COMMENT_DELETE_PATH = "/__mdview/edit/comment/delete";
const FILES_PATH = "/__mdview/files";
const FRAGMENT_PATH = "/__mdview/fragment";
const WATCH_DEBOUNCE_MS = 75;
const SSE_KEEPALIVE_MS = 25_000;
const MAX_EDIT_BODY_BYTES = 64 * 1024;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
};

function mimeFor(file) {
  return MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    ...headers,
  });
  res.end(body);
}

function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj), {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
}

function safeResolve(rootDir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  const joined = path.join(rootDir, decoded);
  const normalized = path.resolve(joined);
  const rootResolved = path.resolve(rootDir);
  if (
    normalized !== rootResolved &&
    !normalized.startsWith(rootResolved + path.sep)
  ) {
    return null;
  }
  return normalized;
}

function wantsHtml(req) {
  const accept = String(req.headers["accept"] ?? "");
  return accept.includes("text/html");
}

async function renderMarkdownFile(filePath, sourcePath) {
  const raw = await readFile(filePath, "utf8");
  const body = renderMarkdown(raw);
  return renderPage({
    title: path.basename(filePath),
    bodyHtml: body,
    sourcePath: sourcePath ?? filePath,
  });
}

async function serveRenderedMarkdown(res, filePath) {
  const html = await renderMarkdownFile(filePath);
  send(res, 200, html, { "content-type": "text/html; charset=utf-8" });
}

async function serveRawMarkdown(res, filePath) {
  const raw = await readFile(filePath, "utf8");
  send(res, 200, raw, { "content-type": "text/markdown; charset=utf-8" });
}

async function serveFragment(res, filePath) {
  const raw = await readFile(filePath, "utf8");
  const body = renderMarkdown(raw);
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "x-mdview-title": encodeURIComponent(path.basename(filePath)),
    "cache-control": "no-store",
  });
  res.end(body);
}

async function serveStatic(res, filePath) {
  const info = await stat(filePath);
  if (info.isDirectory()) {
    send(res, 404, "not found");
    return;
  }
  res.writeHead(200, {
    "content-type": mimeFor(filePath),
    "content-length": info.size,
  });
  createReadStream(filePath).pipe(res);
}

async function listMarkdownTree(rootDir) {
  const entries = await readdir(rootDir, { withFileTypes: true });
  const files = [];
  const directories = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      files.push({ name: entry.name, path: entry.name });
    } else if (entry.isDirectory()) {
      const subPath = path.join(rootDir, entry.name);
      let subEntries;
      try {
        subEntries = await readdir(subPath, { withFileTypes: true });
      } catch {
        continue;
      }
      const subFiles = [];
      for (const sub of subEntries) {
        if (sub.name.startsWith(".")) continue;
        if (sub.isFile() && sub.name.toLowerCase().endsWith(".md")) {
          subFiles.push({
            name: sub.name,
            path: `${entry.name}/${sub.name}`,
          });
        }
      }
      if (subFiles.length > 0) {
        const collator = new Intl.Collator(undefined, {
          sensitivity: "base",
          numeric: true,
        });
        subFiles.sort((a, b) => collator.compare(a.name, b.name));
        directories.push({ name: entry.name, files: subFiles });
      }
    }
  }
  const collator = new Intl.Collator(undefined, {
    sensitivity: "base",
    numeric: true,
  });
  files.sort((a, b) => collator.compare(a.name, b.name));
  directories.sort((a, b) => collator.compare(a.name, b.name));
  return { files, directories };
}

function startTargetWatcher(rootDir, relPath, onChange) {
  // SSE 接続単位の watcher。relPath は rootDir からの相対 (深さ 0 or 1)。
  const target = path.join(rootDir, relPath);
  const dirToWatch = path.dirname(target);
  const baseName = path.basename(target);
  let timer = null;
  const fire = () => {
    timer = null;
    onChange();
  };
  let watcher;
  try {
    watcher = fsWatch(dirToWatch, { persistent: false }, (_event, filename) => {
      if (!filename || filename !== baseName) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(fire, WATCH_DEBOUNCE_MS);
    });
  } catch (err) {
    console.warn(`mdview: file watcher disabled (${err.message})`);
    return { close: () => {} };
  }
  watcher.on("error", (err) => {
    console.warn(`mdview: watcher error: ${err.message}`);
  });
  return {
    close: () => {
      if (timer) clearTimeout(timer);
      try {
        watcher.close();
      } catch {
        /* already closed */
      }
    },
  };
}

function attachSseClient(res, clients, perConnectionWatcher) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "connection": "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write("retry: 3000\n");
  res.write(": connected\n\n");
  clients.add(res);
  res.on("close", () => {
    clients.delete(res);
    if (perConnectionWatcher) {
      try {
        perConnectionWatcher.close();
      } catch {
        /* ignore */
      }
    }
  });
}

function broadcastReloadTo(res) {
  const frame = `event: reload\ndata: {"ts":${Date.now()}}\n\n`;
  try {
    res.write(frame);
  } catch {
    /* dropped */
  }
}

function broadcastReload(clients) {
  const frame = `event: reload\ndata: {"ts":${Date.now()}}\n\n`;
  for (const res of clients) {
    try {
      res.write(frame);
    } catch {
      clients.delete(res);
    }
  }
}

function startWatcher(rootDir, targetBase, onChange) {
  let timer = null;
  const fire = () => {
    timer = null;
    onChange();
  };
  let watcher;
  try {
    watcher = fsWatch(rootDir, { persistent: false }, (_event, filename) => {
      if (!filename || filename !== targetBase) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(fire, WATCH_DEBOUNCE_MS);
    });
  } catch (err) {
    console.warn(`mdview: file watcher disabled (${err.message})`);
    return { close: () => {} };
  }
  watcher.on("error", (err) => {
    console.warn(`mdview: watcher error: ${err.message}`);
  });
  return {
    close: () => {
      if (timer) clearTimeout(timer);
      try {
        watcher.close();
      } catch {
        /* already closed */
      }
    },
  };
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    let aborted = false;
    req.on("data", (c) => {
      if (aborted) return;
      total += c.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error("payload too large");
        err.code = "payload-too-large";
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (aborted) return;
      try {
        const buf = Buffer.concat(chunks);
        const txt = buf.toString("utf8");
        resolve(txt ? JSON.parse(txt) : {});
      } catch (e) {
        const err = new Error("invalid JSON");
        err.code = "invalid-json";
        err.cause = e;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

// edit endpoint の対象ファイルを解決する。body.path 未指定なら起動 md、
// 指定時は scope 内の .md にのみ許可する。
function resolveEditTarget(rootDir, absFile, rawPath) {
  if (rawPath === undefined || rawPath === null || rawPath === "") {
    return absFile;
  }
  if (typeof rawPath !== "string") return null;
  const normalized = normalizeMdPath(rawPath);
  if (!normalized) return null;
  if (!normalized.toLowerCase().endsWith(".md")) return null;
  if (!isInScannedScope(normalized)) return null;
  return safeResolve(rootDir, normalized);
}

// Markdown 内の N 番目のタスクリストチェックボックスを toggle する。
// `[ ]`, `[x]`, `[X]` のいずれもマッチさせ、checked パラメータに従って差し替える。
export async function applyCheckboxEdit(filePath, index, checked) {
  if (!Number.isInteger(index) || index < 0) {
    const e = new Error("invalid index");
    e.code = "invalid-index";
    throw e;
  }
  const raw = await readFile(filePath, "utf8");
  const re = /^([ \t]*[-*+][ \t]+\[)([ xX])(\])/gm;
  let i = 0;
  let changed = false;
  const updated = raw.replace(re, (m, p1, _p2, p3) => {
    const cur = i;
    i++;
    if (cur !== index) return m;
    changed = true;
    return `${p1}${checked ? "x" : " "}${p3}`;
  });
  if (!changed) {
    const e = new Error("checkbox not found");
    e.code = "checkbox-not-found";
    throw e;
  }
  await writeFile(filePath, updated, "utf8");
}

// 範囲選択された text を <span class="mdview-comment-mark" ...> でラップし、
// ファイル末尾に <!--mdview-comment[id]: body--> を追記する。
// before / after は DOM 上の前後コンテキストで、ソース内での一意特定に使う。

const REGEX_ESCAPE = /[.*+?^${}()|[\]\\]/g;
// inline markdown 記号 + 連続 whitespace (改行除く) を「source 上で任意挿入されているかも」と吸収するパターン。
// DOM の textContent では `**bold**` の `**` や `` `code` `` の `` ` `` が消えているため、
// 厳密マッチでは selection が source 上で見つからない。改行は段落跨ぎを防ぐため吸収しない。
const INLINE_FILLER = "[ \\t*_`~]*";

function escapeForRegex(s) {
  return s.replace(REGEX_ESCAPE, "\\$&");
}

// loose regex で search を試行し、一意マッチなら { start, end }、見つからなければ null、複数なら "ambiguous"
// allowEdgeFiller=true なら needle の先頭末尾にも INLINE_FILLER を許容する
// (selectedText 単独の locate に使う: source 上の bold 記号開始端も吸収するため)
function looseLocate(haystack, needle, allowEdgeFiller = false) {
  const chars = Array.from(needle);
  let pattern = chars.map(escapeForRegex).join(INLINE_FILLER);
  if (allowEdgeFiller) pattern = INLINE_FILLER + pattern + INLINE_FILLER;
  const re = new RegExp(pattern, "g");
  const matches = [];
  let m;
  while ((m = re.exec(haystack)) !== null) {
    matches.push({ index: m.index, length: m[0].length });
    if (matches.length > 1) break;
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) return "ambiguous";
  return { start: matches[0].index, end: matches[0].index + matches[0].length };
}

export async function applyCommentInsert(
  filePath,
  { selectedText, before = "", after = "", comment },
) {
  if (typeof selectedText !== "string" || selectedText.length === 0) {
    const e = new Error("selectedText required");
    e.code = "selected-text-required";
    throw e;
  }
  if (typeof comment !== "string" || comment.trim() === "") {
    const e = new Error("comment required");
    e.code = "comment-required";
    throw e;
  }
  const raw = await readFile(filePath, "utf8");
  const search = before + selectedText + after;
  let start;
  let end;
  const idx = raw.indexOf(search);
  if (idx >= 0) {
    const dup = raw.indexOf(search, idx + 1);
    if (dup >= 0) {
      const e = new Error("selection is ambiguous");
      e.code = "selection-ambiguous";
      throw e;
    }
    start = idx + before.length;
    end = start + selectedText.length;
  } else {
    // 厳密一致失敗時の loose 経路:
    // before/after は main.textContent ベースで block-level 構造 (heading prefix `## `,
    // list prefix `- [x] `, 段落間改行) を含むため、これらを吸収する一般化は困難。
    // 代わりに selectedText 単独で source を loose locate し、一意なら採用。
    // 複数候補の場合のみ before の「最後の改行以降の連続文字列」を hint として絞り込む。
    const located = looseLocate(raw, selectedText, true);
    if (located === null) {
      const e = new Error("selection not found in source");
      e.code = "selection-not-found";
      throw e;
    }
    if (located === "ambiguous") {
      const hintBefore = before.split(/\n/).pop() ?? "";
      const hintAfter = after.split(/\n/)[0] ?? "";
      if (!hintBefore && !hintAfter) {
        const e = new Error("selection is ambiguous");
        e.code = "selection-ambiguous";
        throw e;
      }
      const hinted = hintBefore + selectedText + hintAfter;
      const reloc = looseLocate(raw, hinted);
      if (reloc === null || reloc === "ambiguous") {
        const e = new Error("selection is ambiguous");
        e.code = "selection-ambiguous";
        throw e;
      }
      const inner = raw.slice(reloc.start, reloc.end);
      const innerLoc = looseLocate(inner, selectedText, true);
      if (innerLoc === null || innerLoc === "ambiguous") {
        const e = new Error("selection is ambiguous");
        e.code = "selection-ambiguous";
        throw e;
      }
      start = reloc.start + innerLoc.start;
      end = reloc.start + innerLoc.end;
    } else {
      start = located.start;
      end = located.end;
    }
  }
  const ids = [...raw.matchAll(/<!--\s*mdview-comment\[(\d+)\]:/g)].map((m) =>
    Number(m[1]),
  );
  const newId = (ids.length ? Math.max(...ids) : 0) + 1;
  const head = raw.slice(0, start);
  const middle = raw.slice(start, end);
  const tail = raw.slice(end);
  const wrapped = `<span class="mdview-comment-mark" data-mdview-comment-id="${newId}">${middle}</span>`;
  let next = head + wrapped + tail;
  if (!next.endsWith("\n")) next += "\n";
  // コメント本体内の `-->` は別文字に置換しないと HTML コメントが早期終了する
  // 改行は 1 行コメント前提で空白に正規化
  const safeBody = comment
    .replace(/-->/g, "—>")
    .replace(/[\r\n]+/g, " ")
    .trim();
  next += `<!--mdview-comment[${newId}]: ${safeBody}-->\n`;
  await writeFile(filePath, next, "utf8");
  return newId;
}

// 既存コメントを削除する。
// - <span class="mdview-comment-mark" data-mdview-comment-id="N">...</span> の中身だけ残す
// - <!--mdview-comment[N]: ...--> を削除 (前後の空白行は維持)
// 該当 id が存在しなければ "comment-not-found"
export async function applyCommentDelete(filePath, id) {
  if (!Number.isInteger(id) || id < 1) {
    const e = new Error("invalid id");
    e.code = "invalid-id";
    throw e;
  }
  const raw = await readFile(filePath, "utf8");
  const spanRe = new RegExp(
    `<span class="mdview-comment-mark" data-mdview-comment-id="${id}">([\\s\\S]*?)</span>`,
  );
  if (!spanRe.test(raw)) {
    const e = new Error("comment not found");
    e.code = "comment-not-found";
    throw e;
  }
  let next = raw.replace(spanRe, (_m, inner) => inner);
  // コメント本体 (`<!--mdview-comment[N]: body-->`) を行ごと削除する。
  // 前後の改行も一緒に除き、空行の連続が増えないようにする
  const bodyRe = new RegExp(
    `[ \\t]*<!--\\s*mdview-comment\\[${id}\\]:[\\s\\S]*?-->[ \\t]*\\r?\\n?`,
  );
  next = next.replace(bodyRe, "");
  await writeFile(filePath, next, "utf8");
}

export function createMdviewServer({ filePath, port = 0, host = "127.0.0.1" }) {
  const absFile = path.resolve(filePath);
  const rootDir = path.dirname(absFile);
  const targetBase = path.basename(absFile);

  const sseClients = new Set();
  // 起動 md (デフォルトクエリ無し SSE 用) の watcher。
  // クエリ ?path= 付き SSE は別途 per-connection watcher を持つ。
  const defaultWatcher = startWatcher(rootDir, targetBase, () =>
    broadcastReload(sseClients),
  );
  const keepAlive = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(": keepalive\n\n");
      } catch {
        sseClients.delete(res);
      }
    }
  }, SSE_KEEPALIVE_MS);
  keepAlive.unref?.();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
      const pathname = url.pathname;

      // ファイル一覧 API
      if (pathname === FILES_PATH) {
        const tree = await listMarkdownTree(rootDir);
        const body = JSON.stringify({
          root: targetBase,
          ...tree,
        });
        send(res, 200, body, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        return;
      }

      // フラグメント API (SPA 遷移用、main innerHTML のみ返す)
      if (pathname === FRAGMENT_PATH) {
        const rawPath = url.searchParams.get("path");
        const normalized = normalizeMdPath(rawPath);
        if (!normalized || !normalized.toLowerCase().endsWith(".md")) {
          send(res, 400, "invalid path");
          return;
        }
        if (!isInScannedScope(normalized)) {
          send(res, 403, "out of scope");
          return;
        }
        const resolved = safeResolve(rootDir, normalized);
        if (!resolved) {
          send(res, 403, "forbidden");
          return;
        }
        try {
          await serveFragment(res, resolved);
        } catch (err) {
          if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
            send(res, 404, "not found");
            return;
          }
          throw err;
        }
        return;
      }

      // SSE エンドポイント (クエリ path で per-connection watcher 切替)
      if (pathname === SSE_PATH) {
        const rawPath = url.searchParams.get("path");
        if (rawPath != null) {
          const normalized = normalizeMdPath(rawPath);
          if (
            !normalized ||
            !isInScannedScope(normalized) ||
            !safeResolve(rootDir, normalized)
          ) {
            send(res, 403, "forbidden");
            return;
          }
          const watcher = startTargetWatcher(rootDir, normalized, () =>
            broadcastReloadTo(res),
          );
          attachSseClient(res, sseClients, watcher);
          return;
        }
        attachSseClient(res, sseClients);
        return;
      }

      if (pathname === EDIT_CHECKBOX_PATH) {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, error: "method not allowed" });
          return;
        }
        try {
          const body = await readJsonBody(req, MAX_EDIT_BODY_BYTES);
          const target = resolveEditTarget(rootDir, absFile, body.path);
          if (!target) {
            sendJson(res, 403, {
              ok: false,
              error: "forbidden path",
              code: "forbidden-path",
            });
            return;
          }
          await applyCheckboxEdit(target, body.index, !!body.checked);
          sendJson(res, 200, { ok: true });
        } catch (e) {
          const status = e.code === "checkbox-not-found" ? 404 : 400;
          sendJson(res, status, {
            ok: false,
            error: e.message,
            code: e.code,
          });
        }
        return;
      }

      if (pathname === EDIT_COMMENT_PATH) {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, error: "method not allowed" });
          return;
        }
        try {
          const body = await readJsonBody(req, MAX_EDIT_BODY_BYTES);
          const target = resolveEditTarget(rootDir, absFile, body.path);
          if (!target) {
            sendJson(res, 403, {
              ok: false,
              error: "forbidden path",
              code: "forbidden-path",
            });
            return;
          }
          const id = await applyCommentInsert(target, body);
          sendJson(res, 200, { ok: true, id });
        } catch (e) {
          const status =
            e.code === "selection-not-found" || e.code === "selection-ambiguous"
              ? 422
              : 400;
          sendJson(res, status, {
            ok: false,
            error: e.message,
            code: e.code,
          });
        }
        return;
      }

      if (pathname === EDIT_COMMENT_DELETE_PATH) {
        if (req.method !== "POST") {
          sendJson(res, 405, { ok: false, error: "method not allowed" });
          return;
        }
        try {
          const body = await readJsonBody(req, MAX_EDIT_BODY_BYTES);
          const target = resolveEditTarget(rootDir, absFile, body.path);
          if (!target) {
            sendJson(res, 403, {
              ok: false,
              error: "forbidden path",
              code: "forbidden-path",
            });
            return;
          }
          await applyCommentDelete(target, Number(body.id));
          sendJson(res, 200, { ok: true });
        } catch (e) {
          const status = e.code === "comment-not-found" ? 404 : 400;
          sendJson(res, status, {
            ok: false,
            error: e.message,
            code: e.code,
          });
        }
        return;
      }

      // ルート: 起動 md をレンダリング
      if (pathname === "/" || pathname === "/index.html") {
        await serveRenderedMarkdown(res, absFile);
        return;
      }

      // /raw: 起動 md の生 markdown (後方互換)
      if (pathname === "/raw") {
        await serveRawMarkdown(res, absFile);
        return;
      }

      const resolved = safeResolve(rootDir, pathname);
      if (!resolved) {
        send(res, 403, "forbidden");
        return;
      }

      // .md 拡張子は Accept ヘッダ / ?raw=1 で分岐
      // - ?raw=1               → raw markdown (明示エスケープハッチ)
      // - Accept: text/html    → rendered HTML (ブラウザ直接アクセス想定)
      // - それ以外 (curl 等)   → raw markdown (後方互換)
      if (resolved.toLowerCase().endsWith(".md")) {
        try {
          const isRawForced = url.searchParams.get("raw") === "1";
          if (!isRawForced && wantsHtml(req)) {
            await serveRenderedMarkdown(res, resolved);
          } else {
            await serveRawMarkdown(res, resolved);
          }
          return;
        } catch (err) {
          if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
            send(res, 404, "not found");
            return;
          }
          throw err;
        }
      }

      try {
        await serveStatic(res, resolved);
      } catch (err) {
        if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
          send(res, 404, "not found");
          return;
        }
        throw err;
      }
    } catch (err) {
      console.error("mdview server error:", err);
      if (!res.headersSent) send(res, 500, "internal server error");
      else res.end();
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        host,
        url: `http://${host}:${addr.port}`,
        close: () =>
          new Promise((res) => {
            clearInterval(keepAlive);
            defaultWatcher.close();
            for (const sseRes of sseClients) {
              try {
                sseRes.end();
                sseRes.socket?.destroy();
              } catch {
                /* ignore */
              }
            }
            sseClients.clear();
            server.closeAllConnections?.();
            server.close(() => res());
          }),
      });
    });
  });
}
