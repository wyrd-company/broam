import { installationCalls } from "./page-fixture.mjs";
// Product-general made-up fixtures matching Broam's OpenAPI schemas, plus a test host
// that exercises the real `src/backend.mjs` invoke/resume contract and validates stand-in
// payloads and answers against `docs/specifications/http-api.openapi.yml`.
import { after } from "node:test";
import { invoke, resume } from "../src/backend.mjs";
import { OpenApiContractError, validatePeopleAnswer, validatePeoplePayload } from "./openapi.mjs";

const recordedContractErrors = [];

after(() => {
  if (recordedContractErrors.length > 0) {
    const messages = recordedContractErrors.splice(0).map((err) => err.message);
    throw new OpenApiContractError(`OpenAPI contract validation failed during test run (${messages.length} error(s)):\n- ${messages.join("\n- ")}`);
  }
});

export const WS_BUILD = "3e1f0a52-7c4b-4d19-8a26-5b9d0c7e4f11";
export const WS_DOCS = "2f9d1c52-0b1f-4a37-9f1d-8b7a6c5d4e3f";

export function makeOverview(overrides = {}) {
  const base = {
    at: "2027-03-07T10:00:00Z",
    caller: "caller-ana-opaque-key-0001",
    "limits-set": true,
    "xolotl-silent-since": null,
    "events-stopped": null,
    "join-command": "npx @wyrd-company/broam-hook setup https://broam.example.com",
    division: {
      revision: 4,
      pools: [
        {
          id: "claude/7d",
          provider: "claude",
          name: "Claude", "full-name": "Claude",
          window: "7d",
          used: 72,
          estimated: false,
          "read-at": "2027-03-07T09:58:10Z",
          "began-at": "2027-03-03T09:00:00Z",
          "resets-at": "2027-03-10T09:00:00Z",
          "expected-reset": null,
          "plan-until": "2027-03-10T09:00:00Z",
          "even-pace": 52,
          forecast: 91,
          "above-reserve": -1,
          "reaches-reserve-at": null,
          outside: 0.8,
          "before-measuring": 0,
          "not-divided": 0,
          short: [{ id: "claude/5h", name: "5-hour limit", used: 34, "resets-at": "2027-03-07T12:00:00Z" }],
          promotion: null,
          "is-new": false,
          "has-models": true,
        },
        {
          id: "codex/7d",
          provider: "codex",
          name: "Codex", "full-name": "Codex",
          window: "7d",
          used: 83,
          estimated: false,
          "read-at": "2027-03-07T09:58:12Z",
          "began-at": "2027-03-01T12:30:00Z",
          "resets-at": "2027-03-08T12:30:00Z",
          "expected-reset": null,
          "plan-until": "2027-03-08T12:30:00Z",
          "even-pace": 75.8,
          forecast: 91,
          "above-reserve": -1,
          "reaches-reserve-at": null,
          outside: 1.4,
          "before-measuring": 0,
          "not-divided": 0,
          short: [{ id: "codex/5h", name: "5-hour limit", used: 41, "resets-at": "2027-03-07T14:00:00Z" }],
          promotion: null,
          "is-new": false,
          "has-models": true,
        },
        {
          id: "antigravity/gemini-weekly",
          provider: "antigravity",
          name: "Gemini models", "full-name": "Antigravity's Gemini models",
          window: "gemini-weekly",
          used: 45,
          estimated: false,
          "read-at": "2027-03-07T09:58:15Z",
          "began-at": "2027-03-01T21:00:00Z",
          "resets-at": "2027-03-08T21:00:00Z",
          "expected-reset": null,
          "plan-until": "2027-03-08T21:00:00Z",
          "even-pace": 71.2,
          forecast: 57,
          "above-reserve": 33,
          "reaches-reserve-at": null,
          outside: 1,
          "before-measuring": 0,
          "not-divided": 0,
          short: [],
          promotion: null,
          "is-new": false,
          "has-models": true,
        },
      ],
      "other-windows": [],
      reserve: {
        share: 10,
        least: 0,
        most: 30,
        pools: [
          { pool: "claude/7d", share: 10, differs: false, least: 0, most: 30, left: 10 },
          { pool: "codex/7d", share: 10, differs: false, least: 0, most: 30, left: 9 },
          { pool: "antigravity/gemini-weekly", share: 10, differs: false, least: 0, most: 60, left: 10 },
        ],
      },
      budgets: [
        {
          id: "storefront",
          name: "Storefront",
          product: null,
          share: 55,
          least: 40,
          most: 75,
          "share-beside-epics": 15,
          lends: true,
          "never-borrows": false,
          covers: [{ kind: "project", workspace: WS_BUILD, project: "project-store" }],
          estimate: null,
          pools: [
            {
              pool: "claude/7d",
              share: 55,
              differs: false,
              least: 40,
              most: 75,
              used: 50.6,
              forecast: 56.8,
              own: {
                share: 15,
                used: 8.4,
                line: 8.7,
                forecast: 14.5,
                leaves: 0.5,
                state: "open",
                reasons: [],
                reopens: null,
                "runs-out-at": null,
                loan: null,
                lent: 0.5,
                "back-from-reserve": 0.5,
              },
            },
            {
              pool: "codex/7d",
              share: 55,
              differs: false,
              least: 40,
              most: 75,
              used: 53.4,
              forecast: 55,
              own: {
                share: 15,
                used: 12.4,
                line: 12.6,
                forecast: 14.7,
                leaves: 0.3,
                state: "open",
                reasons: [],
                reopens: null,
                "runs-out-at": null,
                loan: null,
                lent: 0,
                "back-from-reserve": 0,
              },
            },
            {
              pool: "antigravity/gemini-weekly",
              share: 25,
              differs: true,
              least: 18,
              most: 75,
              used: 5,
              forecast: 6.3,
              own: {
                share: 7,
                used: 5,
                line: 5.5,
                forecast: 6.3,
                leaves: 0.7,
                state: "open",
                reasons: [],
                reopens: null,
                "runs-out-at": null,
                loan: null,
                lent: 0,
                "back-from-reserve": 0,
              },
            },
          ],
        },
        {
          id: "storefront/checkout-epic",
          name: "Checkout",
          product: "storefront",
          share: 40,
          least: 0,
          most: 55,
          "share-beside-epics": 40,
          lends: true,
          "never-borrows": false,
          covers: [{ kind: "thread-group", "thread-group": "g-checkout" }],
          estimate: {
            tasks: 24,
            "finished-tasks": 17,
            "offers-share": 52,
            pools: [
              {
                pool: "claude/7d",
                estimated: 52,
                needs: 52,
                "still-needs": 9.8,
                short: 12,
                used: [
                  { "work-type": "building", used: 23 },
                  { "work-type": "review", used: 11.4 },
                  { "work-type": "orchestration", used: 6.8 },
                  { "work-type": null, used: 1 },
                ],
              },
              {
                pool: "codex/7d",
                estimated: 34,
                needs: 46,
                "still-needs": 5,
                short: 6,
                used: [
                  { "work-type": "building", used: 22 },
                  { "work-type": "review", used: 12 },
                  { "work-type": "orchestration", used: 7 },
                ],
              },
            ],
          },
          pools: [
            {
              pool: "claude/7d",
              share: 40,
              differs: false,
              least: 0,
              most: 55,
              used: 42.2,
              forecast: 42.2,
              own: {
                share: 40,
                used: 42.2,
                line: 23.1,
                forecast: 42.2,
                leaves: 0,
                state: "closed",
                reasons: [{ kind: "budget", text: "Checkout has used its 40% of Claude's week and 2.2% borrowed", pool: "claude/7d" }],
                reopens: { at: "2027-03-10T09:00:00Z", about: false },
                "runs-out-at": null,
                loan: {
                  borrowed: 2.2,
                  from: [
                    { budget: "unassigned", lent: 1.1 },
                    { budget: "billing", lent: 0.6 },
                    { budget: "storefront", lent: 0.5 },
                  ],
                  "open-now": 0,
                  "by-the-reset": 0,
                },
                lent: 0,
                "back-from-reserve": 0,
              },
            },
            {
              pool: "codex/7d",
              share: 40,
              differs: false,
              least: 0,
              most: 55,
              used: 41,
              forecast: 41,
              own: {
                share: 40,
                used: 41,
                line: 33.7,
                forecast: 41,
                leaves: 0,
                state: "closed",
                reasons: [{ kind: "budget", text: "Checkout has used its 40% of Codex's week", pool: "codex/7d" }],
                reopens: { at: "2027-03-08T12:30:00Z", about: false },
                "runs-out-at": null,
                loan: { borrowed: 0, from: [], "open-now": 0, "by-the-reset": 0 },
                lent: 0,
                "back-from-reserve": 0,
              },
            },
            {
              pool: "antigravity/gemini-weekly",
              share: 18,
              differs: false,
              least: 0,
              most: 25,
              used: 0,
              forecast: 0,
              own: {
                share: 18,
                used: 0,
                line: 14.2,
                forecast: 0,
                leaves: 18,
                state: "open",
                reasons: [],
                reopens: null,
                "runs-out-at": null,
                loan: null,
                lent: 0,
                "back-from-reserve": 0,
              },
            },
          ],
        },
        {
          id: "billing",
          name: "Billing",
          product: null,
          share: 15,
          least: 0,
          most: 35,
          "share-beside-epics": 15,
          lends: true,
          "never-borrows": false,
          covers: [{ kind: "project", workspace: WS_BUILD, project: "project-billing" }],
          estimate: null,
          pools: [
            {
              pool: "claude/7d",
              share: 15,
              differs: false,
              least: 0,
              most: 35,
              used: 10.5,
              forecast: 18.2,
              own: {
                share: 15,
                used: 10.5,
                line: 8.7,
                forecast: 18.2,
                leaves: 0,
                state: "open",
                reasons: [],
                reopens: null,
                "runs-out-at": "2027-03-09T04:00:00Z",
                loan: null,
                lent: 0.6,
                "back-from-reserve": 0.6,
              },
            },
            {
              pool: "codex/7d",
              share: 15,
              differs: false,
              least: 0,
              most: 35,
              used: 12.4,
              forecast: 14.7,
              own: {
                share: 15,
                used: 12.4,
                line: 12.6,
                forecast: 14.7,
                leaves: 0.3,
                state: "open",
                reasons: [],
                reopens: null,
                "runs-out-at": null,
                loan: null,
                lent: 0,
                "back-from-reserve": 0,
              },
            },
            {
              pool: "antigravity/gemini-weekly",
              share: 15,
              differs: false,
              least: 0,
              most: 65,
              used: 4,
              forecast: 5.1,
              own: {
                share: 15,
                used: 4,
                line: 11.9,
                forecast: 5.1,
                leaves: 9.9,
                state: "open",
                reasons: [],
                reopens: null,
                "runs-out-at": null,
                loan: null,
                lent: 0,
                "back-from-reserve": 0,
              },
            },
          ],
        },
        {
          id: "unassigned",
          name: "Unassigned",
          product: null,
          share: 20,
          least: null,
          most: null,
          "share-beside-epics": 20,
          lends: true,
          "never-borrows": false,
          covers: [],
          estimate: null,
          pools: [
            {
              pool: "claude/7d",
              share: 20,
              differs: false,
              least: null,
              most: null,
              used: 10.1,
              forecast: 17.5,
              own: {
                share: 20,
                used: 10.1,
                line: 11.5,
                forecast: 17.5,
                leaves: 2.5,
                state: "open",
                reasons: [],
                reopens: null,
                "runs-out-at": null,
                loan: null,
                lent: 1.1,
                "back-from-reserve": 1.1,
              },
            },
            {
              pool: "codex/7d",
              share: 20,
              differs: false,
              least: null,
              most: null,
              used: 15.8,
              forecast: 18.8,
              own: {
                share: 20,
                used: 15.8,
                line: 16.8,
                forecast: 18.8,
                leaves: 1.2,
                state: "open",
                reasons: [],
                reopens: null,
                "runs-out-at": null,
                loan: null,
                lent: 0,
                "back-from-reserve": 0,
              },
            },
            {
              pool: "antigravity/gemini-weekly",
              share: 50,
              differs: false,
              least: null,
              most: null,
              used: 35,
              forecast: 44.2,
              own: {
                share: 50,
                used: 35,
                line: 39.6,
                forecast: 44.2,
                leaves: 5.8,
                state: "open",
                reasons: [],
                reopens: null,
                "runs-out-at": null,
                loan: null,
                lent: 0,
                "back-from-reserve": 0,
              },
            },
          ],
        },
      ],
      caps: [
        {
          "work-type": "dependency-updates",
          share: 3,
          least: 0,
          most: 90,
          pools: [
            { pool: "claude/7d", share: 3, differs: false, least: 0, most: 90, used: 2.1, state: "open", reopens: null },
            { pool: "codex/7d", share: 3, differs: false, least: 0, most: 90, used: 3, state: "closed", reopens: { at: "2027-03-08T12:30:00Z", about: false } },
            { pool: "antigravity/gemini-weekly", share: 3, differs: false, least: 0, most: 90, used: 1.2, state: "open", reopens: null },
          ],
        },
      ],
    },
    planned: [],
    finished: [],
    "work-types": [
      { "work-type": "building", used: [{ pool: "claude/7d", used: 41 }, { pool: "codex/7d", used: 45 }] },
      { "work-type": "review", used: [{ pool: "claude/7d", used: 18 }, { pool: "codex/7d", used: 20 }] },
      { "work-type": "orchestration", used: [{ pool: "claude/7d", used: 7.8 }, { pool: "codex/7d", used: 8 }] },
      { "work-type": "dependency-updates", used: [{ pool: "claude/7d", used: 2.1 }, { pool: "codex/7d", used: 3 }] },
    ],
    workspaces: [
      {
        id: WS_BUILD,
        name: "build-box",
        address: "http://build-box:3773",
        "client-ids": ["agents/build-box"],
        held: true,
        "unreachable-since": null,
        "covered-by": null,
        "coding-agents": [
          { "provider-instance": "claudeAgent", name: "Claude Code", provider: "claude", state: "holding", "turns-without-asking": 0, since: null },
          { "provider-instance": "codex", name: "Codex", provider: "codex", state: "holding", "turns-without-asking": 0, since: null },
          { "provider-instance": "antigravity", name: "Antigravity", provider: "antigravity", state: "holding", "turns-without-asking": 0, since: null },
        ],
        projects: [
          { id: "project-store", name: "Storefront", "covered-by": "storefront", used: [{ pool: "claude/7d", used: 50.6 }, { pool: "codex/7d", used: 53.4 }, { pool: "antigravity/gemini-weekly", used: 5 }] },
          { id: "project-billing", name: "Billing", "covered-by": "billing", used: [{ pool: "claude/7d", used: 10.5 }, { pool: "codex/7d", used: 12.4 }, { pool: "antigravity/gemini-weekly", used: 4 }] },
          { id: "project-deps", name: "Dependencies", "covered-by": null, used: [{ pool: "claude/7d", used: 2.1 }, { pool: "codex/7d", used: 3 }, { pool: "antigravity/gemini-weekly", used: 1.2 }] },
        ],
        "without-thread": [],
      },
      {
        id: WS_DOCS,
        name: "docs-box",
        address: "http://docs-box:3773",
        "client-ids": ["agents/docs-box"],
        held: false,
        "unreachable-since": null,
        "covered-by": null,
        "coding-agents": [
          { "provider-instance": "codex", name: "Codex", provider: "codex", state: "holding", "turns-without-asking": 0, since: null },
          { "provider-instance": "antigravity", name: "Antigravity", provider: "antigravity", state: "holding", "turns-without-asking": 0, since: null },
        ],
        projects: [
          { id: "project-docs", name: "Docs site", "covered-by": null, used: [{ pool: "claude/7d", used: 1 }, { pool: "codex/7d", used: 2 }, { pool: "antigravity/gemini-weekly", used: 28 }] },
          { id: "project-ops", name: "Ops scripts", "covered-by": null, used: [{ pool: "claude/7d", used: 7 }, { pool: "codex/7d", used: 10.8 }, { pool: "antigravity/gemini-weekly", used: 5.8 }] },
        ],
        "without-thread": [],
      },
    ],
    "thread-groups": [
      { id: "g-checkout", name: "Checkout", "covered-by": "storefront/checkout-epic" },
      { id: "g-search", name: "Search relevance", "covered-by": null },
    ],
    unjoined: [],
    "unread-providers": [],
    "accounts-left-out": [],
    "held-threads": [
      {
        thread: { workspace: WS_BUILD, thread: "thread-address" },
        title: "Address form validation",
        budget: "storefront/checkout-epic",
        "work-type": "review",
        pool: { id: "claude/7d", provider: "claude", name: "Claude", "full-name": "Claude" },
        since: "2027-03-07T09:12:44Z",
        state: "waiting",
        reasons: [{ kind: "budget", text: "Checkout has used its 40% of Claude's week and 2.2% borrowed", pool: "claude/7d" }],
        reopens: { at: "2027-03-10T09:00:00Z", about: false },
        need: { low: 1, high: 2 },
      },
      {
        thread: { workspace: WS_BUILD, thread: "thread-date" },
        title: "Update the date library",
        budget: "unassigned",
        "work-type": "dependency-updates",
        pool: { id: "codex/7d", provider: "codex", name: "Codex", "full-name": "Codex" },
        since: "2027-03-07T08:40:10Z",
        state: "waiting",
        reasons: [{ kind: "type-cap", text: "Dependency updates have used their 3% of Codex's week", pool: "codex/7d" }],
        reopens: { at: "2027-03-08T12:30:00Z", about: true },
        need: null,
      },
      {
        thread: { workspace: WS_BUILD, thread: "thread-manual" },
        title: "Tax rounding edge case",
        budget: "storefront/checkout-epic",
        "work-type": "building",
        pool: { id: "claude/7d", provider: "claude", name: "Claude", "full-name": "Claude" },
        since: "2027-03-07T08:30:00Z",
        state: "needs-person",
        reasons: [],
        reopens: null,
        need: null,
      },
    ],
    "ready-revision": 2,
    ready: [
      {
        id: "ready-1",
        item: { kind: "owner", owner: "docs-site" },
        name: "Docs site rewrite",
        providers: null,
        state: "running",
        "waits-for": null,
        release: { pool: "antigravity/gemini-weekly", amount: 2, used: 0.8, at: "2027-03-07T09:12:00Z" },
        "next-try-at": null,
      },
      {
        id: "ready-2",
        item: { kind: "workflow", workspace: WS_BUILD, workflow: "search-relevance-pass" },
        name: "Search relevance pass",
        providers: [{ id: "claude", name: "Claude" }, { id: "codex", name: "Codex" }],
        state: "next",
        "waits-for": null,
        release: null,
        "next-try-at": null,
      },
    ],
    workflows: [
      { workspace: { id: WS_BUILD, name: "build-box" }, workflow: "accessibility-pass", owner: "storefront" },
    ],
    resets: [
      { provider: { id: "codex", name: "Codex" }, name: "Codex reset", refills: ["codex/5h", "codex/7d"], count: 1, "expires-at": "2027-03-19T00:00:00Z", "claim-by": null, because: null, pool: null },
    ],
    overrides: [
      {
        id: "ov-1",
        thread: { workspace: WS_BUILD, thread: "thread-refund" },
        title: "Refund webhook retries",
        budget: { id: "storefront/checkout-epic", name: "Checkout" },
        by: "Ben Ito",
        at: "2027-03-06T18:12:00Z",
        amount: 1,
        state: "used",
        pools: [{ pool: { id: "codex/7d", provider: "codex", name: "Codex", "full-name": "Codex" }, used: 1, until: "2027-03-08T12:30:00Z" }],
      },
    ],
    operators: [
      { operator: "ana", used: [{ pool: "claude/7d", used: 44 }, { pool: "codex/7d", used: 51 }, { pool: "antigravity/gemini-weekly", used: 32 }] },
      { operator: "ben", used: [{ pool: "claude/7d", used: 26 }, { pool: "codex/7d", used: 30 }, { pool: "antigravity/gemini-weekly", used: 12 }] },
      { operator: null, used: [{ pool: "claude/7d", used: 1.2 }, { pool: "codex/7d", used: 0.6 }] },
    ],
    models: [],
  };
  return Object.assign(structuredClone(base), overrides);
}

