/**
 * A10. Moving about the moment a screen appears, as someone who knows the app does: an inbox tab pressed, a search
 * sent with Enter, a Settings tab pressed, each many times over, each straight after the screen has loaded.
 *
 * Each of these used to be lost now and then: about 2 tab presses in 100 left the pressed tab lit over the old tab's
 * screen for good, and about 1 search in 20 left the search box spinning over the old list for good. The cause was in
 * the React that Next 15.5 shipped: a wake-up that came while React was part-way through drawing was dropped
 * (pingSuspendedRoot, in react-dom-client), so the move waited for something else on the page to change. The React in
 * Next 16 keeps that wake-up, and the app has nothing of its own for it any more; this is the check that it stays
 * that way. Each must show within FEW_SECONDS: normally it takes well under one. A8 does the same for a supplier
 * opened from the list. Nothing here changes any bill.
 */
import { APP, db, repeatedMoves } from "../lib.mjs";

export const id = "A10";
export const title = "Tabs pressed and searches sent the moment a screen appears, many times over: none is lost";

/** How many times each is done. A lost one was about 1 in 50 (tabs) and 1 in 20 (searches), so 50 finds it nearly always. */
const TAB_PRESSES = 50;
const SEARCHES = 50;
const SETTINGS_PRESSES = 20;
/** How long each may take before it counts as lost. */
const FEW_SECONDS = 5_000;

export async function run(t) {
  const page = t.page;
  const billsTab = (name) => page.getByRole("navigation", { name: "Bills" }).getByRole("link", { name });
  const settingsTab = (name) => page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name });
  const ready = (await db("bills", "select=id&status=eq.approved")).length;

  // --- inbox tabs: To check -> Ready to send, and Ready to send -> In Reckon, by turns ---------------------------------
  const sendTab = () => (ready > 0
    ? page.getByRole("button", { name: `Send ${ready} to Reckon`, exact: true })
    : page.getByText("Nothing is waiting to be sent"));
  const tabs = await repeatedMoves(t, page, {
    name: "inbox-tab",
    rounds: TAB_PRESSES,
    open: (i) => page.goto(`${APP}/?tab=${i % 2 === 0 ? "check" : "send"}`),
    act: (i) => billsTab(i % 2 === 0 ? /^Ready to send/ : /^In Reckon/).first().click(),
    arrived: (i) => (i % 2 === 0 ? sendTab() : page.getByRole("search").getByRole("textbox")),
    timeout: FEW_SECONDS,
  });
  t.check(tabs.lost === 0, `an inbox tab pressed the moment the inbox appears opens its list (${TAB_PRESSES} times out of ${TAB_PRESSES}; slowest ${tabs.slowest} ms)`,
    `${tabs.lost} of ${TAB_PRESSES} presses did not show the new tab within ${FEW_SECONDS / 1000} s: ${tabs.details}`);
  await t.shot(page, "after-tab-presses");

  // --- the In Reckon search, sent with Enter -----------------------------------------------------------------------
  const searches = await repeatedMoves(t, page, {
    name: "search",
    rounds: SEARCHES,
    open: () => page.goto(`${APP}/?tab=done`),
    act: async (i) => {
      const box = page.getByRole("search").getByRole("textbox");
      await box.fill(`zzq-${i}`);
      await box.press("Enter");
    },
    arrived: (i) => page.getByText(`Nothing matches “zzq-${i}”`, { exact: true }),
    timeout: FEW_SECONDS,
  });
  t.check(searches.lost === 0, `a search sent with Enter the moment In Reckon appears shows its result (${SEARCHES} times out of ${SEARCHES}; slowest ${searches.slowest} ms)`,
    `${searches.lost} of ${SEARCHES} searches did not show their result within ${FEW_SECONDS / 1000} s: ${searches.details}`);
  await t.shot(page, "after-searches");

  // --- Settings tabs: Reckon -> Bills, and Bills -> Staff, by turns --------------------------------------------------
  const settings = await repeatedMoves(t, page, {
    name: "settings-tab",
    rounds: SETTINGS_PRESSES,
    open: (i) => page.goto(`${APP}/settings${i % 2 === 0 ? "" : "?tab=bills"}`),
    act: (i) => settingsTab(i % 2 === 0 ? /^Bills/ : /^Staff/).first().click(),
    arrived: (i) => (i % 2 === 0 ? page.getByLabel("Accounts Payable account") : page.getByRole("heading", { name: "Add a person", exact: true })),
    timeout: FEW_SECONDS,
  });
  t.check(settings.lost === 0, `a Settings tab pressed the moment Settings appears opens (${SETTINGS_PRESSES} times out of ${SETTINGS_PRESSES}; slowest ${settings.slowest} ms)`,
    `${settings.lost} of ${SETTINGS_PRESSES} presses did not show the new tab within ${FEW_SECONDS / 1000} s: ${settings.details}`);
}
