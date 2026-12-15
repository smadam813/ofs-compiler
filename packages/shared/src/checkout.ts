import type { RepoRef } from "./resolved-model.js";

export function checkoutDir(repo: RepoRef, all: RepoRef[]): string {
  const shared = all.filter((r) => r.name === repo.name).length > 1;
  return shared ? `${repo.owner}-${repo.name}` : repo.name;
}