export function makeThreadView(overrides = {}) {
  const base = {
    caller: "caller-ana-opaque-key-0001",
    thread: { workspace: WS_BUILD, thread: "thread-address" },
    model: { "provider-instance": "claudeAgent", model: "claude-opus-5-6" },
    label: {
      owner: { value: "storefront/checkout-epic", from: "thread-group" },
      "work-type": { value: "review", from: "thread" },
      operator: { value: "ana", from: "thread" },
    },
    budget: { id: "storefront/checkout-epic", name: "Checkout" },
    state: "held",
    "held-run": "run-4a19",
    running: false,
    blocked: {
      reasons: [
        { kind: "budget", text: "Checkout has used its 40% of Claude's week and 2.2% borrowed", pool: "claude/7d" },
      ],
      reopens: { at: "2027-03-10T09:00:00Z", about: false },
      "another-provider": {
        pool: { id: "antigravity/gemini-weekly", provider: "antigravity", name: "Gemini models", "full-name": "Antigravity's Gemini models" },
        "provider-instance": "antigravity",
        "provider-name": "Antigravity",
        model: "gemini-3.8-flash",
        "model-name": "Gemini 3.8 Flash",
        left: 25,
      },
      override: {
        amounts: [1, 3, 5],
        "reserve-left": 10,
        "minutes-for-each-percent": 70,
        until: "2027-03-10T09:00:00Z",
      },
      ask: {
        cost: 0.2,
        "worth-it": true,
        used: 1.3,
        "started-threads": 0,
      },
      need: null,
      "small-threads": null,
    },
    used: [
      {
        pool: { id: "claude/7d", provider: "claude", name: "Claude", "full-name": "Claude" },
        thread: 1.3,
        budget: { used: 42.2, share: 40 },
        cap: null,
        estimated: false,
        "read-at": "2027-03-07T09:58:10Z",
      },
    ],
    overrides: [],
    moved: null,
    continued: null,
    release: null,
  };
  return Object.assign(structuredClone(base), overrides);
}

