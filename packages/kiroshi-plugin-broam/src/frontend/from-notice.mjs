// What a notification opens on Budgets. Its address has the notification's ID in `from`, and the entry has everything that
// the form begins with. An entry that is gone opens nothing.
export function openFromNotice(ctx, entry) {
  if (entry.kind === "epic-planned") {
    const { epic } = entry;
    ctx.openAddForm({ key: `plan:${epic.owner}`, name: epic.name, owner: epic.owner, shareText: epic.estimate?.["offers-share"] ?? "", plan: epic, first: !ctx.state.overview["limits-set"] });
  }
  if (entry.kind === "old-limit") ctx.openTypeForm?.(entry.limit);
  if (entry.kind === "reset-missed") ctx.openResetForm?.({ pool: entry.pool.id, at: null });
}
