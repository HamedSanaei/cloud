# Hetzner acceptance and separately billed resources

Issue #23 remains open for dedicated-project acceptance and implementation of independent resources. The PR exercises the existing lifecycle against a scripted provider and a disposable PostgreSQL database. Live project permissions, provider outcomes, ingress, provider invoices and production rollout still require operator evidence.

## Dedicated-project acceptance

Record the authorized scope, cost cap and test window alongside the project alias, composite Parserver resource ID, provider resource ID and approved access method. Use a disposable project and VM with no customer data or workload. Validate the provider token's project from the Hetzner Console and negative-test reads against a different project's fixture. Store only redacted action IDs and timings in the test report. Keep console receipts, tokens and passwords in the approved secret channel.

| Scenario | Evidence required |
| --- | --- |
| Power and reboot | Issue forced off, graceful shutdown, power on, reboot and reset in sequence. Record action receipts, authoritative observations and final UI states. Repeat checks after a worker restart and delayed or ambiguous responses. |
| Resize | Record target architecture, storage and location, disk constraint, quote, baseline, provider action and observed power and disk outcome. Check that a retry cannot resize or debit twice. |
| Rebuild and reset password | Record image and protection checks, action outcome and single-use secret reveal. Revoke or rotate credentials when done. |
| Console and monitoring | Open the authenticated browser console through staging ingress. Verify WebSocket upgrade, reconnect/expiry behavior and cross-user denial. Verify monitoring samples and callback/worker health without exporting credentials. |
| Deletion and renewal | Baseline the fixture's wallet and active subscription. Test a renewal-boundary race and ambiguous provider response, then verify provider absence, billing fence, final local state and ledger after a restart. Check surviving resources independently before cleanup. |
| Migration and rollback | Snapshot the staging database, migrate first, verify API and exactly one worker scheduler, exercise browser flows, rehearse rollback of the application binaries and retain the additive schema with live outbox records. Record deployment owner and sign-off. |

Keep an evidence row per scenario with date, owner, code revision, provider IDs, status, receipt, final database/ledger state and any unresolved follow-up. The review gate requires an authorized report for each row and an independent check of outstanding project resources and provider charges.

## Ownership and accounting design

Store each independent resource with a local immutable ID, owning customer and wallet, provider, exact project, resource kind and external resource ID. The provider tuple must be unique. Establish ownership from creation receipts reconciled against an exact operation label or through an audited transfer with provider evidence. Treat parent servers and assignments as separate relationships. Enforce owner and project checks on both resources for attachment, detachment, assignment and restore. Snapshot and Backup restore also require explicit target ownership and data-loss confirmation. List operations must use customer-owned rows and authorize each resource before returning provider data.

At quote time, store the provider SKU or location price, tax and currency, observation time, FX and markup, unit and renewal interval, quantity, wallet and expiration. Record provider usage, attach/detach events and price versions independently from the compute subscription. Use an operation receipt and a unique ledger/invoice reference per billing period or accepted usage event. Reconcile unknown provider outcomes before retry, credit, or release of a hold. Keep durable records for detached and retained resources. End billing only with evidence matching the provider's charging rules and record how a refund or credit was calculated.

| Resource | Ownership and charging rule to validate |
| --- | --- |
| Snapshot | Retain project/image ownership after compute deletion. Meter provider-billed storage from its reported size and retention interval. Verify deletion or expiration before settling recurring charges. Restore/rebuild checks image and target permissions and verifies loss-of-data confirmation. |
| Backup | Track the service against the original owned server and separately record price, enablement, restore points and billing policy. Verify the provider's retention behavior after disablement and compute deletion. Restore requires customer-authorized overwrite of a target. |
| Volume | Preserve ownership across detach and server deletion. Meter allocated capacity at the project's location and retain resize price history. Deletion requires a separate explicit request and confirmation of provider absence. |
| Floating or Primary IP | Preserve project-scoped ownership apart from assignment. Charge the relevant provider allocation and billing period while retained. Quote any separately billed replacement fee independently. Reject cross-tenant or cross-project assignment. |
| Firewall or private network | Own the configuration independently and validate every referenced server and attachment. Record current provider price and limits even for an unpriced SKU. Audit attachment changes and reconcile effects on affected members before removing the resource. |
| ISO and Rescue | ISO catalog visibility derives from the same project token. Record the exact ISO and attachment operation without persisting console credentials. Disclose compute billing during installer or Rescue use and independently account for any leased media or storage. |

