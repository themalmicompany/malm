# Outbound HTTP

`@malm/http-client` is the shared Axios transport for CLI API calls/downloads, provider calls, worker JSON control and model forwarding.

- Create a client for one explicit origin; credentials are supplied per request. Requests cannot escape that origin or follow redirects.
- Ambient HTTP proxies and automatic decompression are disabled. Requests ask for identity encoding; consumers validate the expected response protocol.
- Request bodies have explicit bounds. `readHttpBody` bounds buffered replies; streaming consumers enforce their own byte/hash/protocol limits.
- AbortSignal covers the response lifetime, including after headers. The caller owns streaming consumption and teardown.
- There are no transport retries. Feature owners retain only their explicitly safe read retry/reconciliation rules.
- Never log an Axios error/config object: it can contain authorization headers. Map transport failures into safe feature/API errors.

The S3 SDK retains its supported transport. HTTP servers, Python runtime proxies and native worker file upload/download paths remain separate. Those file paths combine file-descriptor durability, hash verification and uncertain-delivery handling; they are not a second general-purpose HTTP client and were not mechanically rewritten without runtime acceptance.

Other deliberate exceptions are isolated runner assets/MCP relay processes, Docker socket transport, native-executable fetching with its pinned DNS/egress policy, and web-grade probing with private-address protections. No general-purpose application fetch client remains beside the shared Axios owner.
