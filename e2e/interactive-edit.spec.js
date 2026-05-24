import { test, expect } from "./fixtures/index.js";
import { readFileSync, writeFileSync } from "node:fs";

test.describe("インタラクティブ編集", () => {
  test("タスクリストの checkbox が編集可能 (disabled が外れている)", async ({
    page,
    mdview,
  }) => {
    writeFileSync(
      mdview.mdPath,
      ["# Tasks", "", "- [ ] todo1", "- [x] todo2", ""].join("\n"),
    );
    await page.goto(mdview.baseUrl);
    const cbs = page.locator("input.mdview-task-checkbox");
    await expect(cbs).toHaveCount(2);
    await expect(cbs.nth(0)).not.toBeDisabled();
    await expect(cbs.nth(1)).toBeChecked();
  });

  test("checkbox をクリックするとソースファイルが更新される", async ({
    page,
    mdview,
  }) => {
    writeFileSync(
      mdview.mdPath,
      ["# Tasks", "", "- [ ] todo1", "- [ ] todo2", ""].join("\n"),
    );
    await page.goto(mdview.baseUrl);
    const first = page.locator("input.mdview-task-checkbox").nth(0);
    await first.check();
    // POST 完了 (file write) を待つ
    await expect
      .poll(() => readFileSync(mdview.mdPath, "utf8"))
      .toMatch(/- \[x\] todo1/);
    const src = readFileSync(mdview.mdPath, "utf8");
    expect(src).toMatch(/- \[ \] todo2/);
  });

  test("既存コメントのマーカが表示され、tooltip 用属性が付与される", async ({
    page,
    mdview,
  }) => {
    writeFileSync(
      mdview.mdPath,
      [
        "# Comment",
        "",
        'これは<span class="mdview-comment-mark" data-mdview-comment-id="1">注目</span>です。',
        "",
        "<!--mdview-comment[1]: 注目すべき点はここです-->",
        "",
      ].join("\n"),
    );
    await page.goto(mdview.baseUrl);
    const mark = page.locator(".mdview-comment-mark");
    await expect(mark).toBeVisible();
    await expect(mark).toHaveAttribute(
      "data-mdview-comment-text",
      "注目すべき点はここです",
    );
    await expect(mark.locator(".mdview-comment-icon")).toBeVisible();
  });

  test("コメントマーカを右クリック → 削除確認 OK でコメントが消える", async ({
    page,
    mdview,
  }) => {
    writeFileSync(
      mdview.mdPath,
      [
        "# Doc",
        "",
        'これは<span class="mdview-comment-mark" data-mdview-comment-id="1">注目</span>です。',
        "",
        "<!--mdview-comment[1]: 削除対象-->",
        "",
      ].join("\n"),
    );
    await page.goto(mdview.baseUrl);
    const mark = page.locator(".mdview-comment-mark");
    await expect(mark).toBeVisible();

    // window.confirm を accept する handler を登録
    page.once("dialog", async (dialog) => {
      expect(dialog.type()).toBe("confirm");
      await dialog.accept();
    });

    await mark.click({ button: "right" });
    const markMenu = page.locator("#mdview-comment-mark-menu");
    await expect(markMenu).toBeVisible();
    await markMenu.locator("button[data-action='delete-comment']").click();

    // 削除後はサーバの reload 通知で再描画される。ソースが書き換わるのを待つ
    await expect
      .poll(() => readFileSync(mdview.mdPath, "utf8"))
      .not.toMatch(/mdview-comment-mark/);
    const src = readFileSync(mdview.mdPath, "utf8");
    expect(src).toMatch(/これは注目です。/);
    expect(src).not.toMatch(/mdview-comment\[1\]/);
  });

  test("削除確認 cancel を選ぶとコメントは残る", async ({ page, mdview }) => {
    writeFileSync(
      mdview.mdPath,
      [
        "# Doc",
        "",
        'これは<span class="mdview-comment-mark" data-mdview-comment-id="1">残す</span>です。',
        "",
        "<!--mdview-comment[1]: 残るはず-->",
        "",
      ].join("\n"),
    );
    await page.goto(mdview.baseUrl);
    const mark = page.locator(".mdview-comment-mark");
    await expect(mark).toBeVisible();

    page.once("dialog", async (dialog) => {
      await dialog.dismiss();
    });

    await mark.click({ button: "right" });
    await page
      .locator("#mdview-comment-mark-menu button[data-action='delete-comment']")
      .click();
    // dismiss されたので reload は起きない。少し待っても src は不変
    await page.waitForTimeout(300);
    const src = readFileSync(mdview.mdPath, "utf8");
    expect(src).toMatch(/data-mdview-comment-id="1"/);
    expect(src).toMatch(/mdview-comment\[1\]: 残るはず/);
  });

  test("マーカに hover するとコメントが tooltip 表示される", async ({
    page,
    mdview,
  }) => {
    writeFileSync(
      mdview.mdPath,
      [
        "# Comment",
        "",
        'これは<span class="mdview-comment-mark" data-mdview-comment-id="1">注目</span>です。',
        "",
        "<!--mdview-comment[1]: ヒントテキスト-->",
        "",
      ].join("\n"),
    );
    await page.goto(mdview.baseUrl);
    const mark = page.locator(".mdview-comment-mark");
    await mark.hover();
    // CSS の ::after に content として表示される。computed style から content を読む
    const content = await mark.evaluate((el) =>
      getComputedStyle(el, "::after").getPropertyValue("content"),
    );
    expect(content).toContain("ヒントテキスト");
  });
});

