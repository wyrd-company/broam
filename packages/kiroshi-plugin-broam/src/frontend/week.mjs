import { canExpectReset, openResetForm, renderResetForm, renderResetLine, resetExpected } from "./expected-reset.mjs";
import { canSeparate, renderSplitForm, renderSplitLines, separateSharesKey } from "./separate-shares.mjs";
import { expectsReset, forecastEnd, insideFirst, partOfWeek, stopTime } from "./providers.mjs";
// Providers' week headers (progress, forecast, reserve, short windows, promotions) and first-run view.
import { controlIdentityKey, createIcon, createProviderMark, patchChildren, patchWhenChanged, reuseButton, syncInputValue, syncSelectOptions } from "./dom.mjs";
import { dateValueOf, endOfDateValue, formatClockTime, formatDate, formatDurationUntil, formatShortTime, pct, resetName, describeClaim } from "./format.mjs";

/** What the promotion's form starts from, and follows while the person has not changed it. */
const promotionFields = (promotion) => ({
  factor: String(promotion?.factor ?? 2),
  untilDate: dateValueOf(promotion?.until ? new Date(promotion.until) : new Date(Date.now() + 7 * 86_400_000)),
});

/** Takes over what somebody else recorded meanwhile, and says so when the person had something else in the form. */
function rebasePromotion(promo, pool) {
  const next = JSON.stringify(pool.promotion);
  if (promo.recorded === next) return;
  const fields = promotionFields(pool.promotion);
  const wasChanged = promo.factor !== promo.base.factor || promo.untilDate !== promo.base.untilDate;
  Object.assign(promo, { recorded: next, base: fields, ...fields, error: wasChanged ? "The promotion changed since you saw it." : null });
}

export function renderWeekBar(ctx, pool, division) {
  const { h, reuseNode, state } = ctx;
  const reservePool = division.reserve.pools.find((rp) => rp.pool === pool.id);
  const reserveShare = reservePool?.share ?? division.reserve.share;
  const reserveLeft = reservePool?.left ?? null;
  // What would go unused is counted above what is left of the reserve, so the bar shows that.
  const stillReserved = reserveLeft ?? reserveShare;
  const notBegun = pool["began-at"] === null;
  const usedVal = pool.used;
  const evenPace = pool["even-pace"];
  const forecast = pool.forecast;

  const percent = (value) => pct(partOfWeek(pool, value));
  const summary = notBegun
    ? "week not begun"
    : usedVal === null
      ? "no reading"
      : `${pool.estimated ? "about " : ""}${percent(usedVal)} used${evenPace !== null ? `, even pace ${percent(evenPace)}` : ""}${
          forecast === null ? "" : forecast >= 100 ? ", forecast to run out" : `, forecast ${percent(forecast)}`
        }`;

  const end = pool["plan-until"];
  const time = !end ? null : expectsReset(pool) ? resetExpected(pool, Date.parse(state.overview.at))
    : "Resets in " + formatDurationUntil(end, Date.parse(state.overview.at));
  const tipItems = [
    h("strong", null, usedVal === null ? "No reading" : `${pool.estimated ? "About " : ""}${percent(usedVal)} used`),
    !notBegun && evenPace !== null ? h("span", null, `Even pace ${percent(evenPace)}`) : null,
    forecast !== null ? h("span", null, `Forecast ${percent(forecast)}`) : null,
    h("span", null, reserveShare ? `Reserve ${reserveLeft !== null ? `${percent(reserveLeft)} of ` : ""}${percent(reserveShare)}` : "No reserve"),
    pool["not-divided"] > 0 ? h("span", null, `${percent(pool["not-divided"])} not divided yet`) : null,
    time ? h("span", null, time) : null,
  ];

  const sig = `${pool.inside?.part}\0${summary}\0${reserveShare}\0${reserveLeft}\0${pool["not-divided"]}\0${time}`;
  return reuseNode(
    `pool-week:${pool.id}`,
    () => h("div", { class: "b-week", role: "img", tabindex: "0" }),
    (el) => {
      const unit = pool.inside ? (pool.inside.part == null ? " of its own limit" : " of " + division.pools.find((p) => p.id === pool.inside.pool)?.name + "’s week") : "";
      el.style.inlineSize = (pool.inside?.part ?? 100) + "%";
      const aria = `${pool.name}: ${summary}${unit}` + (expectsReset(pool) ? ", " + time : "");
      if (el.getAttribute("aria-label") !== aria) el.setAttribute("aria-label", aria);
      if (el._sig !== sig) {
        el._sig = sig;
        patchChildren(el, [
          h("i", { class: "b-track" }),
          stillReserved > 0 ? h("i", { class: "b-reserve", style: `inline-size:${Math.min(100, stillReserved)}%` }) : null,
          forecast !== null ? h("i", { class: "b-forecast", style: `inline-size:${Math.min(100, forecast)}%` }) : null,
          usedVal !== null
            ? h("i", {
                class: `b-used${pool.estimated ? " b-guess" : ""}`,
                style: `inline-size:max(${Math.min(100, usedVal)}%, ${notBegun || usedVal === 0 ? 0 : 3}px)`,
              })
            : null,
          !notBegun && evenPace !== null
            ? h("b", { style: `inset-inline-start:clamp(1px, ${Math.min(100, evenPace)}%, calc(100% - 1px))` })
            : null,
          h("span", { class: "b-tip", role: "tooltip" }, tipItems),
        ]);
      }
    },
  );
}

