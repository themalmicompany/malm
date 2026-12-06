"""The model gateway's one per-trial egress rule; no Harbor or cluster client."""

import ipaddress
import re


def model_gateway_egress(model_peer, protected, control_addresses):
    """One model egress rule. A Service ClusterIP never matches after DNAT, so
    a chart-managed gateway is selected by its pods' namespace and component."""
    address = ipaddress.ip_address(model_peer["address"])
    port = model_peer["port"]
    if (
        address.version != 4
        or not address.is_private
        or address.is_loopback
        or address.is_link_local
        or str(address) in protected - control_addresses
        or type(port) is not int
        or not 1024 <= port <= 65535
    ):
        raise ValueError(
            "The model gateway must be one authorized private backend endpoint outside compute nodes."
        )
    namespace = model_peer.get("namespace")
    component = model_peer.get("component")
    if (namespace is None) != (component is None):
        raise ValueError(
            "The model gateway namespace and component label must be given together."
        )
    if namespace is not None:
        if (
            not isinstance(namespace, str)
            or not re.fullmatch(r"[a-z0-9](?:[-a-z0-9]*[a-z0-9])?", namespace)
        ):
            raise ValueError("The model gateway namespace is invalid.")
        if not isinstance(component, str) or not re.fullmatch(
            r"[a-z0-9](?:[-a-z0-9]*[a-z0-9])?", component
        ):
            raise ValueError("The model gateway component label is invalid.")
        return {
            "to": [
                {
                    "namespaceSelector": {
                        "matchLabels": {"kubernetes.io/metadata.name": namespace}
                    },
                    "podSelector": {
                        "matchLabels": {"app.kubernetes.io/component": component}
                    },
                }
            ],
            "ports": [{"protocol": "TCP", "port": port}],
        }
    return {
        "to": [{"ipBlock": {"cidr": f"{address}/32"}}],
        "ports": [{"protocol": "TCP", "port": port}],
    }
