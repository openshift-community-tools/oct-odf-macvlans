# ODF Macvlans — OCT extension

This is a **standalone ConsolePlugin** (`oct-odf-macvlans`). It is **OpenShift Community Tools (OCT)**, a **community project, not officially supported by Red Hat**. Do not describe it as official Red Hat software.

Do not add Community Tools category nav here. Users open this page from the storefront Storage hub (**Open** / `/community-tools/storage/odf-macvlans`).

## How this module fits OCT

This repository is an OCT extension. Build and release it as the guide says: **[Building an OCT extension](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md)** (oct-storefront `docs/extension-standard.md`). When this file and the guide disagree, the guide wins; fix this file. The exception: released identifiers (routes, proxy aliases, ports, Service and ServiceAccount names) stay as they are, even where they differ from the guide's conventions.

- **Shape:** plugin-only. The page does its work in the browser with the signed-in user's own permissions (console SDK); no backend, no companions.
- **Catalog entry:** oct-storefront `catalog/tools/oct-odf-macvlans.yaml`. After editing it, run `python3 scripts/gen-catalog.py` there; `catalog/community.yaml` is generated from the tool files and never edited by hand.
- **Current release model: module-owned bundle, since 0.2.1.** Each release publishes a digest-pinned `deploy/bundle.yaml`, rendered from `deploy/install.yaml`, at its `v<x.y.z>` tag, and the catalog rows pin it by `deployURL` and `deploySHA256`. A release needs a catalog pull request but no storefront release ("Releasing" below). The storefront's `catalog/deploy/oct-odf-macvlans.yaml` is frozen at 0.2.0, which the older rows still install from: never regenerate it or bump its image.

## Identifiers

| | Value |
| --- | --- |
| Plugin ID / ConsolePlugin / `package.json` `consolePlugin.name` | **`oct-odf-macvlans`** |
| Image | `quay.io/openshift-community-tools/oct-odf-macvlans:<semver>-ocp<major.minor>` |
| i18n | `plugin__oct-odf-macvlans` |

Display name is **ODF Macvlans**. No PVC, no sidecar, no RBAC in the bundle: every API call runs as the logged-in console user (cluster-admin) through the Console SDK proxy.

**Current version:** `0.2.1` (package.json / consolePlugin.version).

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
- Never hardcode interfaces, VLANs, CIDRs or StorageCluster names ([guide 8.6](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#86-no-environment-hardcoding)); everything comes from the form or the live cluster.
- The shim goes on every schedulable worker (where the ODF CSI node plugin runs), not only storage nodes.

## Releasing

From 0.2.1 on, ODF Macvlans is a **module-owned release**: this repository publishes its own install bundle, `deploy/bundle.yaml`, at its `v<version>` tag, and the storefront catalog rows point at that commit. **A release needs no storefront release:** no storefront version bump, image or tag, only a catalog pull request with the new rows. The steps follow the guide, [3.7](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#37-release-images-bundle-tag-catalog-pull-request); the storefront side is in its AGENTS.md ("Module-owned bundles").

- **The bundle:** `deploy/bundle.yaml` is generated by the storefront's `scripts/render-module-bundle.sh` from `deploy/install.yaml`. It pins every container image to `tag@sha256` (the lookup is anonymous, so it also proves the images are public). Never edit it by hand: change the manifests and render again at the next release. Between releases it stays at the last release, while `deploy/` on `main` may move ahead.
- **The rows** (one per OpenShift minor) keep the plain combined tag in `image` and add `gitRef: v<version>`, `deployURL` (the raw GitHub URL of `deploy/bundle.yaml` at the 40-hex commit the tag names), `deploySHA256` (the file's sha256) and `minStorefront: "1.7.0"`. Both rows share the bundle, so the `-ocp4.21` and `-ocp4.22` plugin tags must be the same build (the render script refuses otherwise).
- **The storefront's copy is frozen:** its `catalog/deploy/oct-odf-macvlans.yaml` stays at 0.2.0, which the older rows still install from. Never regenerate it or bump its image.
- **A published release never changes:** never move a tag and never change a published row; fix a mistake with a new version.
- **Module CI** (the `module-bundle` job in `.github/workflows/ci.yml`, the storefront's reusable `module-bundle.yml`; the guide's [4.1](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#41-without-a-cluster)): on every pull request it checks `deploy/` against `spec.security` in the storefront's `catalog/tools/oct-odf-macvlans.yaml` and the module rules, so a change beyond the declaration fails here, not in the catalog pull request. If the tool really needs more, widen `spec.security` in a storefront catalog pull request first, then rerun. On a `v*` tag it also checks the release bundle (committed, pinned, public, the tag's version, no drift from its sources) and puts its sha256 and the catalog rows in the job summary. Locally, from a storefront checkout: `yarn check-module --tool oct-odf-macvlans --module <this repository>` (add `--tag v<x.y.z>` with the tag checked out).

**Steps (maintainers):**

1. **Bump** the version: `package.json` in both places, the plugin image in `deploy/install.yaml`, README and this file.
2. **Publish images:** `oct-odf-macvlans:<version>-ocp4.22` and `-ocp4.21` on one digest, public. Never overwrite a published tag.
3. **Render** from a clean checkout (needs git, Python 3 with PyYAML and `skopeo`; no credentials):

   ```bash
   <storefront>/scripts/render-module-bundle.sh --tool oct-odf-macvlans --version <x.y.z> \
     deploy/install.yaml
   ```

   It writes `deploy/bundle.yaml` and prints its sha256. It never builds, pushes, commits or tags.
4. **Commit** `deploy/bundle.yaml` alone, open a pull request and squash-merge it.
5. **Tag** `v<x.y.z>` (annotated) on the squash commit and push the tag. Never create a branch with that name. Module CI runs on the tag and must pass; its summary shows the sha256 and the rows.
6. **Render again** with the same command, with `main` checked out at that commit: it prints the two catalog rows.
7. **Catalog pull request** in the storefront, from the checkout you rendered with: add the rows at the top of `versions` in `catalog/tools/oct-odf-macvlans.yaml` (keep the older rows), run `python3 scripts/gen-catalog.py`, `yarn security-check --strict --local-bundles`, `scripts/validate-catalog.sh` and `yarn verify` (guide, 3.7, step 7). Then a maintainer seeds the public API; clusters on storefront 1.7.0 or later see the release within their one-hour sync.

**Limits of the storefront's apply engine** for anything in the bundle: never change an existing binding's `roleRef` or a Deployment's selector, use only kinds the storefront can apply, and put nothing in a namespace a cluster may lack. On update the bundle wins, except for the guide's preserve list ([section 5](https://github.com/openshift-community-tools/oct-storefront/blob/main/docs/extension-standard.md#5-updating-an-existing-extension)); objects a release drops stay on clusters.

## Verify

```bash
yarn install
yarn verify   # ts-check, check-i18n, check-repo, test, build (same as CI)
```

`yarn check-i18n --fix` adds missing translation keys. Contributor workflow and the maintainer-only release steps: [CONTRIBUTING.md](CONTRIBUTING.md).

Do not `oc apply` or push images unless asked.
