// Kiroshi frontend plugin entry for Broam (contract 1.3).
import { checkMessage, mountMessageChoices } from "./composer.mjs";
import { PLUGIN_ID, SIDEBAR_PAGE_ICON } from "./constants.mjs";
import { mountThreadDetails } from "./details.mjs";
import { createThreadFieldContributions } from "./fields.mjs";
import { mountBudgetPage } from "./page.mjs";

export { chunkThreads, buildBudgetChoices, buildWorkTypeChoices };

export default {
  pluginId: PLUGIN_ID,
  contractVersion: "1.3",
  contributions: [
    {
      point: "sidebar-page",
      id: "budget",
      title: "Budget",
      icon: SIDEBAR_PAGE_ICON,
      mount: mountBudgetPage,
    },
    {
      point: "thread-details-widget",
      id: "thread-details",
      title: "Budget",
      mount: mountThreadDetails,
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
