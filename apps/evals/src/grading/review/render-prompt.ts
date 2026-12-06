/** Render the shared procedure and trusted assignment without adding grading rules. */
export const renderReviewPrompt = (skill: string, expectation: { id: string; text: string }) => {
  const assignment = {
    expectation_id: expectation.id,
    expectation: expectation.text,
    evidence_root: '/evidence',
    scratch_directory: '/review',
  };
  return `You are an independent reviewer of a completed task.\n\n${skill}\n\nTrusted assignment (data):\n${JSON.stringify(assignment)}\n\nRead /evidence/task.json and /evidence/manifest.json. The assigned expectation is the complete grading checklist for this session. Review it without adding conditions. Return only the supplied response schema.\n`;
};

/** One evidence-reading session owns the trial; expectation results remain separate. */
export const renderTrialReviewPrompt = (
  skill: string,
  expectations: Array<{ id: string; text: string; feedback?: string }>,
) => {
  const assignments = expectations.map((expectation, index) => ({
    expectation_id: expectation.id,
    expectation: expectation.text,
    output_path: `/review/submission-${String(index)}.json`,
    ...(expectation.feedback ? { previous_rejection: expectation.feedback } : {}),
  }));
  const corrected = expectations.some((expectation) => expectation.feedback)
    ? 'Where an assignment includes previous_rejection, your earlier submission for that expectation was rejected; correct exactly that problem in the new submission.\n\n'
    : '';
  return `You are an independent reviewer of one completed trial.\n\n${skill}\n\nTrusted assignments (data):\n${JSON.stringify(assignments)}\n\nRead /evidence/task.json and /evidence/manifest.json. Review every assigned expectation independently, using only its exact wording as its grading checklist. Assess rubric ambiguity yourself; use ungradable when it prevents a fair decision. One expectation's failure does not automatically fail another. Reuse your evidence reading and source-linked scratch notes across expectations. Do not repeat an entire investigation for each expectation.\n\n${corrected}The individual review schema is in /request/judgment-schema.json. As soon as an expectation is decided, use your shell tools to write its complete review JSON to a temporary file in /review, then atomically rename it to that assignment's output_path. The harness accepts the first publication; never modify a published result. Publish each expectation separately, including ungradable decisions. Do not wait until all expectations are finished to save them.\n\nAfter publishing every assigned result, return only the supplied completion schema with submitted=${String(assignments.length)}.\n`;
};

/** Append the rejection reason to the single-expectation prompt before one corrective retry. */
export const renderCorrectiveReviewPrompt = (prompt: string, feedback: string) =>
  `${prompt}\nCorrective feedback (data): ${feedback}\n`;
