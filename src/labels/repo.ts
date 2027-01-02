/** What T3 Code says of a project that leads to its repository. */
export interface ProjectSource {
  /** What the project is called, where nothing else is known. */
  readonly name: string;
  /** Its folder. */
  readonly folder?: string | null;
  /** The address of its git remote, or what T3 Code makes of that, such as `github.com/example/storefront`. */
  readonly remote?: string | null;
}

/** The repository of a project, as `owner/name` of its remote in lower case. Without a remote it is the name of its folder. */
export function repoOf({ name, folder, remote }: ProjectSource): string {
  const own = (folder ?? "").split(/[/\\]/u).findLast((part) => part.trim() !== "") ?? name;
  return slugOf(remote ?? "") ?? own.trim().toLowerCase().replaceAll(/\s+/gu, "-");
}

/** The path of a remote without its host, or `null` for one that is a folder. */
function slugOf(remote: string): string | null {
  const text = remote.trim().toLowerCase();
  const path =
    /^(?!file:)[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/u.exec(text)?.[1] ??
    // As in `git@github.com:example/storefront.git`. A single letter is a drive of Windows.
    /^(?:[^/@:]+@)?[^/@:]{2,}:(?!\/\/)(.+)$/u.exec(text)?.[1] ??
    /^[^/:]+\.[^/:]+\/(.+)$/u.exec(text)?.[1];
  const slug = (path ?? "").replace(/[?#].*$/u, "").replace(/^\/+/u, "").replace(/\/+$/u, "").replace(/\.git$/u, "");
  return /^[^/\s]+(?:\/[^/\s]+)+$/u.test(slug) ? slug : null;
}
