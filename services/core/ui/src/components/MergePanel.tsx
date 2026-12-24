import type { MergeResult } from '../platform/library';

export interface RepoMergeState {
  busy: boolean;
  outcome: MergeResult | null;
}

/**
 * Merge to main, a visible act separate from Save (UI Core Views REQ-12): per repository, how many paths
 * differ between the working tree and main, the button, and a refusal's error with its paths when it has them.
 */
export function MergePanel({
  repos,
  states,
  onMerge,
}: {
  repos: { repo: string; unmerged?: number }[];
  states: Record<string, RepoMergeState | undefined>;
  onMerge: (repo: string) => void;
}) {
  return (
    <section aria-label="Merge to main" className="border-b border-border px-4 py-3">
      {repos.map(({ repo, unmerged }) => {
        const state = states[repo];
        const outcome = state?.outcome ?? null;
        return (
          <div key={repo} className="mb-2 last:mb-0">
            <div className="flex items-center gap-2">
              <span className="score-ui min-w-0 flex-1 truncate" aria-label={`${repo} unmerged`}>
                {repo}: <span data-field="unmerged">{unmerged ?? '?'}</span> unmerged
              </span>
              <button
                type="button"
                aria-label={`Merge ${repo} to main`}
                disabled={state?.busy === true}
                onClick={() => onMerge(repo)}
                className="score-ui cursor-pointer rounded-control border border-primary bg-primary px-2 py-0.5 text-primary-foreground disabled:opacity-50"
              >
                Merge to main
              </button>
            </div>
            {outcome !== null && outcome.ok && (
              <p role="status" className="m-0 mt-1 text-[13px] text-muted-foreground">
                {outcome.result === 'merged' ? 'Merged to main.' : 'Nothing to merge.'}
              </p>
            )}
            {outcome !== null && !outcome.ok && (
              <div role="alert" className="mt-1 text-[13px] text-destructive">
                <p className="m-0">{outcome.error}</p>
                {outcome.paths.length > 0 && (
                  <ul aria-label="Conflicting paths" className="m-0 pl-4">
                    {outcome.paths.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
