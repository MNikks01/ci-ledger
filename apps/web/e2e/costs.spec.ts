import { expect, test } from "@playwright/test";

const RUNNER = "nscloud-ubuntu-22.04-amd64-4x16";

// Needs a stack that uses the bundled stand-in for GitHub.
test("connect an organisation, see what its workflows cost, and price a runner", async ({ page }) => {
  await page.goto("/settings");
  const disconnect = page.getByRole("button", { name: "Disconnect and delete its data" });
  if (await disconnect.isVisible()) {
    await disconnect.click();
    await expect(disconnect).toBeHidden();
  }
  await page.goto("/");
  await page.getByRole("link", { name: "Connect a GitHub organisation" }).click();
  await page.getByLabel("Organisation").fill("northpeak");
  await page.getByLabel("Token").fill("not-a-real-token");
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByText("GitHub refused this token")).toBeVisible();
  await page.getByLabel("Organisation").fill("northpeak");
  await page.getByLabel("Token").fill("demo-github-token");
  await page.getByRole("button", { name: "Connect" }).click();
  await expect(page.getByText("Up to date")).toHaveCount(5, { timeout: 25_000 });

  await page.getByRole("link", { name: "Costs" }).click();
  await expect(page.getByText("than the period before")).toBeVisible();
  await expect(page.getByText(/ran on runners with no known price/)).toBeVisible();
  const column = page.getByRole("listitem", { name: /^\d+ \w+: \$/ }).nth(3);
  await column.focus();
  await expect(column.getByText(/ min$/)).toBeVisible();
  await page
    .getByRole("row", { name: /storefront/ })
    .first()
    .getByRole("link")
    .click();
  await expect(page.getByRole("cell", { name: "e2e", exact: true })).toBeVisible();
  await expect(page.getByText("Runs kept going after a newer push")).toBeVisible();

  await page.goto("/settings");
  await page.getByLabel(`Your price per minute for ${RUNNER}, in dollars`).fill("0.01");
  await page.getByRole("button", { name: `Save the price for ${RUNNER}` }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await page.goto("/");
  await expect(page.getByText(/ran on runners with no known price/)).toBeHidden();
  await expect(page.getByRole("row", { name: new RegExp(RUNNER) })).toContainText("$");
});
