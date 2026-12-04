# ODF Macvlans — OCT extension

This is a **standalone ConsolePlugin** (`oct-odf-macvlans`). It is **OpenShift Community Tools (OCT)**, a **community project, not officially supported by Red Hat**. Do not describe it as official Red Hat software.

Do not add Community Tools category nav here. Users open this page from the storefront Storage hub (**Open** / `/community-tools/storage/odf-macvlans`).

## How this module fits OCT

This repository is an OCT extension. Build and release it as the guide says: **[Building an OCT extension](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md)** (oct-storefront `docs/extension-standard.md`). When this file and the guide disagree, the guide wins; fix this file. The exception: released identifiers (routes, proxy aliases, ports, Service and ServiceAccount names) stay as they are, even where they differ from the guide's conventions.

- **Shape:** plugin-only. The page does its work in the browser with the signed-in user's own permissions (console SDK); no backend, no companions.
- **Catalog entry:** oct-storefront `catalog/tools/oct-odf-macvlans.yaml`. After editing it, run `python3 scripts/gen-catalog.py` there; `catalog/community.yaml` is generated from the tool files and never edited by hand.
- **Current release model:** plugin-only rows (no manifest of their own). The storefront installs them from its bundled plugin manifest, `catalog/deploy/oct-odf-macvlans.yaml` (`deploy/install.yaml` here is the same file), and sets the row's image on the plugin Deployment. A release is the two image tags, the `v<x.y.z>` tag and a catalog pull request with two rows ([guide, 3.7](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#37-release-images-bundle-tag-catalog-pull-request)); in that pull request also bump the plugin image in `catalog/deploy/oct-odf-macvlans.yaml`, which `scripts/validate-catalog.sh` checks against the newest row. No storefront release is needed. A change to the manifests themselves (not only the image) changes that file, and reaches clusters only with a storefront release.

## Identifiers

| | Value |
| --- | --- |
| Plugin ID / ConsolePlugin / `package.json` `consolePlugin.name` | **`oct-odf-macvlans`** |
| Image | `quay.io/openshift-community-tools/oct-odf-macvlans:<semver>-ocp<major.minor>` |
| i18n | `plugin__oct-odf-macvlans` |

Display name is **ODF Macvlans**. No PVC, no sidecar, no RBAC in the bundle: every API call runs as the logged-in console user (cluster-admin) through the Console SDK proxy.

**Current version:** `0.2.0` (package.json / consolePlugin.version).

## What it does

Moves OpenShift Data Foundation (Ceph) traffic from the pod network onto dedicated macvlan networks, following Red Hat's "Enabling Multus support on an existing OpenShift Data Foundation cluster" (ODF **4.21+**). The user picks a node interface and gives a VLAN ID (optional) and a CIDR for the public network and, optionally, the cluster network. The tool:

1. Creates one `NodeNetworkConfigurationPolicy` per worker node (`oct-odf-macvlans-<node>`): VLAN interfaces `<iface>.<vlan>` plus a macvlan shim `odf-pub-shim` (mode bridge, promiscuous) with a static IP on the public network, so the host (CSI node plugin) can reach Ceph pods. One node at a time: each policy's enactment must be Available for the generation just written before the next policy is created; the first failure stops the rollout. Re-applying (VLAN or interface changed) adds `state: absent` entries for VLAN interfaces the previous version of the policy declared, unless they are in use (`interfacesInUse`): declared or referenced (bridge/bond port, `base-iface`) by another NNCP, the `master`/`device` of a NAD that isn't this tool's (NADs are watched cluster-wide), or, in NodeNetworkState, a port of something or the base of anything other than the shim. `validatePlan` (`existingVlan`) refuses a VLAN whose interface is in br-ex's chain on a target node, or already exists on a target node (not declared by this tool's policy for that node) under another name, with a controller, a non-link-local address, something other than the shim on it, or in `interfacesInUse`. A bare leftover (failed rollout, or the tool's policies deleted: NMState keeps the interface) is accepted with a note (`planNotes`) that the policy takes it over. Policy names over 63 characters (long node FQDNs) are cut with a hash suffix: NMState copies the name into the enactment's `nmstate.io/policy` label.
2. Creates NADs `openshift-storage/odf-public-network` and `odf-cluster-network`: macvlan bridge + whereabouts (the only supported CNI/IPAM).
3. Verifies every node reports the shim with its planned IP.
4. Runs Rook's Multus validation tool (optional, on by default): a Job with the image and service account of `deploy/rook-ceph-operator` running `rook multus validation run`. It pulls `quay.io/nginx/nginx-unprivileged`. The tool sets `blockOwnerDeletion` on its test objects, which OpenShift only allows with `update` on `configmaps/finalizers`; the Rook operator's account lacks it, so the page creates a Role/RoleBinding `oct-odf-macvlans-validation` (that one verb, `openshift-storage` only) before the Job and deletes it afterwards. A failed test's objects are removed by deleting `multus-validation-test-owner`.
5. Patches the ODF `StorageCluster` (`ocs.openshift.io/v1`): `spec.network.provider: multus`, `selectors.{public,cluster}`, `addressRanges.{public,cluster}`.
6. Waits until every OSD pod is Ready on the public network.
7. Settles Ceph. While Rook rolls the OSDs, OSDs on the old and new networks can't heartbeat each other. Some get marked down more than `osd_max_markdown_count` times and their `ceph-osd` exits, but the pod stays Ready (Rook's wrapper sleeps). The tool finds them by their log, restarts them one at a time, and waits for a fresh CephCluster health report with no `OSD_DOWN` / `PG_AVAILABILITY`.
8. Restarts MDS pods that are not on the public network, one at a time.

