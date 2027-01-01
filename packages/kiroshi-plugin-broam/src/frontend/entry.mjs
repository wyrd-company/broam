// Kiroshi frontend plugin entry for Broam (contract 1.4).
import { checkMessage, mountMessageChoices } from "./composer.mjs";
import { PLUGIN_ID, SIDEBAR_PAGE_ICON } from "./constants.mjs";
import { mountThreadDetails } from "./details.mjs";
import { budgetMenuItems, createThreadFieldContributions } from "./fields.mjs";
import { observeDot } from "./notices.mjs";
import { mountBudgetPage } from "./page.mjs";

export { chunkThreads, buildBudgetChoices, buildWorkTypeChoices };

export default {
  pluginId: PLUGIN_ID,
  contractVersion: "1.4",
  contributions: [
    {
      point: "sidebar-page",
      id: "budget",
      title: "Budget",
      icon: SIDEBAR_PAGE_ICON,
      mount: mountBudgetPage,
      observeDot,
    },
    {
      point: "thread-details-widget",
      id: "thread-details",
      title: "Thread details",
      mount: mountThreadDetails,
    },
    {
      point: "thread-menu",
      id: "set-budget",
      title: "Menu of a thread in the sidebar",
      items: budgetMenuItems,
    },
    ...createThreadFieldContributions(),
    {
      point: "message-check",
      id: "budget-check",
      title: "Budget",
      progress: "Checking the budget",
      tone: "warning",
      check: checkMessage,
      mount: mountMessageChoices,
    },
  ],
};
