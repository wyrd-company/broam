import assert from "node:assert/strict";
import { test } from "node:test";

import { repoOf } from "./repo.ts";

test("a repository is the path of its remote in lower case, however the remote is written", () => {
  for (const remote of ["git@github.com:Example/Storefront.git", "https://github.com/example/storefront", "https://token@github.com/example/storefront.git/", "ssh://git@github.com:22/example/storefront.git", "github.com/Example/Storefront", "work:example/storefront"]) assert.equal(repoOf({ name: "x", folder: "/work/x", remote }), "example/storefront", remote);
  assert.equal(repoOf({ name: "x", remote: "https://gitlab.example.com/shop/web/app.git" }), "shop/web/app");
});

test("without a remote it is the name of the folder, and else that of the project", () => {
  for (const remote of [null, "", "/srv/git/storefront.git", "file:///srv/git/storefront.git", "C:\\git\\storefront", "../storefront"]) assert.equal(repoOf({ name: "x", folder: "/work/My Shop/", remote }), "my-shop", String(remote));
  assert.equal(repoOf({ name: "My  Shop" }), "my-shop");
});
