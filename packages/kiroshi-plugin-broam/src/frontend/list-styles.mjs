// Styles of the Notifications and Environments pages.
export const LIST_STYLES = `
.n-list > li { display: grid; grid-template-columns: 22px minmax(260px, 340px) minmax(200px, 1fr) auto; gap: 4px 20px; align-items: center; min-block-size: 56px; padding-block: 8px; }
.n-list > li + li { border-block-start: 1px solid var(--border); }
.n-list b { font-weight: 500; }
.n-mark { display: grid; place-items: center; }
.n-mark .i { inline-size: 18px; block-size: 18px; color: var(--muted-foreground); }
.n-facts { display: grid; gap: 2px; color: var(--muted-foreground); }
.n-list .b-acts { justify-content: flex-end; }
.n-note:empty { display: none; }
.n-note { font-size: 13px; line-height: 18px; color: var(--muted-foreground); }
.n-note code { font: 12px/18px ui-monospace, Menlo, Consolas, monospace; color: var(--foreground); user-select: all; }
.n-none { padding-block: 10px; }

.e-top { display: flex; justify-content: flex-end; padding-block-end: 6px; font-size: 13px; color: var(--muted-foreground); }
.e-item { border-block-start: 1px solid var(--border); }
.e-line { display: grid; grid-template-columns: minmax(150px, 220px) minmax(200px, 1fr) 92px 98px; gap: 4px 20px; align-items: center; min-block-size: 48px; padding-block: 6px; cursor: pointer; }
.e-line:hover { background: color-mix(in srgb, var(--foreground) 3%, transparent); }
.e-name { display: inline-flex; align-items: center; gap: 6px; justify-self: start; max-inline-size: 100%; min-block-size: 28px; font-weight: 500; text-align: start; border-radius: 6px; cursor: pointer; }
.e-name .i { inline-size: 14px; block-size: 14px; color: var(--muted-foreground); }
.e-marks { display: flex; flex-wrap: wrap; gap: 4px 10px; }
.e-marks > span { display: inline-flex; }
.e-line > .b-switch { justify-self: end; padding-inline: 4px 0; }
.e-more { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 4px 60px; padding: 4px 0 14px 20px; }
.e-more dl { margin: 0; }
.e-more dl > div { display: grid; grid-template-columns: 150px minmax(0, 1fr); gap: 12px; align-items: center; min-block-size: 34px; }
.e-more dt { display: flex; gap: 8px; align-items: center; }
.e-more dd { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: center; margin: 0; padding-block: 3px; font-size: 13px; }
.e-value { user-select: all; }
.e-leave { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-block-start: 8px; padding-block-start: 10px; border-block-start: 1px solid var(--border); }
.e-leave > .b-ghost { margin-inline-start: -10px; }
.e-leave > span { max-inline-size: 75ch; margin-inline-end: 6px; }
.broam .e-error { padding: 0 0 10px 20px; }
.b-tabs + #join { padding-block-start: 10px; }
.e-skel { display: flex; align-items: center; min-block-size: 56px; }
.e-skel + .e-skel { border-block-start: 1px solid var(--border); }
.e-keys > li { flex-wrap: wrap; gap: 2px 20px; }
.e-keys b { font-weight: 500; min-inline-size: 200px; }

@container page (max-width: 860px) {
  .n-list > li { grid-template-columns: 22px minmax(0, 1fr); }
  .n-list > li > :is(.n-facts, .b-acts) { grid-column: 2; }
  .n-list .b-acts { justify-content: flex-start; margin-block-start: 4px; }
  .e-more { grid-template-columns: minmax(0, 1fr); }
}
@container page (max-width: 720px) {
  .e-line { grid-template-columns: minmax(0, 1fr) auto auto; padding-block: 8px; }
  .e-problem:empty { display: none; }
  .e-problem { grid-column: 1 / -1; grid-row: 2; padding-inline-start: 20px; }
  .e-more dl > div { grid-template-columns: 116px minmax(0, 1fr); }
}
`;