/** Most tests of a thread's label are not about where it moves, and hear of no preview. */
const notPreviewed = () => ({ refused: { code: "invalid-call", message: "Broam has no such action." } });

/**
 * Runs a frontend `callOperation` through the real `src/backend.mjs` `invoke` and `resume`
 * functions, handing each `connection.call` to `onConnectionCall({ connection, action, payload })`.
 * By default validates outgoing payloads and stand-in Broam answers against
 * `docs/specifications/http-api.openapi.yml`.
 */
export function createBackendCallOperation(onConnectionCall, { validateSpec = true, allowOpenRefusalCode = false, labelPreview = notPreviewed } = {}) {
  return async function callOperation(operation, { target, input, signal }) {
    if (signal?.aborted) {
      throw Object.assign(new Error("Cancelled."), { code: "cancelled" });
    }
    if (target?.kind !== "controller") {
      throw Object.assign(new Error("Only controller target is allowed."), { code: "denied" });
    }
    const step1 = invoke({ operation, input });
    if (step1[0] === 2) {
      throw Object.assign(new Error(step1[1].message), { code: step1[1].code });
    }
    if (step1[0] === 0) return { callId: "call-direct", result: structuredClone(step1[1]) };
    const hostReq = step1[1];
    if (validateSpec) {
      try {
        validatePeoplePayload(hostReq.input.action, hostReq.input.payload);
      } catch (error) {
        if (error instanceof OpenApiContractError) recordedContractErrors.push(error);
        throw error;
      }
    }
    let outcome;
    try {
      outcome = hostReq.input.action === "label.preview" ? { result: await labelPreview(hostReq.input.payload) } : await onConnectionCall(hostReq.input, { signal });
    } catch (error) {
      outcome = { error: { code: error.code ?? "backend_failed", message: error.message } };
    }
    if (validateSpec && outcome && !outcome.error && Object.hasOwn(outcome, "result")) {
      try {
        validatePeopleAnswer(hostReq.input.action, outcome.result, { allowOpenRefusalCode });
      } catch (error) {
        if (error instanceof OpenApiContractError) recordedContractErrors.push(error);
        throw error;
      }
    }
    const step2 = resume(outcome);
    if (step2[0] === 2) {
      throw Object.assign(new Error(step2[1].message), { code: step2[1].code });
    }
    return { callId: "call-1", result: structuredClone(step2[1]) };
  };
}

