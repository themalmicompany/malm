"""The E2B adapter caps the sandbox lifetime, labels it and adds the model-key rule."""

import sys
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from harbor.models.task.config import NetworkMode

spec = spec_from_file_location(
    'e2b_environment',
    Path(__file__).parent.parent / 'harbor-e2b-environment.py',
)
module = module_from_spec(spec)
spec.loader.exec_module(module)


class FakeSecret:
    @staticmethod
    def fill(name):
        return {'fill': name}


def synthetic_environment(*, timeout=None, labels=None, model_secret=None, network=None):
    environment = object.__new__(module.MalmE2BEnvironment)
    environment._sandbox_timeout_sec = timeout or module.DEFAULT_SANDBOX_TIMEOUT_SEC
    environment._labels = labels or {}
    environment._model_secret = model_secret
    environment._template_name = 'malm-task__abc'
    environment._persistent_env = {}
    environment.task_env_config = SimpleNamespace(env={})
    environment.environment_name = 'malm-task'
    environment.session_id = 'session-1'
    environment._network_policy = network or SimpleNamespace(network_mode=NetworkMode.PUBLIC)
    environment._sandbox = None
    return environment


class ProviderSettingsTest(unittest.TestCase):
    def test_defaults_cap_the_lifetime(self):
        self.assertEqual(
            module.read_provider_settings(None),
            {
                'sandbox_timeout_sec': module.DEFAULT_SANDBOX_TIMEOUT_SEC,
                'labels': {},
                'model_secret': None,
            },
        )
        self.assertEqual(module.DEFAULT_SANDBOX_TIMEOUT_SEC, 3600)

    def test_settings_are_read_and_the_host_is_normalised(self):
        settings = module.read_provider_settings(
            {
                'sandbox_timeout_sec': 900,
                'labels': {'malm_execution_id': 'execution-1'},
                'model_secret': {'name': 'malm-model', 'host': 'API.Anthropic.com', 'header': 'x-api-key'},
            }
        )
        self.assertEqual(settings['sandbox_timeout_sec'], 900)
        self.assertEqual(settings['labels'], {'malm_execution_id': 'execution-1'})
        self.assertEqual(
            settings['model_secret'],
            {'name': 'malm-model', 'host': 'api.anthropic.com', 'header': 'x-api-key'},
        )

    def test_unknown_fields_and_bad_lifetimes_are_rejected(self):
        for value in (
            {'unexpected': True},
            {'sandbox_timeout_sec': True},
            {'sandbox_timeout_sec': '900'},
            {'sandbox_timeout_sec': 59},
            {'sandbox_timeout_sec': 86_401},
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                module.read_provider_settings(value)

    def test_labels_and_the_model_secret_are_validated(self):
        for value in (
            {'labels': {'bad key': 'value'}},
            {'labels': {'ok': ''}},
            {'labels': {'ok': 'line\nbreak'}},
            {'labels': ['not', 'a', 'mapping']},
            {'model_secret': {'name': 'malm-model', 'host': 'https://api.anthropic.com', 'header': 'x-api-key'}},
            {'model_secret': {'name': 'malm-model', 'host': 'api.anthropic.com', 'header': 'bad header'}},
            {'model_secret': {'name': 'malm-model', 'host': 'api.anthropic.com'}},
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                module.read_provider_settings(value)

    def test_a_rejected_setting_names_what_to_change(self):
        with self.assertRaisesRegex(ValueError, 'unknown fields: unexpected'):
            module.read_provider_settings({'unexpected': True})
        with self.assertRaisesRegex(ValueError, '59'):
            module.read_provider_settings({'sandbox_timeout_sec': 59})
        with self.assertRaisesRegex(ValueError, "'bad key'"):
            module.read_provider_settings({'labels': {'bad key': 'value'}})


class ModelKeyRuleTest(unittest.IsolatedAsyncioTestCase):
    async def test_creation_caps_the_lifetime_labels_the_sandbox_and_rules_the_model_host(self):
        sandbox = object()
        create = AsyncMock(return_value=sandbox)
        environment = synthetic_environment(
            timeout=900,
            labels={'malm_execution_id': 'execution-1'},
            model_secret={'name': 'malm-model', 'host': 'api.anthropic.com', 'header': 'x-api-key'},
        )
        fake = SimpleNamespace(AsyncSandbox=SimpleNamespace(create=create), Secret=FakeSecret)
        with patch.dict(sys.modules, {'e2b': fake}):
            await environment._create_sandbox()
        self.assertIs(environment._sandbox, sandbox)
        self.assertEqual(
            create.await_args.kwargs,
            {
                'template': 'malm-task__abc',
                'metadata': {
                    'malm_execution_id': 'execution-1',
                    'environment_name': 'malm-task',
                    'session_id': 'session-1',
                    'malm_managed': 'true',
                    'malm_sandbox_provider': 'e2b',
                },
                'envs': {},
                'timeout': 900,
                'allow_internet_access': True,
                'network': {
                    'rules': {
                        'api.anthropic.com': [
                            {'transform': {'headers': {'x-api-key': {'fill': 'malm-model'}}}}
                        ]
                    }
                },
            },
        )

    async def test_malm_labels_cannot_be_overwritten_and_the_lifetime_is_short(self):
        create = AsyncMock(return_value=object())
        environment = synthetic_environment(
            labels={'malm_managed': 'false', 'session_id': 'spoofed'},
        )
        fake = SimpleNamespace(AsyncSandbox=SimpleNamespace(create=create), Secret=FakeSecret)
        with patch.dict(sys.modules, {'e2b': fake}):
            await environment._create_sandbox()
        metadata = create.await_args.kwargs['metadata']
        self.assertEqual(metadata['malm_managed'], 'true')
        self.assertEqual(metadata['session_id'], 'session-1')
        self.assertEqual(create.await_args.kwargs['timeout'], module.DEFAULT_SANDBOX_TIMEOUT_SEC)
        self.assertEqual(create.await_args.kwargs['network'], None)

    async def test_a_restricted_network_keeps_its_allowlist_and_gains_the_rule(self):
        environment = synthetic_environment(
            model_secret={'name': 'malm-model', 'host': 'api.anthropic.com', 'header': 'x-api-key'},
            network=SimpleNamespace(
                network_mode=NetworkMode.ALLOWLIST,
                allowed_hosts=['api.anthropic.com', 'registry.example.com'],
            ),
        )
        allowlist = {'allow_out': ['api.anthropic.com', 'registry.example.com'], 'deny_out': ['*']}
        with (
            patch.object(module.E2BEnvironment, '_sandbox_create_network_options', return_value=allowlist),
            patch.dict(sys.modules, {'e2b': SimpleNamespace(Secret=FakeSecret)}),
        ):
            options = environment._sandbox_create_network_options(environment.network_policy)
        self.assertEqual(
            options,
            {
                **allowlist,
                'rules': {
                    'api.anthropic.com': [
                        {'transform': {'headers': {'x-api-key': {'fill': 'malm-model'}}}}
                    ]
                },
            },
        )

    def test_the_rule_is_absent_when_the_sandbox_has_no_network(self):
        environment = synthetic_environment(
            model_secret={'name': 'malm-model', 'host': 'api.anthropic.com', 'header': 'x-api-key'},
            network=SimpleNamespace(network_mode=NetworkMode.NO_NETWORK),
        )
        self.assertIsNone(environment._sandbox_create_network_options())

    def test_the_rule_only_names_the_model_host(self):
        rule = module.secret_rule(
            {'name': 'malm-model', 'host': 'api.anthropic.com', 'header': 'x-api-key'},
            FakeSecret.fill,
        )
        self.assertEqual(
            rule,
            {
                'api.anthropic.com': [
                    {'transform': {'headers': {'x-api-key': {'fill': 'malm-model'}}}}
                ]
            },
        )
