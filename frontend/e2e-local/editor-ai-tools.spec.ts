import { expect, test } from "@playwright/test";
import { createAuditEditorFixture } from "./support/auditEditorFixture";

// AI and area tools of the label editor, against a local dataset with a deadwood prediction.
// The SAM service is mocked per test with page.route; saves go to the local database only.
const editor = createAuditEditorFixture("editor-ai-tools");

test.describe("label editor AI and area tools", () => {
  test.skip(
    process.env.E2E_LOCAL_AUDITOR_WRITE !== "1",
    "Set E2E_LOCAL_AUDITOR_WRITE=1 and start local Supabase/API/nginx before running this write suite.",
  );

  test.describe.configure({ mode: "serial" });
  test.beforeAll(() => editor.setup());
  test.afterAll(() => editor.teardown());

  test("AI box reports an unreachable model, adds a returned outline and refines it with clicks", async ({
    page,
  }) => {
    let samResponse: "fail" | "outline" = "fail";
    let drawnBox = { x1: 0, y1: 0, x2: 0, y2: 0 };
    const sentPoints: string[] = [];
    await page.route("**/segment", async (route) => {
      const body = route.request().postDataBuffer()?.toString("latin1") ?? "";
      const points = /name="points"\r\n\r\n([^\r]*)/.exec(body)?.[1];
      if (points) sentPoints.push(points);
      if (samResponse === "fail") {
        await route.abort("connectionrefused");
        return;
      }
      const { x1, y1, x2, y2 } = drawnBox;
      await route.fulfill({
        json: {
          type: "FeatureCollection",
          features: [{
            type: "Feature",
            properties: {},
            geometry: {
              type: "Polygon",
              coordinates: [[[x1, -y1], [x2, -y1], [x2, -y2], [x1, -y2], [x1, -y1]]],
            },
          }],
        },
      });
    });

    await editor.openDeadwoodEditor(page);
    const undo = page.getByRole("button", { name: /Undo/ });
    await expect(undo).toBeDisabled();

    const drawAiBox = async () => {
      await page.getByRole("button", { name: /AI \(S\)/ }).click();
      const map = page.getByTestId("dataset-audit-map");
      const bounds = await map.boundingBox();
      if (!bounds) throw new Error("Audit map is not visible for the AI box.");
      drawnBox = {
        x1: Math.round(bounds.width * 0.4),
        y1: Math.round(bounds.height * 0.4),
        x2: Math.round(bounds.width * 0.6),
        y2: Math.round(bounds.height * 0.6),
      };
      await page.mouse.click(bounds.x + drawnBox.x1, bounds.y + drawnBox.y1);
      await page.mouse.click(bounds.x + drawnBox.x2, bounds.y + drawnBox.y2);
    };

    await drawAiBox();
    await expect(page.getByText("The AI segmentation service could not be reached")).toBeVisible();
    await expect(page.getByRole("button", { name: /AI \(S\)/ })).toBeEnabled();
    await expect(undo).toBeDisabled();

    samResponse = "outline";
    await expect(page.locator(".ant-message-notice")).toHaveCount(0, { timeout: 10_000 });
    await drawAiBox();
    await expect(undo).toBeEnabled({ timeout: 10_000 });
    // The hint shows once the outline takes refinement clicks.
    await expect(page.getByText(/Click next to the outline/)).toBeVisible();

    // While AI stays on, a click next to the outline refines it: it is sent as a point with the
    // same box. (A click on the outline finishes AI instead; see the next test.)
    const bounds = (await page.getByTestId("dataset-audit-map").boundingBox())!;
    await page.mouse.click(bounds.x + bounds.width * 0.65, bounds.y + bounds.height * 0.5);
    await expect.poll(() => sentPoints.length).toBe(1);
    expect(JSON.parse(sentPoints[0])).toHaveLength(1);
    // Undo removes the outline and ends AI mode: later map clicks reach no model.
    await expect(page.getByRole("button", { name: /Finish AI \(S\)/ })).toBeVisible();
    await undo.click();
    await expect(page.getByRole("button", { name: /Finish AI/ })).toHaveCount(0);
    await page.mouse.click(bounds.x + bounds.width * 0.45, bounds.y + bounds.height * 0.45);
    await page.waitForTimeout(500);
    expect(sentPoints).toHaveLength(1);

    // Cancelling while AI is on ends the session too.
    await drawAiBox();
    await expect(page.getByRole("button", { name: /Finish AI \(S\)/ })).toBeVisible();
    // Wait for the outline itself: before it arrives there is nothing to keep, and Cancel just cancels.
    await expect(undo).toBeEnabled({ timeout: 10_000 });
    // The outline is unsaved work, so Cancel asks first; "Keep editing" keeps everything.
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(page.getByRole("button", { name: /Finish AI \(S\)/ })).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(page.getByText("Editing deadwood cover", { exact: true })).toBeHidden();
    await page.mouse.click(bounds.x + bounds.width * 0.45, bounds.y + bounds.height * 0.45);
    await page.waitForTimeout(500);
    expect(sentPoints).toHaveLength(1);
  });

  test("an AI outline is selected by clicking it, Delete removes it, and another tool ends AI mode", async ({ page }) => {
    let box = { x1: 0, y1: 0, x2: 0, y2: 0 };
    let requests = 0;
    await page.route("**/segment", async (route) => {
      requests += 1;
      const { x1, y1, x2, y2 } = box;
      await route.fulfill({
        json: {
          type: "FeatureCollection",
          features: [{
            type: "Feature",
            properties: {},
            geometry: { type: "Polygon", coordinates: [[[x1, -y1], [x2, -y1], [x2, -y2], [x1, -y2], [x1, -y1]]] },
          }],
        },
      });
    });

    await editor.openDeadwoodEditor(page);
    await expect(page.locator(".ant-message-notice")).toHaveCount(0, { timeout: 10_000 });
    const bounds = (await page.getByTestId("dataset-audit-map").boundingBox())!;
    const at = (fx: number, fy: number) => [bounds.x + bounds.width * fx, bounds.y + bounds.height * fy] as const;
    const finishAI = page.getByRole("button", { name: /Finish AI \(S\)/ });
    const deleteButton = page.getByRole("button", { name: /Delete \(D\)/ });
    const outline = async () => {
      await page.keyboard.press("s");
      box = {
        x1: Math.round(bounds.width * 0.45),
        y1: Math.round(bounds.height * 0.4),
        x2: Math.round(bounds.width * 0.55),
        y2: Math.round(bounds.height * 0.55),
      };
      await page.mouse.click(...at(0.45, 0.4));
      await page.mouse.click(...at(0.55, 0.55));
      await expect(finishAI).toBeVisible();
      // While AI mode is on, Delete removes the outline being shaped.
      await expect(deleteButton).toBeEnabled({ timeout: 10_000 });
    };

    // Clicking the outline used to send one more refinement and left it unselectable.
    await outline();
    const before = requests;
    await page.mouse.click(...at(0.5, 0.47));
    await expect(finishAI).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Delete \(D\) \(1\)/ })).toBeEnabled();
    expect(requests).toBe(before);
    await page.keyboard.press("d");
    await expect(page.getByRole("button", { name: /Delete \(D\)$/ })).toBeDisabled();

    // D deletes the outline while AI mode is still on.
    await outline();
    await page.keyboard.press("d");
    await expect(finishAI).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Delete \(D\)$/ })).toBeDisabled();

    // Starting to draw ends AI mode and keeps the outline: drawing clicks reach no model.
    await outline();
    const beforeDraw = requests;
    await page.keyboard.press("a");
    await expect(finishAI).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Stop \(A\)/ })).toBeVisible();
    for (const point of [at(0.62, 0.65), at(0.68, 0.65), at(0.65, 0.72)]) {
      await page.mouse.click(...point);
      await page.waitForTimeout(300);
    }
    expect(requests).toBe(beforeDraw);
    // Esc stops drawing; it does not leave the editor.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: /Draw \(A\)/ })).toBeVisible();
    await expect(page.getByText("Editing deadwood cover", { exact: true })).toBeVisible();

    // The kept outline is an ordinary polygon now and is saved.
    const addsBefore = await editor.countCorrections("add");
    await page.mouse.click(...at(0.5, 0.47));
    await expect(page.getByRole("button", { name: /Delete \(D\) \(1\)/ })).toBeEnabled();
    await page.getByRole("button", { name: /Save \(⌘S\)/ }).click();
    await expect(page.getByText("Editing deadwood cover", { exact: true })).toBeHidden();
    await expect.poll(() => editor.countCorrections("add")).toBe(addsBefore + 1);
  });

  test("drawing over a polygon does not select it, and an area edit leaves no stale selection", async ({ page }) => {
    await editor.openDeadwoodEditor(page);
    await expect(page.locator(".ant-message-notice")).toHaveCount(0, { timeout: 10_000 });
    const bounds = (await page.getByTestId("dataset-audit-map").boundingBox())!;
    const at = (fx: number, fy: number) => [bounds.x + bounds.width * fx, bounds.y + bounds.height * fy] as const;
    const noSelection = page.getByRole("button", { name: /Delete \(D\)$/ });
    const draw = async (points: (readonly [number, number])[]) => {
      await page.keyboard.press("a");
      for (const point of [...points, points[0]]) {
        await page.mouse.click(...point);
        await page.waitForTimeout(400);
      }
      await expect(page.getByRole("button", { name: /Draw \(A\)/ })).toBeVisible();
    };

    await draw([at(0.45, 0.4), at(0.55, 0.4), at(0.55, 0.55), at(0.45, 0.55)]);
    await page.keyboard.press("Escape");
    await expect(noSelection).toBeDisabled();
    // The second outline starts inside the first: its clicks used to select the first polygon.
    await draw([at(0.5, 0.45), at(0.62, 0.45), at(0.62, 0.6), at(0.5, 0.6)]);
    await expect(noSelection).toBeDisabled();

    // An added area that covers the selected polygon replaces it: the selection must go too.
    await page.mouse.click(...at(0.47, 0.42));
    await expect(page.getByRole("button", { name: /Delete \(D\) \(1\)/ })).toBeEnabled();
    await page.keyboard.press("q");
    const [cx, cy] = at(0.5, 0.48);
    await page.mouse.move(cx + 160, cy);
    await page.mouse.down();
    for (let a = 0; a <= 2 * Math.PI + 0.01; a += Math.PI / 16) {
      await page.mouse.move(cx + 160 * Math.cos(a), cy + 160 * Math.sin(a));
    }
    await page.mouse.up();
    await expect(noSelection).toBeDisabled();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
  });

  test("a reshaped saved polygon is saved; clip without overlap and undo while drawing change nothing", async ({ page }) => {
    await editor.openDeadwoodEditor(page);
    await expect(page.locator(".ant-message-notice")).toHaveCount(0, { timeout: 10_000 });
    const bounds = (await page.getByTestId("dataset-audit-map").boundingBox())!;
    const at = (fx: number, fy: number) => [bounds.x + bounds.width * fx, bounds.y + bounds.height * fy] as const;
    const drawButton = page.getByRole("button", { name: /Draw \(A\)/ });
    const draw = async (points: (readonly [number, number])[]) => {
      await page.keyboard.press("a");
      for (const point of [...points, points[0]]) {
        await page.mouse.click(...point);
        await page.waitForTimeout(400);
      }
      await expect(drawButton).toBeVisible();
    };
    const save = async () => {
      await page.getByRole("button", { name: /Save \(⌘S\)/ }).click();
      await expect(page.getByText("Editing deadwood cover", { exact: true })).toBeHidden();
    };

    // Ctrl/Cmd+Z while drawing takes back the last vertex instead of undoing the last edit.
    await page.keyboard.press("a");
    for (const point of [at(0.42, 0.62), at(0.5, 0.62), at(0.46, 0.7)]) {
      await page.mouse.click(...point);
      await page.waitForTimeout(400);
    }
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.getByRole("button", { name: /Stop \(A\)/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawButton).toBeVisible();
    // The stopped drawing leaves no undo step behind.
    await expect(page.getByRole("button", { name: /Undo/ })).toBeDisabled();

    const addsBefore = await editor.countCorrections("add");
    await draw([at(0.45, 0.4), at(0.55, 0.4), at(0.55, 0.55), at(0.45, 0.55)]);
    await save();
    await expect.poll(() => editor.countCorrections("add")).toBe(addsBefore + 1);

    // Reopen: the saved polygon is now a stored one. Dragging a corner used to be dropped by Save.
    await page.getByRole("button", { name: "Edit deadwood cover" }).click();
    await expect(page.getByText("Editing deadwood cover", { exact: true })).toBeVisible();
    await expect(page.locator(".ant-message-notice")).toHaveCount(0, { timeout: 10_000 });
    await page.waitForTimeout(1_000);
    await page.mouse.click(...at(0.5, 0.47));
    await expect(page.getByRole("button", { name: /Delete \(D\) \(1\)/ })).toBeEnabled();
    const [cx, cy] = at(0.55, 0.55);
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 40, cy + 40, { steps: 8 });
    await page.mouse.up();

    // A second polygon away from the first: Clip has no overlap to remove and must keep both.
    await draw([at(0.62, 0.4), at(0.68, 0.4), at(0.68, 0.48), at(0.62, 0.48)]);
    await page.mouse.click(...at(0.5, 0.47));
    await page.keyboard.down("Shift");
    await page.mouse.click(...at(0.65, 0.44));
    await page.keyboard.up("Shift");
    await expect(page.getByRole("button", { name: /Delete \(D\) \(2\)/ })).toBeEnabled();
    await page.keyboard.press("x");
    await expect(page.getByText(/do not overlap/)).toBeVisible();
    // The Delete key works like D.
    await page.keyboard.press("Delete");
    await expect(page.getByRole("button", { name: /Delete \(D\)$/ })).toBeDisabled();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.getByRole("button", { name: /Undo/ })).toBeEnabled();

    const modifiesBefore = await editor.countCorrections("modify");
    await save();
    await expect.poll(() => editor.countCorrections("modify")).toBe(modifiesBefore + 1);
  });

  test("AI boxes can be dragged, and dragging the next box keeps the outline before it", async ({ page }) => {
    const boxes: number[][] = [];
    await page.route("**/segment", async (route) => {
      const body = route.request().postDataBuffer()?.toString("latin1") ?? "";
      const box = JSON.parse(/name="bboxes"\r\n\r\n([^\r]*)/.exec(body)?.[1] ?? "[0,0,1,1]") as number[];
      if (box[2] - box[0] > 2) boxes.push(box);
      const [x1, y1, x2, y2] = box;
      await route.fulfill({
        json: {
          type: "FeatureCollection",
          features: [{
            type: "Feature",
            properties: {},
            geometry: { type: "Polygon", coordinates: [[[x1, -y1], [x2, -y1], [x2, -y2], [x1, -y2], [x1, -y1]]] },
          }],
        },
      });
    });

    await editor.openDeadwoodEditor(page);
    await expect(page.locator(".ant-message-notice")).toHaveCount(0, { timeout: 10_000 });
    const bounds = (await page.getByTestId("dataset-audit-map").boundingBox())!;
    const at = (fx: number, fy: number) => [bounds.x + bounds.width * fx, bounds.y + bounds.height * fy] as const;
    const dragBox = async (from: readonly [number, number], to: readonly [number, number]) => {
      await page.mouse.move(...from);
      await page.mouse.down();
      await page.mouse.move(...to, { steps: 10 });
      await page.mouse.up();
    };

    await page.keyboard.press("s");
    await dragBox(at(0.42, 0.35), at(0.5, 0.45));
    await expect.poll(() => boxes.length).toBe(1);
    await expect(page.getByText(/Click next to the outline/)).toBeVisible();
    // A second box while the first outline is shown: AI stays on for the next tree.
    await dragBox(at(0.55, 0.35), at(0.63, 0.45));
    await expect.poll(() => boxes.length).toBe(2);
    await expect(page.getByRole("button", { name: /Finish AI \(S\)/ })).toBeVisible();
    await expect(page.locator(".ant-btn-loading")).toHaveCount(0);
    // The boxes were drawn where they were dragged: the map did not move under the first drag.
    expect(boxes[1][0]).toBeGreaterThan(boxes[0][2]);

    // Finishing selects the last outline; both outlines are saved.
    await page.keyboard.press("s");
    await expect(page.getByRole("button", { name: /Delete \(D\) \(1\)/ })).toBeEnabled();
    const addsBefore = await editor.countCorrections("add");
    await page.getByRole("button", { name: /Save \(⌘S\)/ }).click();
    await expect(page.getByText("Editing deadwood cover", { exact: true })).toBeHidden();
    await expect.poll(() => editor.countCorrections("add")).toBe(addsBefore + 2);
  });

  test("AI box on a screen wider than the service limit sends a shrunken view", async ({ page }) => {
    await page.setViewportSize({ width: 2600, height: 1300 });
    const sentBoxes: number[][] = [];
    await page.route("**/segment", async (route) => {
      const body = route.request().postDataBuffer()?.toString("latin1") ?? "";
      const box = JSON.parse(/name="bboxes"\r\n\r\n([^\r]*)/.exec(body)?.[1] ?? "[0,0,1,1]") as number[];
      if (box[2] - box[0] > 2) sentBoxes.push(box);
      const [x1, y1, x2, y2] = box;
      await route.fulfill({
        json: {
          type: "FeatureCollection",
          features: [{
            type: "Feature",
            properties: {},
            geometry: { type: "Polygon", coordinates: [[[x1, -y1], [x2, -y1], [x2, -y2], [x1, -y2], [x1, -y1]]] },
          }],
        },
      });
    });

    await editor.openDeadwoodEditor(page);
    const undo = page.getByRole("button", { name: /Undo/ });
    await expect(undo).toBeDisabled();

    await page.getByRole("button", { name: /AI \(S\)/ }).click();
    const bounds = (await page.getByTestId("dataset-audit-map").boundingBox())!;
    expect(bounds.width).toBeGreaterThan(2048);
    await page.mouse.click(bounds.x + bounds.width * 0.8, bounds.y + bounds.height * 0.4);
    await page.mouse.click(bounds.x + bounds.width * 0.9, bounds.y + bounds.height * 0.6);
    await expect(undo).toBeEnabled({ timeout: 10_000 });
    expect(sentBoxes).toHaveLength(1);
    expect(Math.max(...sentBoxes[0])).toBeLessThanOrEqual(2048);

    await page.getByRole("button", { name: "Cancel", exact: true }).click();
  });

  test("area tools add an area and AI finds in an area, and both save as corrections", async ({ page }) => {
    await page.route("**/concepts", async (route) => {
      // Two outlines in the pixel space of the crop the editor sent.
      const square = (x: number, y: number) => [[x, -y], [x + 40, -y], [x + 40, -y - 40], [x, -y - 40], [x, -y]];
      await route.fulfill({
        json: {
          type: "FeatureCollection",
          features: [
            { type: "Feature", properties: { score: 0.9 }, geometry: { type: "Polygon", coordinates: [square(10, 10)] } },
            { type: "Feature", properties: { score: 0.6 }, geometry: { type: "Polygon", coordinates: [square(80, 80)] } },
          ],
        },
      });
    });
    const addsBefore = await editor.countCorrections("add");

    await editor.openDeadwoodEditor(page);

    const bounds = (await page.getByTestId("dataset-audit-map").boundingBox())!;
    const lasso = async (cx: number, cy: number, r: number) => {
      await page.mouse.move(cx + r, cy);
      await page.mouse.down();
      for (let a = 0; a <= 2 * Math.PI + 0.01; a += Math.PI / 12) {
        await page.mouse.move(cx + r * Math.cos(a), cy + r * Math.sin(a));
      }
      await page.mouse.up();
    };

    // Add area: drag a lasso; it becomes a polygon of this layer.
    await page.keyboard.press("q");
    await lasso(bounds.x + bounds.width * 0.35, bounds.y + bounds.height * 0.5, 60);
    await expect(page.getByRole("button", { name: /Undo/ })).toBeEnabled();

    // Find in area: custom prompt, preview, then Enter adds the candidates.
    await page.getByLabel("Text to find in area").fill("dead tree");
    await page.getByRole("button", { name: /Find in area/ }).click();
    await lasso(bounds.x + bounds.width * 0.65, bounds.y + bounds.height * 0.5, 90);
    // The second outline lies outside the drawn area and is clipped away.
    await expect(page.getByText("1 found (best of 2)", { exact: false })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByText(/found \(best of/)).toBeHidden();

    await page.getByRole("button", { name: /Save/ }).click();
    await expect(page.getByText("Editing deadwood cover", { exact: true })).toBeHidden({ timeout: 15_000 });
    await expect.poll(() => editor.countCorrections("add")).toBeGreaterThanOrEqual(addsBefore + 2);
  });

  test("on a short laptop screen the toolbar stays inside the map and Save stays reachable", async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await editor.openDeadwoodEditor(page);

    const map = (await page.getByTestId("dataset-audit-map").boundingBox())!;
    const toolbar = page.locator(".ant-card").filter({ hasText: "Editing deadwood cover" });
    const box = (await toolbar.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(map.y + map.height + 1);

    // The toolbar's body scrolls, so both buttons can be brought into view.
    for (const button of [page.getByRole("button", { name: /Save \(⌘S\)/ }), page.getByRole("button", { name: "Cancel", exact: true })]) {
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport();
    }
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
  });

  test("a search still running when the editor is cancelled publishes nothing", async ({ page }) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/concepts", async (route) => {
      await held;
      await route.fulfill({
        json: {
          type: "FeatureCollection",
          features: [{
            type: "Feature",
            properties: { score: 0.9 },
            geometry: { type: "Polygon", coordinates: [[[10, -10], [60, -10], [60, -60], [10, -60], [10, -10]]] },
          }],
        },
      });
    });

    await editor.openDeadwoodEditor(page);

    const bounds = (await page.getByTestId("dataset-audit-map").boundingBox())!;
    const cx = bounds.x + bounds.width * 0.6;
    const cy = bounds.y + bounds.height * 0.5;
    await page.getByRole("button", { name: /Find in area/ }).click();
    await page.mouse.move(cx + 80, cy);
    await page.mouse.down();
    for (let a = 0; a <= 2 * Math.PI + 0.01; a += Math.PI / 12) {
      await page.mouse.move(cx + 80 * Math.cos(a), cy + 80 * Math.sin(a));
    }
    await page.mouse.up();

    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByText("Editing deadwood cover", { exact: true })).toBeHidden();
    release();
    await page.waitForTimeout(1_000);
    // Reopening the editor must not show the stale result as a preview.
    await page.getByRole("button", { name: "Edit deadwood cover" }).click();
    await expect(page.getByText("Editing deadwood cover", { exact: true })).toBeVisible();
    await expect(page.getByText(/found/)).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
  });
});
