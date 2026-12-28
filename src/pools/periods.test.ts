import assert from "node:assert/strict";
import { suite, test } from "node:test";

import { MONDAY } from "../../tests/told.ts";
import { periodsOf, type Beginning, type Period } from "./periods.ts";
import { DAY, HOUR, INTERVAL, MINUTE, WEEK, type Reading, type Seconds } from "./types.ts";

/** The time of the reading that the table is about. The states below are those of a pool just before it. */
const NOW = MONDAY + 3 * 24 * HOUR;
/** The reset that the present period names, where there is one, and the reset of the one that ended before. */
const NEXT = NOW - 10 * HOUR + WEEK;
const CLOSE = NEXT - 4;
const FAR = NOW + 2 * 24 * HOUR;

interface State {
  readonly readings: readonly Reading[];
  /** The interval in which work was measured first since the last boundary. */
  readonly work?: Seconds;
}
const reading = (at: Seconds, used: number, resetsAt: Seconds | null): Reading => ({ at, used, resetsAt });
/** A period that ended early ten hours ago at 60%, and would have ended at a time. */
const before = (resetsAt: Seconds): Reading => reading(NOW - 11 * HOUR, 60, resetsAt);

const STATES: Readonly<Record<string, State>> = {
  "used": { readings: [reading(NOW - 20 * HOUR, 0, NEXT), reading(NOW - HOUR, 20, NEXT)] },
  "unused": { readings: [reading(NOW - HOUR, 0, NEXT)] },
  "unused, worked": { readings: [reading(NOW - 10 * HOUR, 0, NEXT), reading(NOW - HOUR, 0, NEXT)], work: NOW - 9 * HOUR },
  "after far": { readings: [before(FAR), reading(NOW - 10 * HOUR, 0, NEXT), reading(NOW - HOUR, 20, NEXT)] },
  "after close": { readings: [before(CLOSE), reading(NOW - 10 * HOUR, 1, NEXT), reading(NOW - HOUR, 20, NEXT)] },
  "at reset": { readings: [reading(NOW - HOUR, 60, NOW - 30 * MINUTE)] },
  "at reset, worked": { readings: [reading(NOW - HOUR, 60, NOW - 30 * MINUTE)], work: NOW - 30 * MINUTE },
  "no reset": { readings: [before(FAR), reading(NOW - 10 * HOUR, 0, null)] },
  "no reset, worked": { readings: [before(FAR), reading(NOW - 10 * HOUR, 0, null)], work: NOW - 9 * HOUR },
  "no reset, used": { readings: [before(FAR), reading(NOW - 10 * HOUR, 0, null), reading(NOW - 10 * MINUTE, 2, null)], work: NOW - 25 * MINUTE },
  "new, no reset": { readings: [reading(NOW - HOUR, 0, null)] },
};

/** What can come next. Where it depends on the state, it is told what the last reading said. */
const READINGS: Readonly<Record<string, (last: Reading) => Reading>> = {
  "same reset, more used": () => reading(NOW, 25, NEXT),
  "same reset, one less": ({ used }) => reading(NOW, Math.max(0, used - 1), NEXT),
  "same reset, reset to zero": () => reading(NOW, 0, NEXT),
  "same reset, named late": ({ used }) => reading(NOW, used, NEXT + 160),
  "week from now, zero": () => reading(NOW, 0, NOW + WEEK),
  "week from now, some": () => reading(NOW, 3, NOW + WEEK),
  "week from now, more": () => reading(NOW, 70, NOW + WEEK),
  "week from before, some": () => reading(NOW, 3, NOW - 20 * MINUTE + WEEK),
  "week from before, more": () => reading(NOW, 70, NOW - 20 * MINUTE + WEEK),
  "week from earlier, some": () => reading(NOW, 3, NOW - 40 * MINUTE + WEEK),
  "week from earlier, more": () => reading(NOW, 70, NOW - 40 * MINUTE + WEEK),
  "week from the last reading, more": () => reading(NOW, 70, NOW - 62 * MINUTE + WEEK),
  "far reset, as it was": () => reading(NOW, 60, FAR),
  "far reset, little used": () => reading(NOW, 2, FAR),
  "close reset, as it was": () => reading(NOW, 60, CLOSE),
  "close reset, little used": () => reading(NOW, 2, CLOSE),
  "reset that has passed": () => reading(NOW, 60, NOW - 30 * MINUTE),
  "reset in a minute": () => reading(NOW, 60, NOW + MINUTE),
  "no reset, zero": () => reading(NOW, 0, null),
  "no reset, as it was": ({ used }) => reading(NOW, used, null),
};

