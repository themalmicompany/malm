export const validReleaseTitle = (title: string) =>
  /^(feat|fix|perf|revert|docs|test|build|ci|chore|refactor|style)(\([^()\r\n]+\))?!?: \S[^\r\n]*$/u.test(
    title,
  );

if (import.meta.main) {
  if (!validReleaseTitle(process.env['PR_TITLE'] ?? '')) {
    console.error(
      'Use a Conventional Commit title, for example: feat(evals): support queued execution',
    );
    process.exitCode = 1;
  }
}
