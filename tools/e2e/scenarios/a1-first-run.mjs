/**
 * A1. First run: a fresh database, the admin signed in. The app has to make it plain that Reckon is not connected and
 * where to go; then Settings walks through connecting, the company file, the test and copying the lists, each step
 * saying what happened. Afterwards the inbox is ready for invoices.
 */
import { APP, USER, newWindow, reckonHolds, signIn, toast } from "../lib.mjs";

export const id = "A1";
export const title = "First run: connect Reckon from Settings";

const stepCard = (page, name) => page.getByRole("region", { name: new RegExp(`Step \\d: ${name}`) });
const stepSays = (page, name, state) => stepCard(page, name).getByText(state, { exact: true });

export async function run(t) {
  const page = t.page;
  await page.goto(`${APP}/`);
  await t.see(page.getByRole("alert").filter({ hasText: "Reckon is not connected yet" }), "the inbox says Reckon is not connected yet");
  await t.see(page.getByRole("alert").filter({ hasText: "Open Settings to connect it" }).getByRole("link", { name: "Open Settings" }), "and offers the admin a way to Settings");
  await t.see(page.getByText("Add your first invoices", { exact: true }), "the empty inbox still invites the first invoices");
  await t.shot(page, "inbox-not-connected");

  // what an ordinary member of staff sees at the same moment
  const staffPage = await newWindow(t.browser);
  try {
    await signIn(staffPage, USER);
    await t.see(staffPage.getByRole("alert").filter({ hasText: "Reckon is not connected yet" }).filter({ hasText: "Ask an admin to connect Reckon in Settings." }), "ordinary staff are told to ask an admin");
    t.check((await staffPage.getByRole("alert").getByRole("link", { name: "Open Settings" }).count()) === 0, "and are not offered a Settings button they cannot use");
    await t.shot(staffPage, "inbox-not-connected-staff");
  } finally {
    await staffPage.context().close();
  }

  // --- Settings -------------------------------------------------------------------------------------------------------
  await t.must("Open Settings takes the admin to the Reckon steps", async () => {
    await page.getByRole("alert").getByRole("link", { name: "Open Settings" }).click();
    await page.waitForURL(/\/settings/);
    await stepCard(page, "Connect to Reckon").waitFor();
  });
  await t.see(stepSays(page, "Keys installed", "Done"), "step 1 (keys) is done");
  await t.see(stepSays(page, "Connect to Reckon", "Do this next"), "step 2 (connect) says do this next");
  await t.see(stepSays(page, "Company file", "Waiting"), "step 3 waits for the connection");
  await t.shot(page, "settings-start");

  // 2. connect: the browser goes to (pretend) Reckon's sign-in and comes back
  const toReckon = [];
  page.on("request", (r) => {
    if (r.isNavigationRequest() && r.url().includes("/connect/authorize")) toReckon.push(r.url());
  });
  await t.must("Connect to Reckon goes to Reckon's sign-in and comes back to Settings", async () => {
    await stepCard(page, "Connect to Reckon").getByRole("button", { name: "Connect to Reckon" }).click();
    await page.waitForURL(/\/settings/, { timeout: 20_000 });
    await page.getByText("The sign-in worked.").waitFor();
  });
  t.check(toReckon.length === 1 && toReckon[0].startsWith(process.env.E2E_RECKON_URL ?? ""), "the browser really went to Reckon's sign-in page", `went to ${toReckon.join(", ") || "nowhere"}`);
  await t.see(page.getByRole("status").filter({ hasText: "Connected to Reckon" }).filter({ hasText: "Next, tell the app which company file to use (step 3)." }), "Settings says the sign-in worked and what comes next");
  await t.see(stepSays(page, "Connect to Reckon", "Done"), "step 2 is done");
  await t.see(stepCard(page, "Connect to Reckon").getByText(/^Connected since \d{1,2} \w{3} \d{4}, \d{1,2}:\d{2} [ap]m\.$/), "and says since when, in local time");
  await t.see(stepSays(page, "Company file", "Do this next"), "step 3 (company file) says do this next");
  t.check(!new URL(page.url()).search.includes("code="), "nothing from Reckon's answer is left in the address bar", page.url());
  await t.shot(page, "connected");

  // 3. the company file
  const fileStep = stepCard(page, "Company file");
  await fileStep.getByRole("button", { name: "Find my company files" }).click();
  const found = fileStep.getByLabel("Company files Reckon found");
  await t.see(found, "Find my company files lists what Reckon has");
  await t.step("choosing Mock Company.QBW fills in its location", async () => {
    await found.selectOption({ label: "Mock Company.QBW  (Q:\\Mock Company.QBW)" });
    const path = await fileStep.getByLabel("Company file location").inputValue();
    if (path !== "Q:\\Mock Company.QBW") throw new Error(`the location box holds "${path}"`);
  });
  await fileStep.getByLabel("Company-file user name").fill("GT Bills");
  await fileStep.getByLabel("Password for that user").fill("mock-file-password");
  await fileStep.getByRole("button", { name: "Save", exact: true }).click();
  await t.see(toast(page, "Company file details saved. Test the connection next."), "Save says the details are saved and what comes next");
  await t.see(fileStep.getByText("Bills go into Q:\\Mock Company.QBW, signed in as GT Bills."), "step 3 now says which file and which user");
  await t.see(fileStep.getByText("It is kept encrypted and never shown."), "the password is not shown again");
  await t.see(stepSays(page, "Test the connection", "Do this next"), "step 4 (test) says do this next");

  // 4. test
  await stepCard(page, "Test the connection").getByRole("button", { name: "Test the connection" }).click();
  await t.see(page.getByRole("status").filter({ hasText: "The connection works" }).filter({ hasText: "The company file belongs to Demo Poultry Processors." }), "the test says the connection works and names the company");
  await t.see(stepSays(page, "Copy lists from Reckon", "Do this next"), "step 5 (copy lists) says do this next");
  await t.shot(page, "tested");

  // 5. copy the lists
  await stepCard(page, "Copy lists from Reckon").getByRole("button", { name: "Copy lists from Reckon" }).click();
  const copied = page.getByRole("status").filter({ hasText: "Lists copied" });
  await t.see(copied, "copying the lists says it is done");
  const held = await reckonHolds();
  const words = (await copied.first().innerText()).replace(/\s+/g, " ");
  t.check(words.includes(`Copied ${held.vendors.length} suppliers,`), "and how many suppliers it copied: as many as Reckon has", words);
  t.check(/\d+ accounts, \d+ tax codes, \d+ items and \d+ classes from Reckon\./.test(words), "and how many accounts, tax codes, items and classes", words);
  await t.see(page.getByRole("status").filter({ hasText: "Reckon is set up" }), "Settings says Reckon is set up");
  await t.see(stepCard(page, "Copy lists from Reckon").getByRole("button", { name: "Copy lists again" }), "the button now reads Copy lists again");
  await t.shot(page, "set-up");

  // --- the inbox is ready ---------------------------------------------------------------------------------------------
  await page.getByRole("link", { name: /^Inbox/ }).first().click();
  await page.waitForURL((u) => u.pathname === "/");
  await t.see(page.getByText("Add your first invoices", { exact: true }), "the inbox is ready for invoices");
  await t.see(page.getByRole("button", { name: "Choose files" }), "with a button to choose files");
  t.check((await page.getByRole("alert").filter({ hasText: /not connected|not been copied/ }).count()) === 0, "with no warning about Reckon left on it");
  await page.getByRole("link", { name: /Ready to send/ }).click();
  await page.waitForURL(/tab=send/);
  t.check((await page.getByRole("alert").filter({ hasText: /Reckon/ }).count()) === 0, "and nothing on Ready to send says Reckon is not ready", (await page.getByRole("alert").allInnerTexts()).join(" | "));
  await t.shot(page, "inbox-ready");
  await page.getByRole("link", { name: /To check/ }).click();
}
