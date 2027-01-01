// Stands in for the card of a thread's details, in Node.js and in a browser page, so it imports nothing.
// The parts are plain elements with the names, states and tooltips that Kiroshi gives its own.

export function createParts(document) {
  const button = (press) => {
    const node = document.createElement("button");
    node.type = "button";
    node.addEventListener("click", press);
    return node;
  };
  return {
    iconButton(title, _icon, press) {
      const node = button(press);
      node.setAttribute("aria-label", title);
      return node;
    },
    row({ label, title, value, tone, activate, expanded, action }) {
      const block = document.createElement("div");
      block.dataset.row = tone ?? "";
      const main = activate ? button(activate) : document.createElement("div");
      if (expanded !== undefined) main.setAttribute("aria-expanded", String(expanded));
      for (const text of [label, value]) {
        if (text === undefined) continue;
        const span = document.createElement("span");
        span.textContent = text;
        main.append(span, " ");
      }
      if (title) main.setAttribute("aria-description", title);
      block.append(main);
      if (action) block.append(action);
      return block;
    },
  };
}

/** The plugin's card in `element`: its row, and what the row opens to. An empty card has neither. */
export function cardIn(element) {
  const row = () => element.querySelector("[data-row]");
  const main = () => row()?.firstElementChild ?? null;
  return {
    row,
    main,
    get isOpen() {
      return main()?.getAttribute("aria-expanded") === "true";
    },
    get root() {
      return element.lastElementChild?.shadowRoot ?? element.ownerDocument.createDocumentFragment();
    },
    /** What a person sees or hears of it, with what the row opens to, open or not. */
    get text() {
      return [row()?.textContent, main()?.getAttribute("aria-description"), this.root.textContent].filter(Boolean).join(" ").replaceAll(/\s+/gu, " ").trim();
    },
    /** Opens the row whenever it is there and closed. */
    keepOpen(MutationObserver) {
      const open = () => element.querySelector('[data-row] > [aria-expanded="false"]')?.click();
      new MutationObserver(open).observe(element, { childList: true, subtree: true });
      open();
    },
  };
}
