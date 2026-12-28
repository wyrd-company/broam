/** What a person reads when they start Broam or look why something does not work: one line for each system. */
export interface Log {
  readonly good: (system: string, text: string) => void;
  readonly bad: (system: string, text: string) => void;
  readonly plain: (system: string, text: string) => void;
}

const COLUMN = 14;
/** Lines after the first stand under the text of the first. */
const line = (mark: string, system: string, text: string): string => `${mark} ${system.padEnd(COLUMN - 2)}${text.replaceAll("\n", `\n${" ".repeat(COLUMN)}`)}`;

export const consoleLog: Log = {
  good: (system, text) => console.log(line("✓", system, text)),
  bad: (system, text) => console.error(line("✗", system, text)),
  plain: (system, text) => console.log(line("-", system, text)),
};

/** Says what goes on only once, and again after it was different. An empty text says nothing, and that it is over. */
export function onChange(say: (text: string) => void): (text: string) => void {
  let last = "";
  return (text) => {
    if (text !== last && text !== "") say(text);
    last = text;
  };
}
