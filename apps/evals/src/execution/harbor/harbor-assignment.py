"""Validate the controller's internal assignment before Harbor starts any trial.

The TypeScript writer owns this shape. The reader names `attempt`: the retired
`attempt_no` field from before the execution vocabulary change is rejected here
instead of after Harbor has already started.
"""

import os
import re
from collections import defaultdict, deque
from urllib.parse import urlsplit

TRIAL_ID = re.compile(r'scenario-\d+-coding-agent-\d+-repeat-\d+')
ENVIRONMENT_NAME = re.compile(r'[A-Za-z_][A-Za-z0-9_]*')


def without_plan_secret(environment, keep=None):
    """Each plan agent's pod mounts only its own plan credential; every other pod never sees one.

    `keep` names the plan this agent's pod mounts, if any.
    """
    runtime = environment.kwargs.get('malm_kubernetes', {})
    if 'plan_auth' not in runtime:
        return environment
    stripped = environment.model_copy(deep=True)
    plan_auth = stripped.kwargs['malm_kubernetes']['plan_auth']
    if keep is not None and keep in plan_auth.get('plans', ['claude-plan']):
        plan_auth['plans'] = [keep]
    else:
        del stripped.kwargs['malm_kubernetes']['plan_auth']
    return stripped


def _read_binding(trial, source_environment, bound_names, bound_values):
    binding = trial.get('model_credential', {})
    if not isinstance(binding, dict):
        raise RuntimeError('Per-trial model credential bindings are missing or not isolated')
    source = binding.get('credential_env', '')
    base_url = binding.get('base_url', '')
    if not isinstance(source, str) or not isinstance(base_url, str):
        raise RuntimeError('Per-trial model credential bindings are missing or not isolated')
    nonce = source_environment.get(source, '')
    url = urlsplit(base_url)
    if (
        not ENVIRONMENT_NAME.fullmatch(source)
        or not nonce.strip()
        or source in bound_names
        or nonce in bound_values
        or url.scheme not in ('http', 'https')
        or not url.hostname
        or url.username
        or url.password
        or url.query
        or url.fragment
    ):
        raise RuntimeError('Per-trial model credential bindings are missing or not isolated')
    bound_names.add(source)
    bound_values.add(nonce)


def read_assignment(document, environ=None):
    """Return (selected, names, bindings_required) after validating every trial.

    `selected` maps (scenario_id, agent_index) to the queued trials in
    launch order; `names` maps the Harbor trial name to its assigned trial.
    """
    source_environment = os.environ if environ is None else environ
    trials = document.get('trials') if isinstance(document, dict) else None
    if not isinstance(trials, list) or not trials:
        raise RuntimeError('Assignment has no selected trials')
    bindings_required = any(
        isinstance(trial, dict) and 'model_credential' in trial for trial in trials
    )
    selected = defaultdict(deque)
    names = {}
    bound_names, bound_values = set(), set()
    for trial in trials:
        if not isinstance(trial, dict):
            raise RuntimeError('Invalid assigned trial identity')
        trial_id, attempt = trial.get('trial_id'), trial.get('attempt')
        if (
            not isinstance(trial_id, str)
            or not TRIAL_ID.fullmatch(trial_id)
            or type(attempt) is not int
            or attempt < 1
        ):
            raise RuntimeError('Invalid assigned trial identity')
        scenario_id = trial.get('scenario_id')
        agent_index = trial.get('coding_agent_index')
        if (
            not isinstance(scenario_id, str)
            or not scenario_id
            or type(agent_index) is not int
            or agent_index < 0
        ):
            raise RuntimeError('Invalid assigned trial selection')
        name = f'{trial_id}__a{attempt}'
        if name in names:
            raise RuntimeError('Duplicate assigned trial identity')
        names[name] = trial
        if bindings_required:
            _read_binding(trial, source_environment, bound_names, bound_values)
        selected[(scenario_id, agent_index)].append(trial)
    return selected, names, bindings_required