Once the StorageCluster uses this tool's NADs, the page shows a status card instead of the form. From there the user can re-run steps 6-8 (for example after a page reload) or run the validation tool in `--host-check-only` mode. Target nodes (schedulable workers) without a shim policy, such as workers added later, are listed with a button that creates their policies (copied from an existing one, next free shim IPs) the same one-node-at-a-time way. Stale `osd_failure` slow ops on a mon after the switch only clear when that mon restarts. The tool does not do this.

**Overlap checks** (`reservedRanges`): the CIDRs must not overlap the cluster/service networks (`Network` status), the machine networks (install-config in `kube-system/cluster-config-v1` and `Infrastructure.status.platformStatus.*.machineNetworks`), the API/ingress VIPs (`platformStatus.*.apiServerInternalIP(s)` / `ingressIP(s)`), node InternalIPs, every IPv4 subnet already on a node, and each node's default gateway and DNS servers (NodeNetworkState). The shim's prefix route would otherwise capture that traffic.

**Parent interface:** interfaces in br-ex's uplink chain (`brExChain`) are offered for VLANs only; an untagged network on them is refused (a macvlan can't sit on an OVS port, a VLAN on it works).

**Labels:** every runtime object (NNCPs, NADs, validation Role/RoleBinding/Job) gets `app.kubernetes.io/managed-by: oct-odf-macvlans` and `communitytools.io/extension: oct-odf-macvlans`.

**Address plan:** each CIDR is split in half. The lower half is for node shims (first node `.11`, then `+1` per node, sorted by name; a re-apply keeps each node's current shim IP while it is in the lower half and never reuses an IP that this tool's policy on another node, such as a cordoned worker, still holds), the upper half is the whereabouts pod range (`exclude` = lower half). The same layout is used by existing hand-built Multus clusters.

If NMState is missing, the page offers a one-click install (`src/utils/nmstate-install.ts`, kept byte-identical with oct-network-bond, -bridge and -vlan: reuses an existing `kubernetes-nmstate-operator` Subscription, gives the Subscription's namespace an OperatorGroup (and the Namespace for a new install) only when it has none and stops with a message when it has more than one (not checked for a reused Subscription whose installed CSV has Succeeded), takes the catalog source and channel from the package's PackageManifests (`redhat-operators` preferred when several catalogs carry it), plus the `NMState` instance).

## Exposed modules

| Module | Route | Description |
| --- | --- | --- |
| `OdfMacvlansPage` | `/community-tools/storage/odf-macvlans` | Prerequisites, form, review (shim IPs + YAML), apply with progress, inventory. |

## Code layout

| File | Role |
| --- | --- |
| `src/utils/odf-macvlans.ts` | Pure planning logic: CIDR math, validation, NNCP/NAD/StorageCluster builders, interface discovery. Unit tested (`yarn test`). |
| `src/utils/odf-actions.ts` | Cluster actions (Console SDK): NMState install, apply policies, NADs, shim check, validation Job, StorageCluster patch, OSD wait, Ceph settle (stopped-OSD restart), MDS restart. |
| `src/utils/k8s-resources.ts` | K8s models. ODF `StorageCluster` must use the full group `ocs.openshift.io`: Portworx also defines a `StorageCluster` kind. |
| `src/components/OdfMacvlansPage.tsx` | The page. |

## Safety rules

- ODF is changed only after every node policy is Available and every shim is up; a failed policy stops before ODF is touched.
- Moving ODF onto Multus is one-way. There is no "revert" and none should be added: ODF does not support moving back from Multus to the pod network.
- Never hardcode interfaces, VLANs, CIDRs or StorageCluster names (`oct-no-env-hardcoding.mdc`); everything comes from the form or the live cluster.
- The shim goes on every schedulable worker (where the ODF CSI node plugin runs), not only storage nodes.

## Verify

```bash
yarn install
yarn verify   # ts-check, check-i18n, check-repo, test, build (same as CI)
```

`yarn check-i18n --fix` adds missing translation keys. Contributor workflow and the maintainer-only release steps: [CONTRIBUTING.md](CONTRIBUTING.md).

Do not `oc apply` or push images unless asked.
