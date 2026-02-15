import { expect, test } from "@playwright/test";

test("loads hidebuddy web app shell", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle(/hidebuddy/i);
});