Customer storage and network writes require API contract and provider tests, failure/timeout recovery, wallet reconciliation and property-specific confirmation before enabling the control. Existing verified primary IPv4 replacement uses its own lifecycle. See [customer server management](../CUSTOMER_SERVER_MANAGEMENT.md) and the [Hetzner Cloud API](https://docs.hetzner.cloud/reference/cloud).

## Windows Server feasibility (#71)

**Decision: no-go for sales.** Hetzner documents manual x86 installation with appropriate licensing and VirtIO drivers. The custom ISO policy says Windows ISOs are unsupported. There is no confirmed licensed Windows ISO in the intended project and no authorized Windows guest or RDP test for this PR. Microsoft SPLA and Windows Server Service Provider Use Rights are starting points for the licensing review. Confirm the applicable Standard or Datacenter edition, provider hosting rights and activation process with the license holder before choosing an image. [Hetzner Windows guide](https://docs.hetzner.com/cloud/servers/windows-on-cloud/) · [Custom ISO policy](https://docs.hetzner.com/cloud/servers/faq/#how-can-i-get-a-custom-iso) · [Microsoft SPLA guidance](https://www.microsoft.com/licensing/guidance/SPLA) · [Windows Server SPUR](https://www.microsoft.com/licensing/spur/en-US/productoffering/WindowsServer/all)

The project-scoped discovery command uses the configured outbound Hetzner policy and one exact configured project credential. It reads paginated `GET /isos` and `GET /server_types`. It lists catalog IDs, descriptions, architectures and visibility and checks explicit IDs for both media. Null architecture is possible for uploaded media and requires independent confirmation. Plan candidates are limited to x86 CX, CPX and CCX. Results are project-internal and a catalog match only permits further investigation. From the backend directory on an authorized operator host:

```sh
npm run hetzner:windows-media -- <configured-project-id>
npm run hetzner:windows-media -- <configured-project-id> <approved-windows-iso-id> <approved-virtio-iso-id>
```

Use a read-only credential for discovery. The CLI exits 2 if the catalog needs review and 1 on an API, configuration or project error. A test fixture exercises private media from precisely the selected credential, pagination, no media, wrong architecture and refusal to fall back to another project. No project quota, media contents or project access was verified against Hetzner. [Hetzner Cloud API](https://docs.hetzner.cloud/reference/cloud) · [Hetzner API architecture behavior](https://docs.hetzner.cloud/changelog)

- **Assisted ISO path.** Create only an approved disposable x86 VM after confirming edition-specific RAM and disk requirements, price and network availability. Hetzner can create servers, read catalog entries, attach/detach ISO, request a browser console and track power/ISO actions. Windows Setup and signed VirtIO storage, NetKVM and Balloon driver installation require guest interaction or separately proven installer automation. Switch ISO only after each action is reconciled and complete. Linux can serve as temporary tooling if warranted. An attached installer ISO and reboot are what initiate setup. [Hetzner Cloud API](https://docs.hetzner.cloud/reference/cloud) · [Hetzner Windows guide](https://docs.hetzner.com/cloud/servers/windows-on-cloud/)
- **Licensed golden snapshot path.** Prefer evaluating this for repeatable provisioning once the initial installation and hosting rights are confirmed. Generalize and seal a licensed reference system using the supported Sysprep workflow, avoid storing reusable login secrets or active keys, restrict snapshot access to the project and validate a fresh clone's machine identity, per-VM credentials and activation. Check that the provider and licensing terms permit both capture and clone. [Hetzner snapshot overview](https://docs.hetzner.com/cloud/servers/backups-snapshots/overview/) · [Windows Server SPUR](https://www.microsoft.com/licensing/spur/en-US/productoffering/WindowsServer/all)
- **Guest acceptance.** Verify actual storage/network drivers, IPv4 gateway/DNS, IPv6 where offered, offline/online behavior, time synchronization and reboot persistence. Test RDP through an approved restricted source or bastion and validate distinct administrator credentials. Sign off after testing interrupted setup, incorrect media and drivers, timeout, concurrency, wrong-project lookup and no duplicate VM or debit. [Hetzner cloud ISO gateway configuration](https://docs.hetzner.com/cloud/servers/iso-installation-gateway/)

The gating evidence is an approved media inventory, an authorization with cost limit, a legal activation decision and a successful disposable VM report. The current readiness result remains no-go until those gates pass.
