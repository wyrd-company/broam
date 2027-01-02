import type { Books, StoredEvent } from "../store/books.ts";
import { ulid } from "./ids.ts";

/** Writes down what was changed outside of a change set, or later because of one. */
export const record = (books: Books, event: Omit<StoredEvent, "id" | "changeSet"> & { readonly changeSet?: string }): void => books.addEvent({ changeSet: null, ...event, id: `ae_${ulid(event.at)}` });