test.describe("インタラクティブ編集: SPA 遷移後の別ファイル", () => {
  // SPA で別 md に遷移した状態でチェック / コメントを実行すると、
  // 起動 md ではなく、遷移先の md が更新されることを保証する。
  // (regression: edit endpoint が常に起動 md に書き込んでいた不具合の回避)
  test("SPA 遷移先のサブ md でチェックが正しく当該ファイルに反映される", async ({
    page,
    mdview,
  }) => {
    const path = await import("node:path");
    const subPath = path.join(mdview.dir, "guides", "basics.md");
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
    // entry md の状態は変えない (regression 検出用 baseline)
    const entryBefore = readFileSync(mdview.mdPath, "utf8");

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(mdview.baseUrl);
    // SPA 遷移
    await page.locator(".mdview-files a", { hasText: "basics.md" }).click();
    await expect(page).toHaveURL(/\/guides\/basics\.md$/);

    // 2 つ目 (sub-second) を check
    const cbs = page.locator("input.mdview-task-checkbox");
    await expect(cbs).toHaveCount(2);
    await cbs.nth(1).check();

    await expect
      .poll(() => readFileSync(subPath, "utf8"))
      .toMatch(/- \[x\] sub-second/);
    const subAfter = readFileSync(subPath, "utf8");
    expect(subAfter).toMatch(/- \[ \] sub-first/);

    // 起動 md は無変更
    const entryAfter = readFileSync(mdview.mdPath, "utf8");
    expect(entryAfter).toBe(entryBefore);
  });

  test("SPA 遷移先のサブ md でコメント削除が当該ファイルに反映される (entry md は不変)", async ({
    page,
    mdview,
  }) => {
    const path = await import("node:path");
    const subPath = path.join(mdview.dir, "guides", "basics.md");
    writeFileSync(
      subPath,
      [
        "# Basics",
        "",
        'これは<span class="mdview-comment-mark" data-mdview-comment-id="1">SPA削除対象</span>です。',
        "",
        "<!--mdview-comment[1]: SPA 経由で消す-->",
        "",
      ].join("\n"),
    );
    const entryBefore = readFileSync(mdview.mdPath, "utf8");

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(mdview.baseUrl);
    await page.locator(".mdview-files a", { hasText: "basics.md" }).click();
    await expect(page).toHaveURL(/\/guides\/basics\.md$/);

    page.once("dialog", async (d) => {
      await d.accept();
    });
    const mark = page.locator(".mdview-comment-mark");
    await expect(mark).toBeVisible();
    await mark.click({ button: "right" });
    await page
      .locator("#mdview-comment-mark-menu button[data-action='delete-comment']")
      .click();

    await expect
      .poll(() => readFileSync(subPath, "utf8"))
      .not.toMatch(/mdview-comment-mark/);
    const subAfter = readFileSync(subPath, "utf8");
    expect(subAfter).toMatch(/これはSPA削除対象です/);
    expect(subAfter).not.toMatch(/mdview-comment\[1\]/);

    const entryAfter = readFileSync(mdview.mdPath, "utf8");
    expect(entryAfter).toBe(entryBefore);
  });

  test("SPA 遷移先のサブ md にコメントが正しく当該ファイルへ追記される", async ({
    page,
    mdview,
  }) => {
    const path = await import("node:path");
    const subPath = path.join(mdview.dir, "guides", "basics.md");
    writeFileSync(
      subPath,
      [
        "# Basics",
        "",
        "サブの対象文字列を含む段落です。",
        "",
      ].join("\n"),
    );
    const entryBefore = readFileSync(mdview.mdPath, "utf8");

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(mdview.baseUrl);
    await page.locator(".mdview-files a", { hasText: "basics.md" }).click();
    await expect(page).toHaveURL(/\/guides\/basics\.md$/);

    // dialog の DOM 操作を避け、fetch 直接で edit endpoint を叩く
    // (キャプチャ → context-menu → dialog の UI 経路は別 test で別途検証)
    const result = await page.evaluate(async () => {
      const r = await fetch("/__mdview/edit/comment", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: decodeURIComponent(location.pathname.replace(/^\//, "")),
          selectedText: "対象文字列",
          before: "サブの",
          after: "を含む",
          comment: "spa-comment",
        }),
      });
      return { status: r.status, body: await r.text() };
    });
    expect(result.status).toBe(200);

    const subAfter = readFileSync(subPath, "utf8");
    expect(subAfter).toMatch(
      /<span class="mdview-comment-mark" data-mdview-comment-id="1">対象文字列<\/span>/,
    );
    expect(subAfter).toMatch(/<!--mdview-comment\[1\]: spa-comment-->/);

    const entryAfter = readFileSync(mdview.mdPath, "utf8");
    expect(entryAfter).toBe(entryBefore);
  });
});
