import { readFileSync } from "node:fs";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

import { ConfigurationError } from "./configuration.ts";

/** Trusts the authorities in a file besides those that the system and Node.js trust. */
export function trust(file: string, setBy: string): void {
  try {
    setDefaultCACertificates([...new Set([...getCACertificates("default"), ...getCACertificates("system"), readFileSync(file, "utf8")])]);
  } catch (error) {
    throw new ConfigurationError([`${setBy}, ca-file:\n${file} holds no certificate that Broam can read (${(error as NodeJS.ErrnoException).code}).`]);
  }
}