export function renderPromotion(ctx, pool, pools) {
  const { doc, h, root, reuseNode, state, canSendChange, getPress, hasOpenPress, startPress, mutationsDisabled, setPendingFocus, render, runAction } = ctx;
  const promo = state.promoForm?.poolId === pool.id ? state.promoForm : null;
  if (promo) rebasePromotion(promo, pool);
  const promoScope = `promo:${pool.id}`;
  const promoPress = getPress(promoScope);
  const promoBusy = promoPress?.stage === "saving" || promoPress?.stage === "checking";
  if (!promo) {
    return reuseButton(doc, h, reuseNode, `promo-btn-${pool.id}`, {
      className: "b-link",
      disabled: mutationsDisabled(),
      text: pool.promotion ? `${pool.promotion.factor}× until ${formatDate(pool.promotion.until)}` : "Add promotion",
      onclick: () => {
        const fields = promotionFields(pool.promotion);
        Object.assign(state, { resetForm: null, splitForm: null });
        // What a person works in does not close by itself, as when nothing in it is about to run out any more.
        state.columns.set(pool.id.split("/")[0], true);
        state.promoForm = { poolId: pool.id, recorded: JSON.stringify(pool.promotion), base: fields, ...fields, error: null };
        setPendingFocus(`promo-factor-${pool.id}`);
        render();
      },
    });
  }

  const factorNum = Number(promo.factor);
  const untilIso = endOfDateValue(promo.untilDate);
  const promoValid = untilIso !== null;
  const savePayload =
    promoValid && canSendChange() && !promoPress
      ? { pools, promotion: { factor: factorNum, until: untilIso } }
      : { disabled: true, pool: pool.id, factor: promo.factor, until: promo.untilDate };
  const saveKey = controlIdentityKey("promo-save", savePayload);

  const savePromo = async (event) => {
    event.preventDefault();
    if (!canSendChange() || hasOpenPress(promoScope)) return;
    const submitPayload = event.submitter?._payload ?? (promoValid ? { pools, promotion: { factor: factorNum, until: untilIso } } : null);
    if (!submitPayload) {
      promo.error = "Choose the last day.";
      render();
      return;
    }
    promo.error = null;
    const label = `${pool.name}: ${submitPayload.promotion.factor}× until ${formatDate(submitPayload.promotion.until)}`;
    await startPress({
      scopeKey: promoScope,
      action: "promotion.save",
      payload: submitPayload,
      label,
      summary: label,
      okFocus: () => [`promo-btn-${pool.id}`],
      onRefused: (refused) => {
        if (state.promoForm === promo) promo.error = refused.message;
      },
      onLocalError: (message) => {
        if (state.promoForm === promo) promo.error = message;
      },
    });
  };

  const factorSelect = reuseNode(
    `promo-factor-${pool.id}`,
    () => {
      const el = h("select", { class: "b-input", "data-focus": `promo-factor-${pool.id}`, "aria-label": `${pool.name}’s limit multiplier` });
      el.addEventListener("change", (e) => el._onChange?.(e));
      return el;
    },
    (el) => {
      const factors = [...new Set([1.5, 2, 3, Number(promo.base.factor)])].sort((a, b) => a - b);
      syncSelectOptions(h, el, factors.map((one) => [String(one), `${one}× limit`]), promo.factor);
      el._onChange = (e) => {
        promo.factor = e.currentTarget.value;
        render();
      };
    },
  );

  const untilInput = reuseNode(
    `promo-until-${pool.id}`,
    () => {
      const el = h("input", { type: "date", class: "b-input", "data-focus": `promo-until-${pool.id}`, "aria-label": "Last day" });
      el.addEventListener("input", (e) => el._onInput?.(e));
      return el;
    },
    (el) => {
      el.min = dateValueOf(new Date());
      syncInputValue(root, el, promo.untilDate);
      el._onInput = (e) => {
        promo.untilDate = e.currentTarget.value;
        render();
      };
    },
  );

  const inlineRow = reuseNode(`promo-inline:${pool.id}`, () => h("div", { class: "b-inline" }, factorSelect, h("span", null, "until"), untilInput));
  patchChildren(inlineRow, [factorSelect, inlineRow.children[1], untilInput]);

  const saveBtn = reuseButton(doc, h, reuseNode, saveKey, {
    type: "submit",
    className: "b-btn b-primary",
    attrs: { "data-action": "promo-save" },
    disabled: !canSendChange() || Boolean(promoPress),
    payload: promoValid ? { pools, promotion: { factor: factorNum, until: untilIso } } : null,
    iconName: promoBusy ? "loader-circle" : null,
    iconCls: promoBusy ? "spin" : "",
    text: promoPress?.stage === "checking" ? "Checking…" : promoPress?.stage === "saving" ? "Saving…" : "Save",
  });

  const cancelBtn = reuseButton(doc, h, reuseNode, `promo-cancel:${pool.id}`, {
    className: "b-btn b-ghost",
    focusId: null,
    disabled: promoBusy,
    text: "Cancel",
    onclick: () => {
      state.promoForm = null;
      setPendingFocus(`promo-btn-${pool.id}`);
      render();
    },
  });

  let removeBtn = null;
  if (pool.promotion) {
    const rmPayload = { pools };
    removeBtn = reuseButton(doc, h, reuseNode, controlIdentityKey("promo-remove", { ...rmPayload, removes: pool.promotion }), {
      className: "b-btn b-ghost b-danger",
      attrs: { "data-action": "promo-remove" },
      disabled: !canSendChange() || Boolean(promoPress),
      text: "Remove",
      onclick: () => {
        if (!canSendChange()) return;
        state.promoForm = null;
        void runAction({
          key: `promo-rm-${pool.id}`,
          action: "promotion.remove",
          payload: rmPayload,
          summary: `${pool.name}: promotion removed`,
          okFocus: () => [`promo-btn-${pool.id}`],
        });
      },
    });
  }

  const acts = reuseNode(`promo-acts:${pool.id}`, () => h("div", { class: "b-acts" }));
  patchChildren(acts, [saveBtn, cancelBtn, removeBtn]);

  const form = reuseNode(
    `promo-form:${pool.id}`,
    () => {
      const el = h("form", { class: "b-promo" });
      el.addEventListener("submit", (e) => el._onSubmit?.(e));
      el.addEventListener("keydown", (e) => {
        if (e.key === "Escape") el._onEscape?.();
      });
      return el;
    },
    (el) => {
      el._onSubmit = (e) => void savePromo(e);
      el._onEscape = () => {
        state.promoForm = null;
        setPendingFocus(`promo-btn-${pool.id}`);
        render();
      };
    },
  );
  const errEl = promo.error
    ? reuseNode(`promo-err:${pool.id}`, () => h("span", { class: "b-error", role: "alert" }), (el) => {
        if (el.textContent !== promo.error) el.textContent = promo.error;
      })
    : null;
  patchChildren(form, [inlineRow, errEl, acts]);
  return form;
}