/**
 * What each reading does:
 *
 * - `-` is stale and changes nothing.
 * - `=` belongs to the open period.
 * - `!` ends the open period, and is the first of the next, which begins with it.
 * - `<` does so too, and the next began a week before the reset that is named, which is after the reading before.
 * - `>` belongs to the open period, and shows that it began a week before the reset that is named. After an advertised reset that can be before that reset, and the period before then ended there.
 *
 * In "after far" and "after close" a period ended early at 60%, whose reset was far from the present one or four seconds before it.
 */
const TABLE = `
                                 | used | unused | unused, worked | after far | after close | at reset | at reset, worked | no reset | no reset, worked | no reset, used | new, no reset
same reset, more used            |  =   |   =    |       =        |     =     |      =      |    =     |        =         |    =     |        =         |       =        |      >
same reset, one less             |  =   |   =    |       =        |     =     |      =      |    =     |        =         |    =     |        =         |       =        |      >
same reset, reset to zero        |  !   |   =    |       =        |     !     |      !      |    =     |        =         |    =     |        =         |       =        |      >
same reset, named late           |  =   |   =    |       =        |     =     |      =      |    =     |        =         |    =     |        =         |       =        |      >
week from now, zero              |  !   |   >    |       !        |     !     |      !      |    >     |        =         |    >     |        =         |       =        |      >
week from now, some              |  !   |   >    |       !        |     !     |      !      |    >     |        =         |    >     |        =         |       =        |      >
week from now, more              |  !   |   >    |       !        |     !     |      !      |    >     |        =         |    >     |        =         |       =        |      >
week from before, some           |  <   |   >    |       <        |     <     |      <      |    >     |        =         |    >     |        =         |       >        |      >
week from before, more           |  <   |   >    |       <        |     <     |      <      |    >     |        =         |    >     |        =         |       >        |      >
week from earlier, some          |  <   |   >    |       <        |     <     |      <      |    >     |        >         |    >     |        =         |       >        |      >
week from earlier, more          |  <   |   >    |       <        |     <     |      <      |    >     |        >         |    >     |        =         |       >        |      >
week from the last reading, more |  !   |   >    |       !        |     !     |      !      |    =     |        =         |    >     |        =         |       >        |      >
far reset, as it was             |  -   |   -    |       -        |     -     |      -      |    =     |        =         |    -     |        -         |       -        |      >
far reset, little used           |  -   |   -    |       -        |     -     |      -      |    =     |        =         |    =     |        =         |       =        |      >
close reset, as it was           |  =   |   =    |       =        |     =     |      -      |    =     |        =         |    =     |        =         |       =        |      >
close reset, little used         |  !   |   =    |       =        |     !     |      -      |    =     |        =         |    =     |        =         |       =        |      >
reset that has passed            |  -   |   -    |       -        |     -     |      -      |    -     |        -         |    -     |        -         |       -        |      -
reset in a minute                |  -   |   -    |       -        |     -     |      -      |    =     |        =         |    -     |        -         |       -        |      >
no reset, zero                   |  !   |   =    |       =        |     !     |      !      |    =     |        =         |    =     |        =         |       =        |      =
no reset, as it was              |  =   |   =    |       =        |     =     |      =      |    =     |        =         |    =     |        =         |       =        |      =
`;

const periods = ({ readings, work }: State, now: Seconds, beginning: Beginning | null = null): Period[] => periodsOf(beginning, readings, WEEK, now, (since) => (work !== undefined && work >= since ? work : null));

