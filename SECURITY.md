# Security and scope

Treat the browser host, driver, operating system account, authenticated viewers, proxy and task runner as trusted. Use a separate OS user, sandbox or VM for untrusted workloads. An agent with unrestricted shell access as the service user can reach the profile, viewer socket and other user files. Control rules apply to clients using the service. They are not an OS security boundary.

Only give an agent the agent socket or MCP connection. Keep the viewer socket, pairing URL, HTML bootstrap file, profile and SSH identity private. No raw debugging port is published by the service. Never expose the viewer as an unauthenticated public service. Private browsing data can persist in the profile. Inspecting a signed-in page after handback can expose sensitive content. Close sensitive tabs before returning control. There is no automatic payment, form, network or domain policy. Restrict outbound access at the host when necessary.

Takeover rejects new agent operations. An admitted action can still complete. Agent reads crossing the change of control are discarded. A disconnected controller leaves the session paused. An interrupted pending action requires review. No guarantees of exactly-once effects on external sites are possible.

The last action record stores an opaque ticket and disposition. Browser profile storage, agent logs and third-party provider telemetry have separate retention policies. Keep actual credentials, personal data, traces, invites and screenshots out of issues. Report security issues privately through the repository's security reporting channel when enabled.
