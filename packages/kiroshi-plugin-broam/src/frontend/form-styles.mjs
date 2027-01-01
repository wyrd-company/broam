// Styles of the forms on Budgets: a budget's, an expected reset's and that of separate shares.

export const FORM_STYLES = `
.broam .b-place { padding: 16px; background: none; }
.broam .b-place-grid { grid-template-columns: minmax(260px, 340px) minmax(300px, 520px) minmax(200px, 300px); gap: 18px 40px; }
.b-place .b-field { min-block-size: 32px; inline-size: 66px; }
.b-place .b-field input { font-weight: 600; }
.b-place .b-fields { grid-template-columns: minmax(0, 1fr); }
.f-share { display: flex; align-items: center; gap: 12px; font-size: 13px; white-space: nowrap; }
.f-share .b-field { flex: none; }
.f-share [type="range"] { flex: 1; inline-size: 0; min-inline-size: 60px; min-block-size: 24px; margin: 0; accent-color: var(--primary, #2563eb); }
.f-share [type="range"]:focus-visible { outline: 2px solid var(--ring, #2563eb); outline-offset: 2px; border-radius: 6px; }
.d-both { white-space: normal; text-align: start; }
.f-switches { display: grid; gap: 6px; justify-items: start; }
.f-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; min-block-size: 30px; }
.f-head > span:first-child { font-weight: 500; }
.f-seen h3 { font-size: inherit; font-weight: 500; line-height: inherit; }
.f-seen dl { display: grid; gap: 4px; margin: 0; }
.f-seen dl > div { display: flex; justify-content: space-between; gap: 12px; }
.f-seen dt { display: flex; align-items: center; gap: 7px; }
.f-seen dd { margin: 0; white-space: nowrap; font-variant-numeric: tabular-nums; }
.f-switches .b-switch { padding-inline: 0; }
.b-place > footer { display: flex; flex-wrap: wrap; gap: 8px; margin-block-start: 16px; }
.d-new > .d-leaf, .d-has.d-new > .d-leaf { box-shadow: 0 0 0 2px var(--primary, #2563eb); z-index: 1; }
.b-place .v-note.b-warning { color: var(--foreground, #18181b); }
.b-place .v-name { max-inline-size: 65%; }
.b-place .v-list { padding: 4px !important; }
.b-place .b-says:empty { display: none; }

.x-links { display: flex; flex-wrap: wrap; gap: 0 16px; margin-block-start: 3px; }
.b-pool .b-expected { text-align: start; }
.b-expected > span { text-wrap: pretty; }
button.b-expected { inline-size: fit-content; max-inline-size: 100%; min-block-size: 24px; align-items: center; border-radius: 4px; cursor: pointer; }
button.b-expected .i { margin-block-start: 0; }
button.b-expected > span { text-decoration: underline dotted color-mix(in srgb, currentColor 45%, transparent); text-underline-offset: 3px; }
button.b-expected:hover:not(:disabled) > span { text-decoration-style: solid; }
button.b-expected:disabled { cursor: default; }
button.b-expected:focus-visible { outline: 2px solid var(--ring, #2563eb); outline-offset: 1px; }
.x-form { display: grid; gap: 10px; margin-block: 8px 4px; font-size: 13px; line-height: 18px; }
.x-fields { display: flex; flex-wrap: wrap; gap: 8px 10px; }
.x-fields label { display: grid; gap: 3px; align-content: start; font-size: 12px; min-inline-size: 0; max-inline-size: 100%; }
.x-fields .b-input { inline-size: auto; max-inline-size: 100%; min-block-size: 30px; font-size: 13px; padding-block: 3px; }
.x-fields .x-time { inline-size: 74px; }
.x-fields .b-field { inline-size: 74px; font-size: 13px; }
.x-form .b-error:empty { display: none; }
.x-form .b-acts .b-ghost:last-child { margin-inline-start: 0; }

@container page (max-width: 1400px) {
  .broam .b-place-grid { grid-template-columns: minmax(230px, 280px) minmax(300px, 1fr) minmax(180px, 220px); gap: 18px 28px; }
}
@container page (max-width: 860px) {
  .broam .b-place-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 640px) {
  .x-fields .b-input, .x-fields .b-field, .x-fields .b-field input { font-size: 16px; }
  .x-fields .x-time, .x-fields .b-field { inline-size: 84px; }
}
`;