/** Beside what would go unused: ready work was offered a part of it, and no environment began it. */
function poolLane(ctx, pool, column, division) {
  const { doc, h, reuseNode } = ctx;
  const { open } = column;
  const percent = (n) => pct(partOfWeek(pool, n));
  const stop = stopTime(pool, division);
  const warning = stop !== Infinity;
  const reading = pool.used == null ? "No reading" : (pool.estimated ? "About " : "") + percent(pool.used);
  const lane = reuseNode("week-lane:" + pool.id, () => h("div"));
  lane.className = "b-lane" + (warning ? " b-hot" : "") + (pool.inside ? " b-inner" : "");
  const label = pool.inside ? pool.name.replace(column.name + " ", "") : column.groups.length > 1 ? pool.name : null;
  const note = (text, icon = "clock") => h("span", { class: "b-note b-dim" }, createIcon(doc, icon), text);
  const outlook = warning
    ? note(stop === -Infinity ? "Down to the reserve" : "Reaches reserve " + formatShortTime(pool["reaches-reserve-at"]), "clock")
    : pool.forecast == null ? note("Not enough data")
    : pool.inside ? null
    : pool["above-reserve"] >= 0.5 ? note(pct(Math.round(pool["above-reserve"])) + " would go unused", "hourglass")
    : note("Lands at " + pct(Math.round(pool.forecast)), "circle-check");
  const part = pool.inside && (pool.inside.part == null ? "of its own limit" : "of " + percent(100));
  const week = renderWeekBar(ctx, pool, division);
  const expected = renderResetLine(ctx, column, pool);
  patchWhenChanged(lane, JSON.stringify([pool, open, label, stop, outlook?.textContent, expected?.textContent, part]), () => [
    h("div", { class: "b-figures" },
      label && h("span", { class: "b-pool-label" }, label),
      pool["began-at"] ? h("strong", null, reading, part || pool.used == null ? "" : " used") : "Week not begun",
      pool["began-at"] && part ? h("span", { class: "b-dim" }, part) : null,
      pool["is-new"] ? h("span", { class: "b-dim" }, "New") : null),
    week,
    !ctx.state.overview["limits-set"] && pool["before-measuring"] > 0 ? note("Before measuring " + percent(pool["before-measuring"])) : null,
    open && pool["has-models"] === false ? note("No model used lately counts toward this limit.") : null,
    pool["began-at"] ? outlook : null,
    pool.estimated ? note("Estimated" + (pool["read-at"] ? ", last read " + formatClockTime(pool["read-at"]) : "")) : null,
    open && pool.forecast != null && (warning || pool.inside || pool["above-reserve"] >= 0.5) ? h("span", { class: "b-sub" }, percent(pool.forecast) + forecastEnd(pool)) : null,
    expected,
    pool["resets-at"] && (!pool.inside || open) ? h("span", { class: "b-sub" }, "Resets " + formatShortTime(pool["resets-at"])) : null,
    open && !pool.inside ? pool.short.map((limit) => h("span", { class: "b-sub" }, limit.name, " ", limit.used == null ? "No reading" : pct(limit.used) + " used",
      limit["resets-at"] && " · Resets " + formatShortTime(limit["resets-at"]))) : null,
  ]);
  return lane;
}

