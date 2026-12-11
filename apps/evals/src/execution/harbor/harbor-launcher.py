import asyncio
import json
import sys
import socket
from importlib.metadata import version
from pathlib import Path

from harbor import Job
from harbor.models.job.config import JobConfig
from harbor.trial.hooks import TrialEvent
import importlib.util

agent_spec = importlib.util.spec_from_file_location('malm_agents', Path(__file__).with_name('harbor-agents.py'))
agents = importlib.util.module_from_spec(agent_spec)
sys.modules[agent_spec.name] = agents
agent_spec.loader.exec_module(agents)


handoff_spec = importlib.util.spec_from_file_location('malm_task_handoff', Path(__file__).with_name('harbor-task-handoff.py'))
handoff = importlib.util.module_from_spec(handoff_spec)
handoff_spec.loader.exec_module(handoff)


assignment_spec = importlib.util.spec_from_file_location('malm_assignment', Path(__file__).with_name('harbor-assignment.py'))
assignment_module = importlib.util.module_from_spec(assignment_spec)
sys.modules[assignment_spec.name] = assignment_module
assignment_spec.loader.exec_module(assignment_module)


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
    selected, names, bindings_required = assignment_module.read_assignment(assignment)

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
                if bindings_required:
                    binding = trial['model_credential']
                    # A plan execution has no API key: Claude Code sends its own
                    # credential in Authorization and the gateway grant travels
                    # in a separate custom header. Never add an API key here.
                    plan_agent = (
                        planned.agent.import_path == 'malm_agents:DirectClaudeCode'
                        and planned.agent.kwargs.get('mounted_oauth_token_path')
                    )
                    codex_plan_agent = (
                        planned.agent.import_path == 'malm_agents:PreparedCodex'
                        and planned.agent.kwargs.get('mounted_auth_json_path')
                    )
                    planned.environment = assignment_module.without_plan_secret(
                        planned.environment,
                        'claude-plan' if plan_agent else 'chatgpt-plan' if codex_plan_agent else None,
                    )
                    if plan_agent:
                        planned.agent = agents.plan_agent_binding(planned.agent, binding)
                    elif codex_plan_agent:
                        planned.agent = agents.codex_plan_agent_binding(planned.agent, binding)
                    elif planned.agent.import_path not in ('malm_agents:DirectClaudeCode', 'malm_agents:PreparedCodex', 'malm_agents:PreinstalledOpenCode') or not planned.agent.kwargs.get('direct_credential'):
                        raise RuntimeError('Per-trial model forwarding requires a supported API-key agent')
                    else:
                        planned.agent = planned.agent.model_copy(deep=True)
                        target = planned.agent.kwargs['direct_credential']['target']
                        planned.agent.kwargs['direct_credential'] = {'source': binding['credential_env'], 'target': target}
                        base = binding['base_url']
                        if planned.agent.import_path == 'malm_agents:PreinstalledOpenCode':
                            provider = planned.agent.model_name.split('/', 1)[0]
                            planned.agent.kwargs['opencode_config'] = {**planned.agent.kwargs.get('opencode_config', {}), 'provider': {provider: {'options': {'baseURL': base.rstrip('/') + '/v1'}}}}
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

    if config.environment.import_path == 'malm_kubernetes:KubernetesEnvironment':
        kubernetes_spec = importlib.util.spec_from_file_location('malm_kubernetes', Path(__file__).with_name('harbor-kubernetes-environment.py'))
        kubernetes_environment = importlib.util.module_from_spec(kubernetes_spec)
        sys.modules[kubernetes_spec.name] = kubernetes_environment
        kubernetes_spec.loader.exec_module(kubernetes_environment)
    else:
        raise RuntimeError('Unsupported Malm environment adapter')
    job = await AssignedJob.create(config)
    if sys.argv[2:] == ['--check-plan']:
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
    bridge = handoff.HostBridge(reader, writer)
    handoff.install_task_handoff(bridge)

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
        if event.event == TrialEvent.START:
            if config.environment.import_path == 'malm_kubernetes:KubernetesEnvironment' and config.environment.kwargs['malm_kubernetes'].get('controller_managed'):
                grant = reply['placement']
                # Missing authority is enforced in the individual environment setup.
                # Raising from Harbor's START hook would fail the whole job.
                if grant is None:
                    return
                if not grant or grant['intent']['pod_name'] != 'trial-' + str(event.trial_id).replace('-', ''):
                    raise RuntimeError('Trusted controller placement is required before preparation')
                kubernetes_environment.placements[str(event.trial_id)] = grant

    for event in (TrialEvent.START, TrialEvent.CANCEL, TrialEvent.END):
        job.add_hook(event, record_trial)
    try:
        result = await job.run()
        # Keep the exported aggregate beside Harbor's native evidence, not its launch files.
        (Path(config.jobs_dir) / "harbor-result.json").write_text(result.model_dump_json(indent=2) + "\n")
    finally:
        await bridge.close()


asyncio.run(main())
