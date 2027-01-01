// Styles for the Broam Kiroshi plugin, derived from the approved prototype (`broam.css`)
// and scoped inside a Shadow DOM. Uses only T3 Code's theme CSS variables for color.

export const STYLES = `
:host {
  color: var(--foreground, #18181b);
  font-family: inherit;
}
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
button { background: none; border: 0; padding: 0; margin: 0; color: inherit; font: inherit; }
input, select, textarea { font: inherit; color: inherit; }
.i { inline-size: 16px; block-size: 16px; flex: none; display: inline-block; }

.broam {
  display: block;
  inline-size: 100%;
  container: page / inline-size;
  --b-track: color-mix(in srgb, var(--foreground, #18181b) 11%, transparent);
  --b-forecast: color-mix(in srgb, var(--primary, #2563eb) 34%, transparent);
  --b-hatch: repeating-linear-gradient(135deg, color-mix(in srgb, var(--foreground, #18181b) 42%, transparent) 0 1.5px, transparent 1.5px 5px);
  --b-edge: color-mix(in srgb, var(--foreground, #18181b) 26%, transparent);
  font-size: 14px;
  line-height: 20px;
  color: var(--foreground, #18181b);
  padding-block-end: var(--b-toast-clearance, 0px);
}
.broam :is(p, h2, h3, ul, ol) { margin: 0; padding: 0; }
.broam :is(ul, ol) { list-style: none; }
.broam h2 { font-size: 14px; font-weight: 600; line-height: 20px; }
.b-dim { color: var(--muted-foreground, #71717a); }
.b-sub { font-size: 12px; line-height: 17px; color: var(--muted-foreground, #71717a); }
.b-num { font-variant-numeric: tabular-nums; white-space: nowrap; }
.b-warning { color: var(--warning-foreground, #b45309); }
.b-error { color: var(--error-foreground, var(--destructive-foreground, #b91c1c)); }
.b-success { color: var(--success-foreground, #15803d); }
.b-info { color: var(--info-foreground, #1d4ed8); }
.b-muted { color: var(--muted-foreground, #71717a); }
.b-grow { flex: 1; min-inline-size: 0; overflow-wrap: anywhere; }
.b-end { margin-inline-start: auto; }
.b-gap { inline-size: 97px; }
.b-sr { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.b-hint { font-size: 12px; line-height: 17px; color: var(--muted-foreground, #71717a); }
.b-lead { max-inline-size: 70ch; }
.b-line { display: flex; gap: 7px; align-items: flex-start; font-size: 13px; line-height: 18px; }
.b-line .i { inline-size: 14px; block-size: 14px; margin-block-start: 2px; }

.b-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-block-size: 28px; padding: 3px 10px; border-radius: 8px;
  border: 1px solid var(--b-edge, var(--input, #d4d4d8));
  background: var(--popover, var(--background, #fff));
  color: var(--foreground, #18181b);
  font: inherit; font-size: 13px; font-weight: 500; line-height: 18px;
  white-space: nowrap; cursor: pointer; flex: none;
}
.b-btn:hover:not(:disabled, [aria-disabled="true"]) { background: color-mix(in srgb, var(--foreground, #18181b) 5%, var(--popover, var(--background, #fff))); }
.b-btn .i { inline-size: 14px; block-size: 14px; }
.b-primary { background: var(--primary, #2563eb); border-color: var(--primary, #2563eb); color: var(--primary-foreground, #fff); }
.b-primary:hover:not(:disabled, [aria-disabled="true"]) { background: color-mix(in srgb, var(--primary, #2563eb) 88%, var(--foreground, #18181b)); }
.b-ghost { border-color: transparent; background: transparent; }
.b-danger { color: var(--error-foreground, var(--destructive-foreground, #b91c1c)); }
.b-square { padding: 0; inline-size: 28px; }
.b-btn:is(:disabled, [aria-disabled="true"]) { opacity: .55; cursor: default; }
.b-btn[aria-busy="true"] { opacity: 1; }
.b-cell:disabled { cursor: default; }
:is(.b-btn, .b-cell, .b-name, .b-line-btn, .b-week, .d-edge, .d-num, .d-where button, .b-link, .b-switch, .w-amount, .w-label):focus-visible {
  outline: 2px solid var(--ring, #2563eb);
  outline-offset: 1px;
}
:is([data-focus="details-head"], [data-focus="details-override-head"], [data-focus="details-active-override-head"], [data-focus^="section-"][data-focus$="-head"]):focus-visible {
  outline: 2px solid var(--ring, #2563eb);
  outline-offset: 2px;
  border-radius: 6px;
}
:is([data-focus="details-head"], [data-focus="details-override-head"], [data-focus="details-active-override-head"], [data-focus^="section-"][data-focus$="-head"]):focus:not(:focus-visible) {
  outline: none;
}
.b-acts { display: inline-flex; gap: 6px; align-items: center; flex-wrap: wrap; }

.b-alert {
  display: flex; gap: 10px; align-items: center; padding: 9px 12px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--warning, #d97706) 34%, transparent);
  background: color-mix(in srgb, var(--warning, #d97706) 8%, transparent);
  margin-block-end: 14px;
}
.b-alert > .i { color: var(--warning-foreground, #b45309); }
.b-alert p { flex: 1; }
.b-alert b { font-weight: 600; }
.b-plan {
  border-color: color-mix(in srgb, var(--info, #2563eb) 34%, transparent);
  background: color-mix(in srgb, var(--info, #2563eb) 6%, transparent);
}
.b-plan > .i { color: var(--info-foreground, #1d4ed8); }
.b-alert-error {
  border-color: color-mix(in srgb, var(--error, var(--destructive, #dc2626)) 34%, transparent);
  background: color-mix(in srgb, var(--error, var(--destructive, #dc2626)) 8%, transparent);
}
.b-alert-error > .i { color: var(--error-foreground, var(--destructive-foreground, #b91c1c)); }

@media (prefers-reduced-motion: no-preference) {
  .spin { animation: b-spin 1.1s linear infinite; }
  @keyframes b-spin { to { rotate: 360deg; } }
}

/* A week */
.b-week { position: relative; block-size: 20px; border-radius: 6px; }
.b-week > :is(i, b) { position: absolute; inset-block: 4px; inset-inline-start: 0; border-radius: 99px; }
.b-week .b-track { inset-inline: 0; background: var(--b-track); }
.b-week .b-reserve { inset-inline: auto 0; background: var(--b-hatch); border-radius: 0 99px 99px 0; border-inline-start: 2px solid var(--background, #fff); }
.b-week .b-forecast { background: var(--b-forecast); }
.b-week .b-used { background: var(--primary, #2563eb); }
.b-week .b-guess { background: repeating-linear-gradient(90deg, var(--primary, #2563eb) 0 5px, var(--b-forecast) 5px 8px); }
.b-week > b { inline-size: 2px; inset-block: 1px; background: var(--foreground, #18181b); translate: -1px 0; box-shadow: 0 0 0 2px var(--background, #fff); }
.b-tip {
  position: absolute; z-index: 30; inset-block-start: calc(100% + 4px); inset-inline-start: 0;
  display: none; flex-direction: column; gap: 1px; inline-size: max-content; max-inline-size: 260px;
  padding: 8px 11px; border-radius: 10px;
  background: var(--popover, var(--background, #fff)); border: 1px solid var(--border, #e4e4e7);
  box-shadow: 0 10px 28px -10px rgb(0 0 0 / 40%);
  font-size: 12px; line-height: 17px; color: var(--muted-foreground, #71717a); font-weight: 400; text-align: start; white-space: normal;
}
.b-tip strong { color: var(--foreground, #18181b); font-weight: 600; }
.b-week:hover .b-tip, .b-week:focus-visible .b-tip { display: flex; }
.b-pool { display: flex; flex-direction: column; gap: 3px; min-inline-size: 0; font-weight: 400; text-align: start; }
.b-pool-top { display: flex; align-items: center; gap: 7px; }
.b-pool-top b { font-weight: 600; }
.b-pool-top .b-num { margin-inline-start: auto; font-weight: 500; }
.b-note, .b-state { display: inline-flex; gap: 5px; align-items: flex-start; font-size: 13px; line-height: 18px; }
.b-note .i, .b-state .i { inline-size: 14px; block-size: 14px; margin-block-start: 2px; }
.b-state { font-size: 12px; line-height: 17px; }
.b-state .i { inline-size: 13px; block-size: 13px; }
.b-pools { display: grid; grid-template-columns: repeat(var(--cols, 3), minmax(0, 1fr)); gap: 20px 32px; }

/* The table */
.b-table { inline-size: 100%; border-collapse: collapse; table-layout: fixed; }
.b-table :is(th, td) { text-align: start; vertical-align: top; padding: 0; font-weight: 400; }
.b-table thead :is(th, td) { padding: 0 14px 14px 10px; }
.b-table thead .b-corner { padding-inline-start: 0; }
.b-corner span { display: block; }
.b-corner span:first-child { font-weight: 500; }
.b-corner .b-dim { font-size: 12px; line-height: 17px; }
.b-table thead .b-share-head { padding: 0 8px 14px 0; font-size: 13px; color: var(--muted-foreground, #71717a); }
.b-table .b-share-cell { padding: 5px 0 0; }
.b-table tbody tr > * { border-block-start: 1px solid var(--border, #e4e4e7); }
.b-table tbody th[scope="row"] { padding: 7px 8px 7px 0; }
.b-table .b-sub-row { padding-inline-start: 16px !important; }
.b-table tbody tr:has(> .b-sub-row) > * { border-block-start-color: transparent; }
.b-table tbody td { padding: 2px 6px 2px 0; position: relative; }
.b-table tbody tr.b-under > * { border-block-start: 0; padding: 0; }
.b-under .d-says { padding: 2px 0 14px 22px; }
.b-name { font: inherit; font-weight: 500; cursor: pointer; text-align: start; border-radius: 4px; }
.b-name:hover { text-decoration: underline; text-underline-offset: 3px; }
.b-twist { display: inline-flex; align-items: center; gap: 4px; margin-inline-start: -4px; vertical-align: top; }
.b-twist .i { inline-size: 14px; block-size: 14px; color: var(--muted-foreground, #71717a); }
.b-plain { font-weight: 500; }
.b-dim > .b-plain { font-weight: 400; }
.b-count { display: inline-block; margin-inline-start: 7px; font-size: 12px; color: var(--warning-foreground, #b45309); white-space: nowrap; }
.b-count.b-muted { color: var(--muted-foreground, #71717a); }
.b-cell {
  position: relative; display: grid; gap: 3px; inline-size: 100%; max-inline-size: 250px;
  padding: 5px 28px 6px 10px; border-radius: 8px; font: inherit; text-align: start;
  cursor: pointer; justify-items: start;
}
.b-still { cursor: default; }
.b-typing { padding-inline-end: 6px; }
.b-cell:not(.b-still, :disabled):hover { background: color-mix(in srgb, var(--foreground, #18181b) 5%, transparent); }
.b-pen { position: absolute; inset-inline-end: 9px; inset-block-start: 8px; inline-size: 13px; block-size: 13px; color: var(--muted-foreground, #71717a); opacity: .45; }
:is(.b-cell:hover, .b-cell:focus-visible) .b-pen { opacity: 1; }
.b-cell:disabled .b-pen { opacity: 0; }
@media (hover: none) { .b-pen { opacity: .65; } .b-cell:disabled .b-pen { opacity: 0; } }
.b-mini { position: relative; display: block; inline-size: 100%; block-size: 5px; margin-block: 3px; border-radius: 99px; background: var(--b-track); }
.b-mini > i { position: absolute; inset-block: 0; inset-inline-start: 0; background: var(--primary, #2563eb); border-radius: 99px; }
.b-mini > .b-mini-f { background: var(--b-forecast); }
.b-mini > b { position: absolute; inset-block: -3px; inline-size: 1.5px; background: var(--foreground, #18181b); box-shadow: 0 0 0 1px var(--background, #fff); translate: -1px 0; }
.b-mini > u { position: absolute; inset-block: 0; inset-inline-start: calc(100% + 2px); max-inline-size: 22px; background: var(--info, #2563eb); border-radius: 0 99px 99px 0; text-decoration: none; }
.b-mini:has(> u) > i { border-start-end-radius: 0; border-end-end-radius: 0; }
.b-divider th { padding: 26px 0 8px !important; border: 0 !important; display: table-cell; }
.b-divider th > span { font-weight: 600; }
.b-divider .b-btn { float: inline-end; }
.b-nest { padding: 0 0 12px 18px !important; border: 0 !important; }
.b-empty { color: var(--muted-foreground, #71717a); max-inline-size: 66ch; }
.b-table td.b-empty { padding: 10px 0; }

/* A number that turns into a field */
.b-field {
  display: inline-flex; align-items: center; inline-size: 82px; min-block-size: 30px;
  border: 1px solid var(--b-edge); border-radius: 8px;
  background: var(--background, #fff); padding-inline-end: 9px;
  color: var(--muted-foreground, #71717a); font-size: 14px;
}
.b-field input {
  flex: 1; min-inline-size: 0; border: 0; outline: 0; background: transparent;
  color: var(--foreground, #18181b); font: inherit; font-variant-numeric: tabular-nums;
  padding: 4px 4px 4px 9px;
}
.b-field:focus-within { outline: 2px solid var(--ring, #2563eb); outline-offset: -1px; }
.b-field:has([aria-invalid="true"]) { border-color: var(--error, var(--destructive, #dc2626)); }
.b-field:has([aria-invalid="true"]):focus-within { outline-color: var(--error, var(--destructive, #dc2626)); }
.d-field { inline-size: 68px; min-block-size: 28px; padding-inline-end: 7px; }
.d-field input { padding: 3px 2px 3px 7px; }
.d-num {
  display: inline-flex; white-space: nowrap; align-items: center; min-block-size: 24px; margin-inline: -5px; padding: 1px 5px;
  border-radius: 6px; font: inherit; font-weight: 600; font-variant-numeric: tabular-nums;
  cursor: pointer; text-decoration: underline dotted color-mix(in srgb, currentColor 55%, transparent); text-underline-offset: 4px;
}
.d-num:hover:not(:disabled) { background: color-mix(in srgb, var(--foreground, #18181b) 9%, transparent); }
.d-still, .d-num:disabled { text-decoration: none; cursor: default; }

/* The week as one bar */
.d-wrap { margin-block-end: 26px; }
.d-wrap:has(> .d-says) { margin-block-end: 14px; }
.d-wrap:has(+ .b-place) { margin-block-end: 14px; }
.d-wrap > header { display: flex; align-items: center; gap: 8px 14px; flex-wrap: wrap; min-block-size: 30px; margin-block-end: 9px; }
.d-where { display: inline-flex; padding: 2px; border-radius: 9px; background: color-mix(in srgb, var(--foreground, #18181b) 6%, transparent); }
.d-where button {
  position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  min-inline-size: 30px; min-block-size: 26px; padding-inline: 8px; border-radius: 7px;
  font-size: 12px; font-weight: 500;
  color: color-mix(in srgb, var(--muted-foreground, #71717a) 70%, var(--foreground, #18181b));
  cursor: pointer;
}
.d-where [aria-pressed="true"] {
  background: var(--background, #fff); color: var(--foreground, #18181b);
  box-shadow: 0 1px 2px rgb(0 0 0 / 16%), 0 0 0 1px var(--border, #e4e4e7);
}
.d-dot { position: absolute; inset-block-start: 3px; inset-inline-end: 3px; inline-size: 6px; block-size: 6px; border-radius: 50%; background: var(--info, #2563eb); }
.d-wrap header h2 { position: absolute; clip-path: inset(50%); inline-size: 1px; }
.d-says:empty { display: none; }
.d-layout { --pitch: 17px; display: grid; grid-template-columns: 166px minmax(0, 1fr); }
.d-gut { display: flex; flex-direction: column; justify-content: end; padding-block-end: 9px; color: var(--muted-foreground); font-size: 12px; }
.d-gut span { display: flex; align-items: center; gap: 7px; min-block-size: var(--pitch); line-height: var(--pitch); }
.d-bar, .d-inner { display: flex; gap: 3px; min-inline-size: 0; }
.d-part { position: relative; display: flex; flex-direction: column; justify-content: end; min-inline-size: 0; flex: 1 1 0; }
.d-leaf { position: relative; container: leaf / inline-size; block-size: calc(75px + var(--lanes) * var(--pitch)); background: var(--b-block); border-radius: 6px; }
@container page (width < 1100px) {
  .d-layout:not(.d-phone) { grid-template-columns: 24px minmax(0,1fr); }
  .d-gut span { font-size: 0; }
}
.d-bar:not(.d-tall) .d-leaf:not(.d-top) { display: flex; flex-direction: column; flex: auto; }
.d-bar:not(.d-tall) .d-text { position: relative; inset: auto; margin: 7px 10px 0 11px; }
.d-bar:not(.d-tall) .d-top .d-text { margin-block-start: 0; }
.d-bar:not(.d-tall) .d-leaf:not(.d-top) { block-size: auto; min-block-size: calc(75px + var(--lanes) * var(--pitch)); padding-block-end: calc(10px + var(--lanes) * var(--pitch)); }
.d-one .d-bar:not(.d-tall) .d-leaf:not(.d-top) { display: grid; grid-template-rows: repeat(var(--lanes), 1fr); min-block-size: max(143px, calc(72px * var(--lanes))); padding-block-end: 0; }
.d-one .d-bar:not(.d-tall) .d-lanes { display: contents; }
.d-one .d-bar:not(.d-tall) .d-lane { block-size: auto; grid-column: 1; }
.d-one .d-bar:not(.d-tall) .d-lane:first-child { grid-row: 1; }
.d-one .d-bar:not(.d-tall) .d-leaf:not(.d-top) .d-text { grid-area: 1 / 1; align-self: start; padding-block-end: 30px; }
.d-one .d-bar:not(.d-tall) .d-res .d-text { grid-row: 1 / -1; }
.d-inner { flex: 1; }
.d-tall .d-inner { flex-basis: auto; }
.d-top { block-size: auto; min-block-size: 25px; margin-block-end: 3px; }
.d-un { background: color-mix(in srgb, var(--foreground) 4%, var(--background)); box-shadow: inset 0 0 0 1px var(--border); }
.d-res { background: var(--b-hatch), var(--b-block); }
.d-res .d-text > * { background: var(--background); border-radius: 5px; padding-inline: 4px; }
.d-new > .d-leaf, .d-own { box-shadow: inset 0 0 0 1.5px var(--b-ink); }
.d-text { position: absolute; inset: 7px 10px auto 11px; display: flex; flex-direction: column; align-items: start; font-size: 13px; line-height: 18px; }
.d-top .d-text { position: relative; inset: auto; margin-inline: 11px; flex-direction: row; align-items: center; gap: 9px; }
.d-name { font-weight: 500; hyphens: auto; max-inline-size: 100%; }
.d-lanes { position: absolute; inset: auto 9px 9px 11px; }
.d-lane { display: flex; align-items: center; gap: 4px; block-size: var(--pitch); }
.d-track { position: relative; block-size: 5px; border-radius: 3px; background: var(--b-track); }
.d-track > i { position: absolute; inset: 0 auto 0 0; background: var(--b-ink); border-radius: 3px; }
.d-track > b { position: absolute; inset-block: -3px; inline-size: 2px; translate: -1px 0; background: var(--foreground); box-shadow: 0 0 0 1px var(--b-block); }

.d-one .d-gut { padding: 28px 0 0; }
.d-one .d-gut span { flex: 1; }
.d-one .d-lanes { inset: 0; display: flex; flex-direction: column; border-radius: inherit; overflow: clip; }
.d-one .d-lane { position: relative; flex: 1; }
.d-one .d-lane + .d-lane { border-block-start: 2px solid var(--background); }
.d-one .d-track { block-size: 100%; background: transparent; }
.d-one .d-track > i { border-radius: 0; background: var(--b-soft); }
.d-one .d-hot .d-track > i { background: color-mix(in srgb, var(--warning) 34%, var(--background)); }
.d-one .d-track > b { inset-block: auto 0; block-size: 10px; box-shadow: none; }
.d-lane em { position: absolute; inset: auto auto 8px 11px; font-style: normal; font-size: 12px; }
@container leaf (width < 105px) {
  .d-text { inset-inline: 5px; }
  .d-lane em { display: none; }
}
@container leaf (width < 75px) {
  .d-name { display: none; }
  .d-text { align-items: center; inset-inline: 0; }
  .d-lanes { inset-inline: 2px; }
}
@container leaf (width < 55px) {
  .d-text:has(.d-num) { display: none; }
}
.d-typing { z-index: 6; }
.d-typing .d-text { background: var(--background); inline-size: fit-content; border-radius: 6px; }
.d-edge {
  position: absolute; z-index: 3; inset-block: 0; inset-inline-end: -14px; inline-size: 25px;
  cursor: ew-resize; touch-action: none; border-radius: 6px;
}
.d-edge::after {
  content: ""; position: absolute; inset-inline-start: 10px; inset-block: 22%; inline-size: 5px;
  border-radius: 99px; background: var(--foreground, #18181b); box-shadow: 0 0 0 2px var(--background, #fff); opacity: .62;
}
.d-edge:is(:hover, :focus-visible, :active)::after { opacity: 1; inset-block: 8%; }
.d-edge:disabled { cursor: default; }
.d-edge:disabled::after { opacity: 0; }
.d-part:has(> .d-edge:focus-visible) { z-index: 4; }
.d-has > .d-edge::after { inset-block: 4px auto; block-size: 20px; }
.d-has > .d-edge { inset-block: 0 auto; block-size: 28px; }
.d-back { inset-inline: -14px auto; }
.d-shut:not(.d-tall) .d-back { inset-inline-start: 6px; }
.d-shut:not(.d-tall) > .d-part:nth-last-child(3) > .d-edge { inset-inline-end: 0; }
.d-shut:not(.d-tall) .d-res .d-text { padding-inline-start: 34px; }
.d-shut.d-tall .d-back { inset-block-start: -13px; inset-inline-end: 30%; }
.d-phone { --pitch: 13px; display: block; }
.d-tall, .d-tall .d-inner { flex-direction: column; }
.d-tall { min-block-size: calc(var(--parts) * 80px); }
.d-tall .d-part { flex-basis: auto; }
.d-tall .d-leaf:not(.d-top) { flex: auto; display: grid; align-items: center; grid-template-columns: 43% minmax(0, 1fr); gap: 5px; padding: 8px 11px; min-block-size: 64px; block-size: auto; }
.d-tall .d-leaf:not(.d-top) .d-text, .d-tall .d-lanes { position: static; grid-row: 1; min-inline-size: 0; }
.d-tall .d-text { grid-column: 1; }
.d-tall .d-lanes { grid-column: 2; }
.d-tall .d-res { min-block-size: 44px; }
.d-tall .d-res .d-text { grid-column: 1 / -1; flex-direction: row; align-items: center; gap: 6px; }
.d-one .d-tall .d-lanes { grid-column: 1 / -1; position: absolute; }
.d-one .d-tall .d-leaf:not(.d-top) { min-block-size: max(66px, calc(var(--lanes) * 36px)); }
.d-one .d-tall .d-text { position: relative !important; inset: auto; }
.d-one .d-tall em { inset: auto 10px auto auto; }
.d-tall .d-edge { inset: auto auto -13px 50%; translate: -50% 0; inline-size: 84px; block-size: 25px; cursor: ns-resize; }
.d-tall .d-edge::after, .d-tall .d-edge:is(:hover,:focus-visible,:active)::after { inset: 10px 16px auto; block-size: 5px; inline-size: auto; }
.d-tall .d-has > .d-edge { inset-inline-start: 85%; }
.d-tall .d-back { inset-block: -13px auto; }
.d-strip { display: none; gap: 2px; block-size: 18px; }
.d-strip i { flex: 1 1 0; min-inline-size: 0; border-radius: 3px; background: var(--b-soft); }
.d-strip .d-epic { background: var(--b-ink); }
.d-strip .d-un { background: var(--b-track); }
.d-strip .d-res { background: var(--b-hatch); }
.d-strip .d-new { background: var(--foreground); }
.d-says { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px 20px; min-block-size: 28px; margin-block-start: 9px; font-size: 13px; line-height: 19px; }
.d-lines { flex: 1 1 340px; display: grid; gap: 3px; max-inline-size: 92ch; }
.d-lines b { font-weight: 600; }
.d-says > p { flex: 1 1 300px; }
.d-wrap > .d-says { min-block-size: 32px; }
.b-under .d-says { margin-block-start: 0; }

/* Forms that open in place */
.b-place { margin-block: 4px 20px; padding: 14px; border-radius: 12px; border: 1px solid var(--b-edge); background: var(--card, var(--background, #fff)); }
.b-place-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr); gap: 16px 28px; align-items: start; }
.b-fields { display: grid; gap: 14px; }
.b-place > footer { margin-block-start: 14px; }
.b-place .d-says { padding: 0; margin-block-start: 8px; }
.b-share-line { display: flex; align-items: center; gap: 10px; }
.b-says { display: grid; gap: 2px; font-size: 13px; line-height: 19px; }
.b-adding { display: block !important; }
.b-adding .b-place { margin-block: 2px 8px; }
.b-new-limit { margin-block: 0 8px; }

.v-box { border: 1px solid var(--b-edge); border-radius: 10px; overflow: hidden; background: var(--background, #fff); }
.v-wrong { border-color: var(--error, var(--destructive, #dc2626)); }
.v-find { display: flex; align-items: center; gap: 8px; padding-inline: 11px; border-block-end: 1px solid var(--border, #e4e4e7); }
.v-find .i { inline-size: 14px; block-size: 14px; }
.v-find input { flex: 1; min-inline-size: 0; min-block-size: 36px; border: 0; outline: 0; background: transparent; color: inherit; font: inherit; }
.v-box:focus-within { outline: 2px solid var(--ring, #2563eb); outline-offset: -1px; }
.v-list { max-block-size: 292px; overflow: auto; padding: 5px !important; }
.v-list label { display: flex; align-items: center; gap: 9px; min-block-size: 30px; padding: 3px 8px; border-radius: 7px; cursor: pointer; }
.v-list label:hover { background: color-mix(in srgb, var(--foreground, #18181b) 5%, transparent); }
.v-list label:has(:disabled) { cursor: default; }
.v-list .i { inline-size: 14px; block-size: 14px; }
.v-name { flex: 0 0 auto; max-inline-size: 45%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.v-sub label { padding-inline-start: 32px; }
.v-note { flex: 1 1 0; min-inline-size: 0; margin-inline-start: auto; font-size: 12px; line-height: 16px; color: var(--muted-foreground, #71717a); text-align: end; }
.v-note.b-warning { color: var(--warning-foreground, #b45309); }
.v-head { padding: 9px 8px 3px; font-size: 12px; color: var(--muted-foreground, #71717a); }
.v-none { padding: 10px 8px; color: var(--muted-foreground, #71717a); }
.v-list input { inline-size: 16px; block-size: 16px; margin: 0; flex: none; accent-color: var(--primary, #2563eb); }

/* Lists and sections */
.b-more { display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr); gap: 0 44px; margin-block-start: 12px; }
.b-section { padding-block-start: 26px; scroll-margin-block-start: 4px; }
.b-section > header { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-block-size: 28px; margin-block-end: 4px; }
.b-list > li { display: flex; align-items: center; gap: 10px; padding-block: 8px; border-block-start: 1px solid var(--border, #e4e4e7); min-block-size: 44px; }
.b-list .b-grow { display: grid; gap: 1px; }
.b-list .b-grow b { font-weight: 500; }
.b-list .b-grow > .b-dim, .b-list > li > .b-dim { font-size: 13px; line-height: 18px; }
.b-list .b-dim > .i { inline-size: 13px; block-size: 13px; display: inline; vertical-align: -2px; margin-inline-end: 4px; }
.b-line-btn { display: flex; align-items: center; gap: 10px; inline-size: 100%; text-align: start; border-radius: 8px; cursor: pointer; padding: 4px 6px; margin: -4px -6px; }
.b-line-btn:hover { background: color-mix(in srgb, var(--foreground, #18181b) 5%, transparent); }
.b-order { inline-size: 20px; text-align: center; font-variant-numeric: tabular-nums; color: var(--muted-foreground, #71717a); }
.b-tools { display: inline-flex; align-items: center; margin-inline-start: auto; }
.b-uses { display: inline-grid; grid-auto-flow: column; grid-auto-columns: 76px; gap: 8px; font-variant-numeric: tabular-nums; font-size: 13px; }
.b-uses > span { display: inline-flex; gap: 6px; align-items: center; white-space: nowrap; }
.b-small { inline-size: 100%; border-collapse: collapse; }
.b-small :is(th, td) { font-weight: 400; text-align: start; padding: 7px 8px 7px 0; border-block-start: 1px solid var(--border, #e4e4e7); font-variant-numeric: tabular-nums; }
.b-small thead th { color: var(--muted-foreground, #71717a); font-size: 12px; }
.b-small thead th > * { display: inline; vertical-align: -2px; margin-inline-end: 5px; }
.b-code { display: flex; align-items: center; gap: 4px; padding: 2px 2px 2px 10px; border-radius: 8px; background: color-mix(in srgb, var(--foreground, #18181b) 6%, transparent); inline-size: fit-content; max-inline-size: 100%; }
.b-code code { font: 12px/18px ui-monospace, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
.b-join { display: grid; gap: 10px; max-inline-size: 66ch; }
.b-first .b-pools { margin-block: 18px 4px; }
.b-first .d-wrap { margin-block-start: 14px; }

/* An estimate / budget course */
.b-est { padding-block: 10px 4px; }
.b-est-top { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.b-est-top b { font-weight: 600; }
.b-est-top .b-dim { font-size: 13px; }
.b-est-bar { position: relative; display: flex; gap: 0; block-size: 12px; margin-block: 8px 8px; }
.b-est-bar > i { position: relative; }
.b-est-bar > i:nth-of-type(2) { border-start-start-radius: 3px; border-end-start-radius: 3px; }
.b-est-bar > .b-est-track { position: absolute; inset-block: 0; inset-inline-start: 0; background: var(--b-track); border-radius: 3px; }
.b-est-bar > s { position: absolute; inset-block: -2px; inline-size: 2px; background: var(--muted-foreground, #71717a); box-shadow: 0 0 0 1px var(--background, #fff); }
.b-p1 { background: var(--primary, #2563eb); }
.b-p2 { background: color-mix(in srgb, var(--primary, #2563eb) 66%, var(--background, #fff)); }
.b-p3 { background: color-mix(in srgb, var(--primary, #2563eb) 38%, var(--background, #fff)); }
.b-p4 { background: color-mix(in srgb, var(--primary, #2563eb) 16%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--primary, #2563eb) 55%, transparent); }
.b-est-bar > b { position: absolute; inset-block: -4px; inline-size: 2px; background: var(--foreground, #18181b); box-shadow: 0 0 0 1.5px var(--background, #fff); translate: -1px 0; }
.b-key { display: flex; flex-wrap: wrap; gap: 2px 16px; font-size: 12px; color: var(--muted-foreground, #71717a); }
.b-key li { display: inline-flex; gap: 6px; align-items: center; }
.b-key i { inline-size: 10px; block-size: 10px; border-radius: 2px; }
.b-key b { color: var(--foreground, #18181b); font-weight: 500; }

/* Fields & toast & detail */
.b-f { display: grid; gap: 6px; border: 0; padding: 0; margin: 0; min-inline-size: 0; }
.b-f > :is(label, legend) { font-weight: 500; padding: 0; margin-block-end: 6px; }
.b-f > label { margin: 0; }
.b-f > .b-error { display: flex; gap: 6px; font-size: 13px; line-height: 18px; }
.b-f > .b-error .i { inline-size: 14px; block-size: 14px; margin-block-start: 2px; }
.b-input { min-block-size: 34px; border-radius: 8px; border: 1px solid var(--b-edge); background: var(--background, #fff); color: var(--foreground, #18181b); font: inherit; padding: 5px 10px; inline-size: 100%; }
.b-input:focus-visible { outline: 2px solid var(--ring, #2563eb); outline-offset: -1px; }
.b-input[aria-invalid="true"] { border-color: var(--error, var(--destructive, #dc2626)); }
.b-inline { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.b-inline .b-input { inline-size: auto; }
.b-toasts {
  position: fixed; z-index: 40;
  inset-block-end: calc(env(safe-area-inset-bottom, 0px) + 16px);
  inset-inline-start: 50%; translate: -50% 0;
  display: flex; flex-direction: column-reverse; align-items: center; gap: 6px;
  max-inline-size: calc(100vw - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 32px);
  pointer-events: none;
}
.b-toasts > * { pointer-events: auto; }
.b-toast {
  min-block-size: 40px;
  display: flex; gap: 10px; align-items: center; padding: 5px 7px 5px 14px; border-radius: 12px;
  background: var(--popover, var(--background, #fff)); border: 1px solid var(--border, #e4e4e7);
  box-shadow: 0 14px 34px -12px rgb(0 0 0 / 45%); max-inline-size: 100%;
}
.b-toast > span { flex: 1; min-inline-size: 0; }
.b-toast > .i { color: var(--success-foreground, #15803d); }
.b-toast.b-toast-error > .i { color: var(--error-foreground, var(--destructive-foreground, #b91c1c)); }
.b-toast-list {
  display: grid; gap: 2px; padding: 6px; border-radius: 12px;
  background: var(--popover, var(--background, #fff)); border: 1px solid var(--border, #e4e4e7);
  box-shadow: 0 14px 34px -12px rgb(0 0 0 / 45%); max-inline-size: 100%;
  max-block-size: min(45dvh, max(64px, calc(100dvh - var(--workspace-topbar-height, 52px) - 136px)));
  overflow-y: auto;
}
.b-toast-list li {
  display: flex; align-items: center; gap: 10px; padding: 3px 4px 3px 8px;
  font-size: 13px; line-height: 18px;
}
.b-toast-list li > span { flex: 1; min-inline-size: 0; }
.b-skel { display: block; block-size: 12px; margin-block: 4px; border-radius: 6px; background: var(--b-track); }
.b-skel-bar { block-size: 12px; }
@media (prefers-reduced-motion: no-preference) {
  .b-skel { animation: b-pulse 1.6s ease-in-out infinite; }
  @keyframes b-pulse { 50% { opacity: .5; } }
}
.b-detail { display: grid; gap: 16px; padding: 4px 0 18px 22px; max-inline-size: 980px; }
.b-detail h3 { font-size: 13px; font-weight: 600; line-height: 20px; margin: 0; }
.b-detail-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px 20px; }
.b-detail-top .b-acts { flex: none; }
.b-course { max-inline-size: 720px; }
.b-link { font: inherit; color: inherit; text-align: start; text-decoration: underline; text-underline-offset: 3px; text-decoration-color: color-mix(in srgb, currentColor 45%, transparent); cursor: pointer; border-radius: 4px; }
.b-pool .b-link:not(.b-state) { font-size: 12px; line-height: 17px; color: var(--muted-foreground, #71717a); inline-size: fit-content; }
.b-pool .b-link.b-state { inline-size: fit-content; font-size: 13px; line-height: 18px; color: var(--warning-foreground, #b45309); }
.b-strong { font-weight: 500; }
.b-link:is(:disabled, [aria-disabled="true"]) { opacity: .55; cursor: default; }
.b-link[aria-busy="true"] { opacity: 1; }
.b-promo { display: grid; gap: 7px; margin-block-start: 4px; font-size: 13px; line-height: 18px; }
.b-promo .b-input { min-block-size: 30px; font-size: 13px; }
.b-envs > li { align-items: flex-start; }
.b-envs > li > .i { margin-block-start: 3px; }
.b-envs .b-grow { gap: 4px; }
.b-agents { display: grid; gap: 4px; margin: 2px 0; padding: 0; list-style: none; font-size: 13px; line-height: 18px; }
.b-agents li { display: grid; grid-template-columns: 14px 96px 1fr; gap: 1px 7px; align-items: center; }
.b-agents .b-state { justify-self: start; }
.b-todo { grid-column: 3; color: var(--muted-foreground, #71717a); font-size: 12px; line-height: 17px; display: grid; gap: 4px; }
.b-todo .b-code { color: var(--foreground, #18181b); }
.b-links { display: flex; gap: 14px; margin-block-start: 4px; }
.b-links .b-link { min-block-size: 26px; font-size: 13px; }
.b-tag { font-size: 12px; font-weight: 400; color: var(--muted-foreground, #71717a); margin-inline-start: 8px; }
.b-in { rotate: 180deg; }
.b-needs { font-size: 13px; font-weight: 500; white-space: nowrap; }
.b-switch {
  display: inline-flex; align-items: center; gap: 8px; min-block-size: 28px; padding-inline: 4px;
  font: inherit; font-size: 13px; cursor: pointer; border-radius: 8px;
}
.b-switch > i {
  inline-size: 28px; block-size: 16px; border-radius: 99px;
  background: color-mix(in srgb, var(--foreground, #18181b) 32%, transparent);
  padding: 2px; transition: background-color .15s;
}
.b-switch > i::before { content: ""; display: block; inline-size: 12px; block-size: 12px; border-radius: 99px; background: #fff; transition: translate .15s; }
.b-switch[aria-checked="true"] > i { background: var(--primary, #2563eb); }
.b-switch[aria-checked="true"] > i::before { translate: 12px 0; }
.b-switch:disabled { opacity: .55; cursor: default; }
@media (prefers-reduced-motion: reduce) { .b-switch > i, .b-switch > i::before { transition: none; } }
.b-loan { display: flex; flex-wrap: wrap; gap: 2px 18px; margin-block-start: 6px !important; font-size: 13px; line-height: 18px; color: var(--muted-foreground, #71717a); font-variant-numeric: tabular-nums; }
.b-loose { padding-block: 0 4px; max-inline-size: none; }

/* Mobile card rows */
.c-rows { display: grid; }
.c-row { border-block-start: 1px solid var(--border, #e4e4e7); padding-block: 9px 10px; }
.c-row.b-sub-row { padding-inline-start: 0 !important; }
.c-top { padding-inline-end: 5px; display: flex; align-items: center; gap: 6px; min-block-size: 28px; }
.c-row.b-sub-row .c-top { padding-inline-start: 18px; }
.c-uses { display: grid; gap: 1px; }
.c-use { display: grid; grid-template-columns: 22px minmax(0, 1fr); align-items: start; padding-inline-start: 18px; }
.c-use > :first-child { margin-block-start: 6px; }
.c-use .b-cell { grid-template-columns: 100px minmax(40px, 1fr); align-items: center; gap: 0 10px; padding: 3px 26px 3px 4px; max-inline-size: none; min-block-size: 28px; }
.c-use .b-cell > .b-state { grid-column: 1 / -1; }
.c-use .b-pen { inset-block-start: 7px; }
.c-row .d-says { padding: 4px 0 8px 18px; }
.c-row .b-detail { padding-inline-start: 18px; }

/* Container queries for narrow / phone width */
@container page (max-width: 720px) {
  .b-pools { grid-template-columns: 1fr; gap: 16px; margin-block: 22px 0; }
  .b-more { grid-template-columns: minmax(0, 1fr); }
  .b-place-grid { grid-template-columns: minmax(0, 1fr); }
  .b-place { padding: 12px; }
  .b-detail-top { flex-direction: column; align-items: stretch; }
  .b-loose .b-detail-top > span { display: none; }
  .d-wrap > header h2 { flex: 1; }
  .d-where button { min-block-size: 32px; min-inline-size: 40px; }
  .b-projects > li { flex-wrap: wrap; gap: 4px 10px; }
  .b-projects .b-uses { order: 3; flex: 1 1 100%; }
  .b-gap { display: none; }
  .b-nest { padding: 0 !important; }
  .b-btn { min-block-size: 32px; }
  .b-square { inline-size: 32px; }
  .b-line-btn .b-state { flex: none; }
  .d-num { min-block-size: 32px; }
  .d-field { min-block-size: 32px; }
  .b-alert { align-items: flex-start; flex-wrap: wrap; }
  .b-alert p { flex: 1 1 200px; }
  .b-ready li { align-items: flex-start; flex-wrap: wrap; }
  .b-ready .b-grow { flex: 1 1 180px; }
  .d-strip { display: flex; }
  .b-todo { grid-column: 2 / -1; }
  .c-use .b-mini { inline-size: calc(100% - 16px); }
  .b-course { max-inline-size: none; }
  .b-line-btn { display: grid; grid-template-columns: 16px 1fr auto 16px; gap: 2px 10px; }
  .b-line-btn > .b-grow { grid-column: 2 / 4; }
  .b-line-btn > .i:last-child { grid-column: 4; grid-row: 1; }
  .b-line-btn > .b-state { grid-column: 2; grid-row: 2; justify-self: start; }
  .b-line-btn > .b-needs { grid-column: 3; grid-row: 2; }
}
/* Page navigation, provider columns and ready work */
.broam {
  --b-ink: color-mix(in srgb, var(--foreground) 62%, var(--background));
  --b-soft: color-mix(in srgb, var(--foreground) 24%, var(--background));
  --b-block: color-mix(in srgb, var(--foreground) 8%, var(--background));
  --b-forecast: var(--b-soft);
  overflow-wrap: anywhere;
}
.b-tabs { display: flex; flex-wrap: wrap; gap: 0 22px; margin-block-end: 14px; border-block-end: 1px solid var(--border); background: var(--background); }
.b-tabs button { min-block-size: 52px; display: inline-flex; align-items: center; gap: 7px; font-weight: 500; cursor: pointer; color: var(--muted-foreground); }
.b-tabs button:hover, .b-tabs [aria-current] { color: var(--foreground); }
.b-tabs [aria-current] { box-shadow: inset 0 -2px currentColor; }
.b-badge { min-inline-size: 18px; padding-inline: 5px; border-radius: 9px; background: var(--primary); color: var(--primary-foreground); font-size: 12px; line-height: 18px; }
.broam button:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
.b-table thead { position: sticky; inset-block-start: 0; z-index: 2; background: var(--background); }
.b-table thead:has(form) { position: static; }
.b-table thead :is(.b-corner, .b-share-head) { vertical-align: bottom; }
.b-table tbody tr:not(.b-under) td:not(.b-share-cell) { padding: 8px 14px 6px 10px; }
.b-table tbody tr:has(.b-twist) { cursor: pointer; }
.b-table tbody tr:has(.b-twist):hover, .b-opened { background: color-mix(in srgb, var(--foreground) 3%, transparent); }
.b-twist { min-block-size: 24px; margin-inline-start: 0; max-inline-size: 100%; }
.b-lanes { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 8px 24px; }
.b-lanes > div { display: grid; align-content: start; gap: 8px; min-inline-size: 0; }
.b-lane { display: grid; grid-template-columns: minmax(0,1fr); }
.b-pool-top { min-block-size: 28px; cursor: pointer; align-self: start; border-radius: 7px; font-weight: 600; }
.b-pool-top:hover { background: var(--b-track); }
.b-pool-top .i { inline-size: 14px; color: var(--muted-foreground); }
.b-pool-label { inline-size: 100%; font-size: 13px; }
.b-inner .b-pool-label { inline-size: auto; }
.b-figures { display: flex; align-items: baseline; flex-wrap: wrap; column-gap: 6px; font-variant-numeric: tabular-nums; }
.b-figures strong { font-weight: 500; }
.b-lane strong { font-weight: 600; }
.b-figures span, .b-figures.b-dim { font-size: 13px; }
.b-small-name { display: none; }
.b-provider-label { display: inline-flex; gap: 6px; align-items: center; font-size: 13px; }
.b-table:has(.b-pool-label) .b-lane:first-child:not(:has(.b-pool-label)) { padding-block-start: 20px; }
.b-table:has(.b-pool-label) .b-lane:first-child:not(:has(.b-pool-label)) .b-tip { z-index: 4; }
.broam :is(.b-week .b-used, .b-mini i, .b-est-bar .b-p1, .b-key .b-p1) { background: var(--b-ink); }
.broam :is(.b-mini .b-mini-f, .b-est-bar .b-p4, .b-key .b-p4) { background: var(--b-soft); }
.broam :is(.b-est-bar,.b-key) .b-p2 { background: var(--foreground); }
.broam :is(.b-est-bar,.b-key) .b-p3 { background: var(--muted-foreground); }
.broam :is(.b-reading,.b-ready,.b-detail) :is(.b-state,.b-warning), .b-count { color: var(--muted-foreground); }
.broam .b-hot :is(.b-figures strong, .b-note:not(.b-expected), .b-state) { color: var(--warning-foreground); }
.broam .b-hot :is(.b-used, .b-mini i:not(.b-mini-f)), .d-hot .d-track > i { background: var(--warning); }
.b-reading .b-mini { margin-block: 5px 4px; }
.b-pool .b-link { min-block-size: 24px; }
.b-pool > div:not(.b-lanes) > .b-sub { display: block; }
.b-table th:last-child .b-tip { inset-inline: auto 0; }
.b-est-bar > .b-p4 { box-shadow: none; }
.b-table th:last-child, .b-table tbody tr:not(.b-under) td:last-child { padding-inline-end: 0; }
.b-promo, .b-promo :is(.b-acts,.b-inline) { max-inline-size: 100%; flex-wrap: wrap; }
.b-promo .b-input { max-inline-size: 100%; }
.b-ready .b-grow { display: grid; grid-template-columns: 2fr 1fr 1.3fr 1.3fr 1.3fr; align-items: center; gap: 14px; }
.b-ready .b-grow b { font-weight: 500; }
.b-ready .b-order { display: none; }
.b-ready .b-tools { flex-wrap: wrap; }
.broam .b-acts { max-inline-size: 100%; flex-wrap: wrap; }
.broam .b-detail { grid-template-columns: minmax(0, 1fr); }
.broam .v-name { white-space: normal; overflow-wrap: anywhere; }
.b-list .b-grow { min-inline-size: 0; }
@container page (width < 900px) {
  .b-lanes { grid-auto-flow: row; }
  .b-small-name { display: inline; }
  .b-ready .b-grow { grid-template-columns: minmax(0,1fr); gap: 2px; }
  .b-table:has(.b-pool-label) .b-lane:first-child:not(:has(.b-pool-label)) { padding-block-start: 0; }
}
@container page (width <= 720px) {
  .d-where button { padding-inline: 4px; gap: 4px; }
  .b-tabs { gap: 0 5px; justify-content: space-between; }
  .b-tabs button { min-block-size: 44px; font-size: 13px; gap: 4px; }
  .b-where, .d-where { flex-wrap: wrap; }
  .c-use { grid-template-columns: 106px minmax(0,1fr); align-items: start; gap: 6px; margin-block: 5px; }
  .c-use > :first-child { margin-block-start: 0; }
  .b-uses { display: flex; flex-wrap: wrap; }
  .b-detail .b-list li, .b-projects li { flex-wrap: wrap; }
  .b-alert .b-grow { flex-basis: 100%; }
}
@container page (width < 350px) {
  .b-tabs, .d-where { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); }
  .b-tabs button { justify-content: center; }
  .d-where { inline-size: 100%; }
}

/* What the row in the thread details opens to. Kiroshi gives it the card's edges, and 26px are the row's icon and gap. */
.w { display: grid; gap: 7px; font-size: 12px; line-height: 17px; padding: 4px 0 8px 26px; max-inline-size: 100%; }
.w-head { display: flex; gap: 7px; align-items: flex-start; font-weight: 600; }
.w-head .i { inline-size: 14px; block-size: 14px; margin-block-start: 1.5px; }
.w-head .b-num { margin-inline-start: auto; font-weight: 500; color: var(--muted-foreground, #71717a); }
.w-why { display: grid; gap: 3px; }
.w .b-line { font-size: 12px; line-height: 17px; }
.w-uses { display: grid; gap: 4px; margin: 0; }
.w-uses > div { display: flex; justify-content: space-between; gap: 10px; }
.w-uses dt { color: var(--muted-foreground, #71717a); min-inline-size: 0; overflow-wrap: anywhere; }
.w-uses dd { margin: 0; text-align: end; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.w-uses .w-figure { flex: none; }
.w-over { display: grid; }
.w-over > p { display: flex; align-items: baseline; gap: 6px; padding-block: 2px 4px; }
.w-over > p b { font-weight: 600; }
.w-over > .b-line { justify-content: flex-start; padding-block: 4px 8px; }
.w-over > .w-press-box { padding-block: 4px 8px; display: grid; gap: 6px; }
.w-amount {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  inline-size: 100%; min-block-size: 32px; padding: 4px 8px; border-radius: 8px;
  text-align: start; cursor: pointer; border-block-start: 0;
}
.w-amount:hover:not([aria-disabled="true"]) { background: color-mix(in srgb, var(--foreground, #18181b) 6%, transparent); }
.w-amount b { font-weight: 600; }
.w-amount > span { display: inline-flex; gap: 8px; align-items: baseline; min-inline-size: 0; }
.w-amount small { font-size: 12px; color: var(--muted-foreground, #71717a); font-variant-numeric: tabular-nums; flex: none; }
.w-amount[aria-disabled="true"] { cursor: default; opacity: .5; background: none; }
.w-amount[aria-busy="true"] { opacity: 1; }
.w-over .w-amount { box-shadow: inset 0 0 0 1px var(--b-edge); background: var(--background, #fff); }
.w-over .w-amount + .w-amount, .w-over .b-another { margin-block-start: 4px; }
.w-over .w-amount:hover:not([aria-disabled="true"]) { background: color-mix(in srgb, var(--foreground, #18181b) 6%, var(--background, #fff)); }
.w-over .w-amount.w-first { box-shadow: inset 0 0 0 1.5px var(--primary, #2563eb); }
.w-go { align-items: flex-start !important; gap: 7px !important; }
.w-go > :first-child { margin-block-start: 2px; }
.w-go-text { display: grid; gap: 1px; min-inline-size: 0; }
.w-go-model { font-size: 12px; line-height: 16px; color: var(--muted-foreground, #71717a); font-weight: 400; overflow-wrap: anywhere; }
.b-another { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; }
.w-ask { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; padding-block: 2px; }
.w-need { display: grid; gap: 2px; padding-block: 2px; }
.w-need b { font-weight: 600; color: var(--foreground, #18181b); }
.w-pad { display: flex; flex-wrap: wrap; gap: 6px; padding-block-start: 2px; }
.w-label {
  display: flex; align-items: center; gap: 6px; justify-self: start; min-block-size: 26px;
  margin-inline: -6px; padding: 3px 6px; border-radius: 6px; cursor: pointer; color: var(--muted-foreground, #71717a);
}
.w-label:hover:not(:disabled) { background: color-mix(in srgb, var(--foreground, #18181b) 5%, transparent); color: var(--foreground, #18181b); }
.w-label .i { inline-size: 13px; block-size: 13px; }
.w-label:disabled { opacity: .6; cursor: default; }
.w-form { display: grid; gap: 10px; padding-block: 4px 6px; }
.w-form .b-f > label { font-size: 12px; margin: 0; }
.w-form .b-input { min-block-size: 30px; font-size: 13px; }
.b-check { display: flex; gap: 9px; align-items: flex-start; font-size: 12px; line-height: 17px; cursor: pointer; }
.b-check input { inline-size: 16px; block-size: 16px; margin: 1px 0 0; accent-color: var(--primary, #2563eb); flex: none; }

/* The choices above the message box. Kiroshi draws the notice around them. */
.p { display: grid; gap: 9px; font-size: 13px; line-height: 18px; max-inline-size: none; }
.p:not(:empty) { padding: 5px 6px; }
.p-head { display: flex; gap: 9px; padding-inline-start: 4px; }
.p-head > .i { margin-block-start: 1px; }
.p-head > .i:not(.b-success) { color: var(--warning-foreground, #b45309); }
.p-head > div { flex: 1; min-inline-size: 0; border-radius: 4px; }
.p-head > div:focus-visible { outline: 2px solid var(--ring, #2563eb); outline-offset: 2px; }
.p-head > div:focus:not(:focus-visible) { outline: none; }
.p b { font-weight: 600; }
/* An agent's line or a name can hold a word that is longer than a narrow message box or card. */
.p-head p, .p-ask > span, .p-line span, .b-line span, .w-head span, .w-why li, .w-need p { min-inline-size: 0; overflow-wrap: anywhere; }
.p-x { align-self: flex-start; margin-block: -4px; }
.p-line { display: flex; gap: 7px; align-items: flex-start; }
.p-line .i { inline-size: 14px; block-size: 14px; margin-block-start: 2px; color: var(--warning-foreground, #b45309); }
.p-row { display: flex; align-items: center; justify-content: space-between; gap: 9px; padding-inline-start: 4px; }
.p > .b-line, .p > .w-press-box { padding-inline-start: 4px; }
.p > .w-press-box { display: grid; gap: 6px; }
.p-ask { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; }
.p .p-ask { padding-inline-start: 29px; }
.p-ask small { font-size: 12px; font-variant-numeric: tabular-nums; }
.p-ask > .i { inline-size: 14px; block-size: 14px; margin-inline-start: -22px; }
.p-asks { display: inline-flex; align-items: center; gap: 7px; margin-inline-start: auto; }
.p-asks .b-link { min-block-size: 24px; }
.p-buttons { display: flex; flex-wrap: wrap; align-items: stretch; gap: 8px; }
.p-amounts { display: grid; grid-template-columns: repeat(auto-fit, minmax(60px, 1fr)); gap: 6px; flex: 1 1 324px; }
.p-amount {
  display: grid; place-content: center; justify-items: center; min-block-size: 44px; padding: 4px;
  border: 1px solid var(--b-edge); border-radius: 10px; background: var(--background, #fff); line-height: 17px; cursor: pointer;
}
.p-amount:hover:not([aria-disabled="true"]) { background: color-mix(in srgb, var(--foreground, #18181b) 6%, var(--background, #fff)); }
.p-amount b { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
.p-amount b .spin { position: absolute; inset: 0; margin: auto; inline-size: 14px; block-size: 14px; }
.p-amount b .spin ~ * { opacity: 0; }
.p-amount small { font-size: 12px; color: var(--muted-foreground, #71717a); font-variant-numeric: tabular-nums; }
.p-amount[aria-disabled="true"] { opacity: .5; cursor: default; }
.p-amount[aria-busy="true"] { opacity: 1; }
.p-amount:focus-visible { outline: 2px solid var(--ring, #2563eb); outline-offset: 1px; }
.p-go, .p-wait { padding-inline: 10px; }
.p-wait { background: transparent; }
.p-first { border-color: var(--primary, #2563eb); box-shadow: inset 0 0 0 1px var(--primary, #2563eb); }
.p > .b-another { padding-inline: 4px; }
.p .p-foot { font-size: 12px; line-height: 16px; padding-inline: 4px; }
@container page (max-width: 560px) {
  .p .p-ask { padding-inline-start: 4px; }
  .p-ask > .i { margin-inline-start: 0; }
  .p-buttons { gap: 6px; }
  .p-go { flex: 1 1 100%; }
  .p-amounts { display: contents; }
  .p-amounts .p-amount, .p-wait { flex: 1 1 30%; min-inline-size: 0; }
}

@media (max-width: 640px) {
  .b-field, .b-field input, .b-input, .v-find input { font-size: 16px; }
  .d-field { inline-size: 76px; }
  .b-toasts {
    inset-inline: calc(env(safe-area-inset-left, 0px) + 12px) calc(env(safe-area-inset-right, 0px) + 12px);
    inset-block-end: calc(env(safe-area-inset-bottom, 0px) + 12px);
    translate: none;
    align-items: stretch; max-inline-size: none;
  }
  .b-toast { font-size: 13px; line-height: 17px; }
  .v-list label { min-block-size: 38px; }
  .w-amount { min-block-size: 40px; }
  .w-label { min-block-size: 36px; }
}
`;
