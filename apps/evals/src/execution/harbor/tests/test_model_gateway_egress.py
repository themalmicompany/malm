import json
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

spec = spec_from_file_location(
    'model_gateway', Path(__file__).parent.parent / 'harbor-model-gateway.py'
)
module = module_from_spec(spec)
spec.loader.exec_module(module)

FIXTURE = Path(__file__).with_name('fixtures') / 'model-gateway-environment.json'


class ModelGatewayEgressTest(unittest.TestCase):
    def test_the_ts_written_environment_selects_the_gateway_namespace_and_pods(self):
        document = json.loads(FIXTURE.read_text())
        self.assertEqual(
            module.model_gateway_egress(
                document['model_gateway'], protected=set(), control_addresses=set()
            ),
            {
                'to': [
                    {
                        'namespaceSelector': {
                            'matchLabels': {'kubernetes.io/metadata.name': 'malm'}
                        },
                        'podSelector': {
                            'matchLabels': {'app.kubernetes.io/component': 'model-gateway'}
                        },
                    }
                ],
                'ports': [{'protocol': 'TCP', 'port': 3110}],
            },
        )

    def test_an_external_gateway_stays_a_single_private_ip_peer(self):
        self.assertEqual(
            module.model_gateway_egress(
                {'address': '10.0.0.5', 'port': 3110},
                protected=set(),
                control_addresses=set(),
            ),
            {
                'to': [{'ipBlock': {'cidr': '10.0.0.5/32'}}],
                'ports': [{'protocol': 'TCP', 'port': 3110}],
            },
        )

    def test_an_unsafe_gateway_peer_or_namespace_is_refused(self):
        for peer in (
            {'address': '8.8.8.8', 'port': 3110},
            {'address': '10.43.0.10', 'port': 80},
            {'address': '10.43.0.10', 'port': 3110, 'namespace': 'Malm', 'component': 'model-gateway'},
            {
                'address': '10.43.0.10',
                'port': 3110,
                'namespace': 'malm_gateway',
                'component': 'model-gateway',
            },
            {'address': '10.43.0.10', 'port': 3110, 'namespace': 'malm'},
            {'address': '10.43.0.10', 'port': 3110, 'component': 'model-gateway'},
            {'address': '10.43.0.10', 'port': 3110, 'namespace': '', 'component': 'model-gateway'},
            {
                'address': '10.43.0.10',
                'port': 3110,
                'namespace': 'malm',
                'component': 'Model_Gateway',
            },
        ):
            with self.assertRaises(ValueError):
                module.model_gateway_egress(peer, protected=set(), control_addresses=set())


if __name__ == '__main__':
    unittest.main()
