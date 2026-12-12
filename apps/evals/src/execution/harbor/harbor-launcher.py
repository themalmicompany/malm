import asyncio
import json
import os
import signal
import sys
import socket
from importlib.metadata import version
from pathlib import Path

from harbor import Job
from harbor.models.environment_type import EnvironmentType
from harbor.models.job.config import JobConfig
from harbor.trial.hooks import TrialEvent
import importlib.util

agent_spec = importlib.util.spec_from_file_location('malm_agents', Path(__file__).with_name('harbor-agents.py'))
agents = importlib.util.module_from_spec(agent_spec)
sys.modules[agent_spec.name] = agents
agent_spec.loader.exec_module(agents)


assignment_spec = importlib.util.spec_from_file_location('malm_assignment', Path(__file__).with_name('harbor-assignment.py'))
assignment_module = importlib.util.module_from_spec(assignment_spec)
sys.modules[assignment_spec.name] = assignment_module
assignment_spec.loader.exec_module(assignment_module)


KUBERNETES_IMPORT = 'malm_kubernetes:KubernetesEnvironment'
E2B_IMPORT = 'malm_e2b:MalmE2BEnvironment'
# The launcher accepts Malm's Kubernetes environment and Harbor's stock
# environments by name. A provider runs Malm's subclass, which caps the sandbox
# lifetime and adds the model-key rule, instead of Harbor's stock class.
ADAPTERS = {
    KUBERNETES_IMPORT: ('kubernetes', 'malm_kubernetes', 'harbor-kubernetes-environment.py'),
    E2B_IMPORT: ('provider', 'malm_e2b', 'harbor-e2b-environment.py'),
}
PROVIDER_ENVIRONMENTS = {EnvironmentType.E2B: E2B_IMPORT}
DIRECT_AGENTS = (
    'malm_agents:DirectClaudeCode',
    'malm_agents:PreparedCodex',
    'malm_agents:PreinstalledOpenCode',
)
# The real model key stays with Malm; the provider's proxy adds it for the model
# host only, so the sandbox gets a placeholder that cannot authenticate anywhere.
SANDBOX_PROXY_KEY_ENV = 'MALM_SANDBOX_PROXY_KEY'
SANDBOX_PROXY_KEY = 'malm-sandbox-proxy-placeholder'


def configure_environment(config):
    """Accept a stock provider name or Malm's own environment; return how it runs."""
    environment = config.environment
    if environment.import_path is None:
        replacement = PROVIDER_ENVIRONMENTS.get(environment.type)
        if replacement is None:
            name = environment.type.value if environment.type is not None else 'unknown'
            raise RuntimeError(f'The {name} sandbox environment is not supported by Malm yet.')
        environment.import_path = replacement
        environment.type = None
    adapter = ADAPTERS.get(environment.import_path)
    if adapter is None:
        raise RuntimeError('Unsupported Malm environment adapter')
    return adapter


def load_environment_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def provider_agent_binding(planned_agent):
    """Keep the real model key out of a provider sandbox: the provider's proxy adds it."""
    if planned_agent.kwargs.get('mounted_oauth_token_path'):
        raise RuntimeError(
            "A Claude plan run needs Malm's Kubernetes sandbox; a provider run is not supported yet."
        )
    direct = planned_agent.kwargs.get('direct_credential')
    if planned_agent.import_path not in DIRECT_AGENTS or not isinstance(direct, dict):
        raise RuntimeError('A provider run requires a supported API-key agent')
    target = direct.get('target')
    if not isinstance(target, str):
        raise RuntimeError('A provider run requires a supported API-key agent')
    agent = planned_agent.model_copy(deep=True)
    agent.kwargs['direct_credential'] = {'source': SANDBOX_PROXY_KEY_ENV, 'target': target}
    return agent


def require_provider_model_rule(settings):
    """A provider sandbox holds only a placeholder; refuse a run with no rule to fill it."""
    if settings['model_secret'] is None:
        raise RuntimeError(
            'A provider run needs the model secret rule so its proxy adds the key; no sandbox was started.'
        )


def _raise_keyboard_interrupt(_signum, _frame):
    raise KeyboardInterrupt


def install_sigterm_handler():
    """SIGTERM must stop the sandbox and record the cancel; Harbor ignores SIGINT for minutes."""
    signal.signal(signal.SIGTERM, _raise_keyboard_interrupt)


