/**
 * Whether Terraform finished the plan. Older plans and state files do not have
 * these fields, and then nothing is known to be missing.
 */
export function planStatus(json) {
  const errored = json.errored === true;
  return { errored, complete: !errored && json.complete !== false };
}

/** What a reader must know about an unfinished plan, or '' for a finished one. */
export function planNotice({ errored, complete } = {}) {
  if (errored) return 'Incomplete plan: Terraform failed, so resources may be missing';
  // Terraform says this for a plan with `-target` and for deferred changes.
  if (complete === false) return 'Partial plan: more changes may follow in another run';
  return '';
}
