# Security notes

- Every route first passes DSH's own Host/Origin fence and browser authentication by calling `connection.requestRejection` (from `dsh-client-connection`): the `Host` must be loopback, the listener's bind IP, or a `trustedHosts` entry; `sec-fetch-site: cross-site` is refused and an attached `Origin` must name the same authority. This closes the DNS-rebinding gap that a custom header cannot cover. Routes mounted with `webServer.register` do not pass the official `/api` bridge, so the plugin must apply this check itself.
- Mutating HTTP routes additionally require the custom header `x-dsh-plugin: session-delete` (kept as a second line, and as the only check on older DSH builds without the `connection` service). If the admission check itself throws or returns a value outside its contract (`401 | 403 | undefined`), the request is rejected (500 `ADMISSION_FAILED`) rather than allowed through, and the detail goes to the Host log only.
- Session ids and trash entry names are validated against strict allowlists before any filesystem operation.
- Running sessions are refused (`409 RUNNING`); delete archives first, then moves data under `~/.dsh/trash/sessions/`.
- `tools/unhide.mjs` edits `storages/workspace.json` and must only be run while DSH is stopped.
- Please report security issues privately via GitHub Security Advisories on this repository.