/** The sign for what the last reading did. */
function effectOf(state: State, added: Reading): string {
  const was = periods(state, added.at);
  const is = periods({ ...state, readings: [...state.readings, added] }, added.at);
  try {
    assert.deepEqual(is, was);
    return "-";
  } catch {
    const [before, after] = [was.at(-1)!, is.at(-1)!];
    assert.deepEqual(after.readings.at(-1), added, "a reading that is not stale is in the open period");
    if (is.length > was.length) {
      assert.equal(is.at(-2)!.end, after.start);
      if (after.start === added.at) return "!";
      assert.equal(after.start, added.resetsAt! - WEEK);
      return "<";
    }
    if (after.start === before.start) return "=";
    assert.equal(after.start, added.resetsAt! - WEEK);
    if (is.length > 1) assert.equal(is.at(-2)!.end, Math.min(was.at(-2)!.end!, after.start));
    assert.deepEqual(after.readings, [...before.readings.filter(({ at }) => at >= after.start), added]);
    return ">";
  }
}

suite("every reading that can come around a reset", () => {
  const [head, ...rows] = TABLE.trim().split("\n").map((line) => line.split("|").map((cell) => cell.trim()));
  // The first line begins with nothing, which trimming takes away.
  const states = head!.filter((name) => name !== "");

  test("is in the table, in every state", () => {
    assert.deepEqual(states, Object.keys(STATES));
    assert.deepEqual(rows.map(([name]) => name), Object.keys(READINGS));
  });

  for (const [name, ...cells] of rows) {
    test(`does what the table says: ${name}`, () => {
      const found = states.map((state) => effectOf(STATES[state]!, READINGS[name!]!(STATES[state]!.readings.at(-1)!)));
      assert.deepEqual(Object.fromEntries(states.map((state, index) => [state, found[index]])), Object.fromEntries(states.map((state, index) => [state, cells[index]])));
    });
  }

  test("leaves every period that has ended as it was, whatever three readings follow, and goes on from there alike", () => {
    let followed = 0;
    const kinds = Object.values(READINGS);
    for (const state of Object.values(STATES)) {
      const follow = (readings: readonly Reading[], was: readonly Period[], left: number): void => {
        followed++;
        const at = readings.at(-1)!.at;
        const is = periods({ ...state, readings }, at);
        // What ended at its advertised reset can still turn out to have ended before that, until the first reading of the next, or for a day.
        const isSettled = was.at(-1)!.readings.length > 0 || at >= was.at(-1)!.start + DAY;
        const settledBefore = was.slice(0, isSettled ? -1 : -2);
        assert.deepEqual(is.slice(0, settledBefore.length), settledBefore);
        if (!isSettled) assert.ok(is[settledBefore.length]!.end! <= was.at(-2)!.end!);
        for (const [index, period] of is.entries()) {
          const previous = is[index - 1];
          assert.equal(period.end === null, index === is.length - 1);
          if (previous !== undefined) {
            assert.ok(period.start >= previous.end! && period.from.at >= previous.end!, "no period reaches into the one before it");
            assert.ok(period.resetsAt === null || period.resetsAt > previous.resetsAt! - INTERVAL, "resets only move ahead");
          }
          assert.ok(period.resetsAt === null || period.resetsAt - period.start >= INTERVAL);
        }
        // What is settled is not needed any more.
        const settled = is.at(-2);
        if (settled !== undefined) assert.deepEqual(periods({ ...state, readings }, at, settled.next), [is.at(-1)]);
        if (left === 0) return;
        for (const kind of kinds) {
          const next = kind(readings.at(-1)!);
          follow([...readings, { ...next, at: at + 6 * MINUTE }], is, left - 1);
          if (left === 2) follow([...readings, { ...next, at: at + 25 * HOUR }], is, 1);
        }
      };
      for (const kind of kinds) {
        const readings = [...state.readings, kind(state.readings.at(-1)!)];
        follow(readings, periods(state, NOW), 2);
      }
    }
    assert.ok(followed > 40_000);
  });

  test("shows for a day that the period before ended ahead of its advertised reset, and not after that", () => {
    const reset = NOW - 30 * MINUTE;
    const early = reset - 10 * MINUTE;
    for (const [at, end] of [[reset + MINUTE, early], [reset + DAY - 1, early], [reset + DAY, reset], [reset + 2 * DAY, reset]] as const) {
      const found = periods({ readings: [reading(NOW - HOUR, 60, reset), reading(at, 3, early + WEEK)] }, at);
      assert.deepEqual(found.map((period) => [period.start, period.end]), [[reset - WEEK, end], [end, null]]);
    }
  });
});