/** Makes a provider of an overview one that was never read: nothing of it has a pool, and nobody knows what its models draw on. */
export function neverRead(overview, id, name, since) {
  const isOther = (pool) => !pool.startsWith(`${id}/`);
  const { division } = overview;
  division.pools = division.pools.filter((pool) => pool.provider !== id);
  division["other-windows"] = division["other-windows"].filter((window) => isOther(window.id));
  for (const one of [...division.budgets, division.reserve, ...division.caps]) one.pools = one.pools.filter(({ pool }) => isOther(pool));
  for (const one of [...overview["work-types"], ...overview.operators, ...overview.workspaces.flatMap(({ projects }) => projects)]) one.used = one.used.filter(({ pool }) => isOther(pool));
  overview["held-threads"] = overview["held-threads"].filter(({ pool }) => pool.provider !== id);
  overview.overrides = [];
  overview.ready = [];
  overview["unread-providers"] = [{ provider: { id, name }, since }];
  overview.models = [{ model: "claude-opus-5-6", requests: 41, "draws-on-a-pool": null, "has-a-price": true }, { model: "glm-5.2-air", requests: 212, "draws-on-a-pool": false, "has-a-price": true }];
  return overview;
}

export const createPageCallOperation = (handler, options) => createBackendCallOperation(installationCalls(handler), options);

/** Opens an environment's line, asks to disconnect it, and, unless told otherwise, confirms. */
export function disconnect(root, id, { confirm = true } = {}) {
  const button = (action) => root.querySelector(`[data-action="${action}"][data-workspace-id="${id}"]`);
  if (!button("ws-leave")) button("ws-open").click();
  button("ws-leave").click();
  if (confirm) button("ws-rm").click();
}