def load_handoff():
    """The handoff module is copied next to the launcher in the job directory."""
    spec = importlib.util.spec_from_file_location('malm_task_handoff', Path(__file__).with_name('harbor-task-handoff.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


async def main():
    if version("harbor") != "0.22.0":
        raise RuntimeError("Evaluation requires Harbor 0.22.0")
    root = Path(sys.argv[1])
    config = JobConfig.model_validate(json.loads((root / "harbor-job.json").read_text()))
    assignment = json.loads((root / 'malm-assignment.json').read_text())
    workspace_value = assignment.get('workspace_directory') if isinstance(assignment, dict) else None
    if not isinstance(workspace_value, str):
        raise RuntimeError('Assignment workspace differs from the launcher directory')
    workspace = Path(workspace_value).resolve()
    if workspace != root.resolve().parent.parent:
        raise RuntimeError('Assignment workspace differs from the launcher directory')
    passed = list(sys.argv[2:])
    kind, module_name, module_file = configure_environment(config)
    environment_module = load_environment_module(module_name, module_file)
    provider = kind == 'provider'
    selected, names, bindings_required = assignment_module.read_assignment(assignment)
    if provider:
        # `read_assignment` still checks the controller's own binding; the sandbox
        # never reads it. The provider's proxy supplies the key at the model host.
        require_provider_model_rule(
            environment_module.read_provider_settings(config.environment.kwargs.get('malm_provider'))
        )
        os.environ[SANDBOX_PROXY_KEY_ENV] = SANDBOX_PROXY_KEY
    install_sigterm_handler()

    # Harbor 0.22.0 builds a Cartesian matrix; narrow its plan before any trial starts.
    class AssignedJob(Job):
        def _init_trial_configs(self):
            super()._init_trial_configs()
            narrowed = []
            for planned in self._trial_configs:
                key = (Path(planned.task.path).name, self.config.agents.index(planned.agent))
                if not selected[key]:
                    continue
                trial = selected[key].popleft()
                planned.trial_name = f"{trial['trial_id']}__a{trial['attempt']}"
                planned.trials_dir = workspace / 'trials' / trial['trial_id'] / 'attempts' / str(trial['attempt']) / 'evidence' / 'harbor'
                if provider:
                    # The proxy adds the real key at the model host, so the agent
                    # always holds the placeholder, with or without a binding.
                    planned.agent = provider_agent_binding(planned.agent)
                elif bindings_required:
                    binding = trial['model_credential']
                    # A plan execution has no API key: Claude Code sends its own
                    # credential in Authorization and the gateway grant travels
                    # in a separate custom header. Never add an API key here.
                    plan_agent = (
                        planned.agent.import_path == 'malm_agents:DirectClaudeCode'
                        and planned.agent.kwargs.get('mounted_oauth_token_path')
                    )
                    if not plan_agent:
                        planned.environment = assignment_module.without_plan_secret(planned.environment)
                    if plan_agent:
                        planned.agent = agents.plan_agent_binding(planned.agent, binding)
                    elif planned.agent.import_path not in DIRECT_AGENTS or not planned.agent.kwargs.get('direct_credential'):
                        raise RuntimeError('Per-trial model forwarding requires a supported API-key agent')
                    else:
                        planned.agent = planned.agent.model_copy(deep=True)
                        target = planned.agent.kwargs['direct_credential']['target']
                        planned.agent.kwargs['direct_credential'] = {'source': binding['credential_env'], 'target': target}
                        base = binding['base_url']
                        if planned.agent.import_path == 'malm_agents:PreinstalledOpenCode':
                            provider_name = planned.agent.model_name.split('/', 1)[0]
                            planned.agent.kwargs['opencode_config'] = {**planned.agent.kwargs.get('opencode_config', {}), 'provider': {provider_name: {'options': {'baseURL': base.rstrip('/') + '/v1'}}}}
                        else:
                            planned.agent.env.update(
                                agents.direct_agent_environment(
                                    planned.agent.import_path, target, base
                                )
                            )
                narrowed.append(planned)
            if len(narrowed) != len(names) or any(selected.values()):
                raise RuntimeError('Assigned trials differ from the prepared Harbor matrix')
            self._trial_configs = narrowed

    job = await AssignedJob.create(config)
    if passed == ['--check-plan']:
        planned = []
        for trial in job._trial_configs:
            entry = {**names[trial.trial_name], 'trials_dir': str(trial.trials_dir)}
            if bindings_required:
                entry['model_credential'] = {'credential_env': trial.agent.kwargs['direct_credential']['source'], 'base_url': names[trial.trial_name]['model_credential']['base_url']}
            planned.append(entry)
        print(json.dumps({'trials': planned}))
        return
    # Node provides FD 3 separately from stdout/stderr. TypeScript acknowledges
    # each event only after validating and saving the Malm trial record.
    reader, writer = await asyncio.open_connection(sock=socket.socket(fileno=3))
    handoff_module = load_handoff()
    bridge = handoff_module.HostBridge(reader, writer)
    handoff_module.install_task_handoff(bridge)

    async def record_trial(event):
        message = {
            'harbor_trial_id': str(event.trial_id),
            'timestamp': event.timestamp.isoformat().replace('+00:00', 'Z'),
        }
        if event.event == TrialEvent.START:
            selected_trial = names[event.config.trial_name]
            message.update(
                event='trial_started',
                trial_id=selected_trial['trial_id'],
                attempt=selected_trial['attempt'],
                coding_agent_index=selected_trial['coding_agent_index'],
                scenario_id=Path(event.config.task.path).name,
                harbor_directory=str(event.config.trials_dir / event.trial_name),
            )
        elif event.event == TrialEvent.CANCEL:
            message['event'] = 'trial_cancelled'
        else:
            # Task exceptions affect execution; a failed debrief alone does not.
            errors = [event.result.exception_info] + [step.exception_info for step in event.result.step_results or [] if step.step_name == 'task']
            message.update(event='trial_finished', execution_failed=bool(any(errors)))
            if event.result.agent_info and event.result.agent_info.version:
                message['observed_coding_agent_version'] = event.result.agent_info.version

        reply = await bridge.request(message)
        if event.event == TrialEvent.START and not provider:
            if config.environment.kwargs['malm_kubernetes'].get('controller_managed'):
                grant = reply['placement']
                # Missing authority is enforced in the individual environment setup.
                # Raising from Harbor's START hook would fail the whole job.
                if grant is None:
                    return
                if not grant or grant['intent']['pod_name'] != 'trial-' + str(event.trial_id).replace('-', ''):
                    raise RuntimeError('Trusted controller placement is required before preparation')
                environment_module.placements[str(event.trial_id)] = grant

    for event in (TrialEvent.START, TrialEvent.CANCEL, TrialEvent.END):
        job.add_hook(event, record_trial)
    try:
        result = await job.run()
        # Keep the exported aggregate beside Harbor's native evidence, not its launch files.
        (Path(config.jobs_dir) / "harbor-result.json").write_text(result.model_dump_json(indent=2) + "\n")
    finally:
        await bridge.close()


if __name__ == '__main__':
    asyncio.run(main())