export function renderProviderHead(ctx, column, division) {
  const { h, doc, reuseNode, state, render, isCurrent } = ctx;
  const { id, name, open, pools } = column;
  const head = reuseNode("provider:" + id, () => h("div", { class: "b-pool" }));
  const button = reuseButton(doc, h, reuseNode, "provider-open-" + id, {
    className: "b-pool-top",
    ariaExpanded: String(open),
    onclick: () => {
      state.columns.set(id, !open);
      if (open && state.resetForm?.provider === id) state.resetForm = null;
      if (open && state.splitForm?.provider === id) state.splitForm = null;
      render();
    },
    update: (el) => patchWhenChanged(el, JSON.stringify([name, open]), () => [
      createProviderMark(doc, id), doc.createTextNode(name), createIcon(doc, open ? "chevron-down" : "chevron-right"),
    ]),
  });
  const groups = column.groups.map((group) => {
    const block = reuseNode("pool-group:" + group[0].id, () => h("div"));
    patchChildren(block, group.filter((p) => open || insideFirst(p, division)).map((p) => poolLane(ctx, p, column, division)));
    return block;
  });
  const lanes = reuseNode("pool-lanes:" + id, () => h("div", { class: "b-lanes" }));
  patchChildren(lanes, groups);
  const details = [];
  let form;
  if (open) {
    for (const reset of column.resets) {
      const claim = isCurrent() && describeClaim(reset, division, state.overview.at);
      details.push(h("span", { class: "b-sub b-reset" }, reset.count, " ", resetName(reset), reset.count === 1 ? "" : "s",
        reset.refills?.length ? "" : " · Limit unknown", reset["expires-at"] ? " · Expires " + formatShortTime(reset["expires-at"]) : " · Does not expire",
        claim ? " · Claim " + claim.when + ". " + claim.why : ""));
    }
    for (const item of column.models) {
      details.push(h("span", { class: "b-sub" }, item.model, " · ", item.requests, item.requests === 1 ? " request" : " requests",
        item["draws-on-a-pool"] === null ? " · Limit unknown" : !item["draws-on-a-pool"] ? " · No limit" : "",
        !item["has-a-price"] ? " · No price" : ""));
    }
    for (const item of division["other-windows"].filter((one) => one.id.startsWith(id + "/"))) {
      details.push(h("span", { class: "b-sub" }, item.name, " · ", item.used == null ? "No reading" : pct(item.used) + " used",
        item["resets-at"] ? " · Resets " + formatShortTime(item["resets-at"]) : ""));
    }
    const count = column["accounts-left-out"];
    if (count) details.push(h("span", { class: "b-sub" }, count, count === 1 ? " other account" : " other accounts", " not measured"));
    if (pools.length) {
      const promotion = pools.find((p) => p.promotion)?.promotion ?? null;
      const ofPromotion = () => renderPromotion(ctx, { id: pools[0].id, name, promotion }, pools.map((p) => p.id));
      if (state.resetForm?.provider === id) form = renderResetForm(ctx, column);
      else if (state.splitForm?.provider === id) form = renderSplitForm(ctx, column);
      else if (state.promoForm?.poolId === pools[0].id) form = ofPromotion();
      if (!form) {
        form = reuseNode("provider-links:" + id, () => h("div", { class: "x-links" }));
        const link = (key, text, onclick) => reuseButton(doc, h, reuseNode, key, { className: "b-link", disabled: ctx.mutationsDisabled(), text, onclick });
        patchChildren(form, [
          canExpectReset(column) ? link("reset-add-" + id, "Expect a reset", () => openResetForm(ctx, column)) : null,
          ofPromotion(),
          canSeparate(column, state.overview) && !state.addForm && !state.editForm ? link(separateSharesKey(column), "Separate shares", () => {
            ctx.separateShares.open(column);
            state.columns.set(id, true);
            ctx.setPendingFocus("split-target-" + id);
            render();
          }) : null,
        ]);
      }
    }
  }
  const facts = reuseNode("provider-details:" + id, () => h("div"));
  patchWhenChanged(facts, JSON.stringify(details.map((el) => el.textContent)), () => details);
  const unread = column["unread-since"] && reuseNode("unread:" + id, () => h("span", { class: "b-sub" }), (el) => {
    el.textContent = "Not read yet · Since " + formatShortTime(column["unread-since"]);
  });
  patchChildren(head, [button, unread || lanes, details.length ? facts : null, ...(open ? renderSplitLines(ctx, column) : []), form]);
  return head;
}
