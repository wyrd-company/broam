/** What is left, for one charge, of everything that can pay. */
export interface Payers {
  /** Of the override that covers the thread, or of the question that it answers. */
  readonly override?: number;
  /** Of a ready release for the thread's item. */
  readonly release?: number;
  /** Of what the budget may take from the reserve because it lent. */
  readonly returning?: number;
  /** The budget's share, and what of it its ordinary use has taken already. */
  readonly share: number;
  readonly ordinary: number;
}

/** Which part of a charge each paid. What the share and a loan paid is the budget's ordinary use. */
export type Paid = Readonly<Record<"override" | "release" | "returning" | "share" | "loan", number>>;

/** Has the first of them that has something left pay a charge, and then the next. The budget is charged for all of it, whoever paid. */
export function pay(charge: number, { override = 0, release = 0, returning = 0, share, ordinary }: Payers): Paid {
  let left = charge;
  const take = (has: number): number => {
    const part = Math.min(left, Math.max(0, has));
    left -= part;
    return part;
  };
  return { override: take(override), release: take(release), returning: take(returning), share: take(share - ordinary), loan: left };
}

/** What is really left of a pool's reserve: what overrides and lenders have not drawn, and never more than the pool itself has left. */
export const reserveLeft = ({ reserve, drawn, used }: { readonly reserve: number; readonly drawn: number; readonly used: number }): number => Math.max(0, Math.min(reserve - drawn, 100 - used));
