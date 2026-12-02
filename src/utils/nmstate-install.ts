/**
 * One-click install of the Kubernetes NMState operator and its NMState
 * instance. Runs as the logged-in console user. Idempotent: existing objects
 * are kept.
 *
 * Shared file: the same file is in oct-network-bond, oct-network-bridge,
 * oct-network-vlan and oct-odf-macvlans (src/utils/nmstate-install.ts). Keep
 * the copies byte-identical; change all four together.
 *
 * - An existing Subscription for the operator package, in any namespace, is
 *   reused (OperatorHub installs, "Finish NMState setup").
 * - The Subscription's namespace needs exactly one OperatorGroup. One is
 *   created (with the Namespace for a new install) only when the namespace has
 *   none: a second one makes OLM fail the CSV (TooManyOperatorGroups). With
 *   more than one already there, it stops with a message instead of waiting.
 *   A reused Subscription whose installed CSV has Succeeded is left alone (no
 *   OperatorGroup list, which the user may not be allowed to read).
 * - A new Subscription takes its catalog source and channel from the
 *   PackageManifest, so mirrored catalogs (disconnected) and OKD work. When
 *   several catalogs carry the package, redhat-operators is preferred. The
 *   redhat-operators / stable defaults are used only when there is none.
 * - Objects it creates carry `communitytools.io/extension: <extension>`;
 *   existing objects are never relabelled.
 */
import { K8sModel, K8sResourceCommon, k8sCreate, k8sGet, k8sListItems } from '@openshift-console/dynamic-plugin-sdk';

const model = (apiGroup: string | undefined, apiVersion: string, kind: string, plural: string, namespaced: boolean): K8sModel => ({
  ...(apiGroup ? { apiGroup } : {}),
  apiVersion,
  kind,
  plural,
  namespaced,
  abbr: kind.slice(0, 3).toUpperCase(),
  label: kind,
  labelPlural: `${kind}s`,
});

const NamespaceModel = model(undefined, 'v1', 'Namespace', 'namespaces', false);
const OperatorGroupModel = model('operators.coreos.com', 'v1', 'OperatorGroup', 'operatorgroups', true);
const SubscriptionModel = model('operators.coreos.com', 'v1alpha1', 'Subscription', 'subscriptions', true);
const ClusterServiceVersionModel = model('operators.coreos.com', 'v1alpha1', 'ClusterServiceVersion', 'clusterserviceversions', true);
const PackageManifestModel = model('packages.operators.coreos.com', 'v1', 'PackageManifest', 'packagemanifests', true);
const NMStateModel = model('nmstate.io', 'v1', 'NMState', 'nmstates', false);
const NodeNetworkStateModel = model('nmstate.io', 'v1beta1', 'NodeNetworkState', 'nodenetworkstates', false);
export const CustomResourceDefinitionModel = model('apiextensions.k8s.io', 'v1', 'CustomResourceDefinition', 'customresourcedefinitions', false);

/** CRD whose presence means the NMState operator is installed. */
export const NNS_CRD = 'nodenetworkstates.nmstate.io';

export const NMSTATE_NS = 'openshift-nmstate';
export const NMSTATE_PACKAGE = 'kubernetes-nmstate-operator';
const MARKETPLACE_NS = 'openshift-marketplace';
export const EXTENSION_LABEL = 'communitytools.io/extension';
/** Used only when no PackageManifest for the package is found. */
export const FALLBACK_SOURCE = { source: 'redhat-operators', sourceNamespace: MARKETPLACE_NS, channel: 'stable' };

type Subscription = K8sResourceCommon & {
  spec?: { name?: string };
  status?: { installedCSV?: string; currentCSV?: string };
};

type Csv = K8sResourceCommon & { status?: { phase?: string; reason?: string } };

type PackageManifest = K8sResourceCommon & {
  status?: { catalogSource?: string; catalogSourceNamespace?: string; defaultChannel?: string };
};

function code(err: unknown): number | undefined {
  const o = err as { json?: { code?: number }; status?: number; code?: number };
  return o?.json?.code ?? o?.status ?? o?.code;
}

export function isNotFound(err: unknown): boolean {
  if (code(err) === 404) return true;
  const o = err as { message?: string; json?: { message?: string } };
  const m = (o?.json?.message || o?.message || '').toLowerCase();
  return m.includes('not found') || m.includes('could not find the requested resource') || m.includes('no matches for kind');
}

export function nmstateErrorMessage(err: unknown): string {
  const o = err as { message?: string; json?: { message?: string } };
  return o?.json?.message || o?.message || String(err);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll(what: string, timeoutMs: number, everyMs: number, check: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(everyMs);
  }
}

async function createOrKeep(m: K8sModel, data: K8sResourceCommon): Promise<void> {
  try {
    await k8sCreate({ model: m, data });
  } catch (e) {
    if (code(e) !== 409) throw e;
  }
}

/** Subscription for the NMState package in any namespace, preferring openshift-nmstate. */
async function findSubscription(): Promise<Subscription | undefined> {
  const subs = ((await k8sListItems({ model: SubscriptionModel, queryParams: {} })) as Subscription[]).filter(
    (s) => s.spec?.name === NMSTATE_PACKAGE,
  );
  return subs.find((s) => s.metadata?.namespace === NMSTATE_NS) ?? subs[0];
}

/**
 * Catalog source and default channel of the package, or the fallback when no
 * PackageManifest exists. Each catalog that carries the package has its own
 * PackageManifest of the same name (a get by name returns any one of them), so
 * list them and prefer redhat-operators.
 */
async function catalogSource(): Promise<typeof FALLBACK_SOURCE> {
  let all: PackageManifest[];
  try {
    // The field selector keeps the list small; the name filter below stays for servers that ignore it.
    all = (await k8sListItems({
      model: PackageManifestModel,
      queryParams: { ns: MARKETPLACE_NS, fieldSelector: `metadata.name=${NMSTATE_PACKAGE}` },
    })) as PackageManifest[];
  } catch (e) {
    if (isNotFound(e)) return FALLBACK_SOURCE;
    throw e;
  }
  const usable = all.filter(
    (pm) =>
      pm.metadata?.name === NMSTATE_PACKAGE &&
      pm.status?.catalogSource &&
      pm.status.catalogSourceNamespace &&
      pm.status.defaultChannel,
  );
  const s = (usable.find((pm) => pm.status?.catalogSource === FALLBACK_SOURCE.source) ?? usable[0])?.status;
  if (!s) return FALLBACK_SOURCE;
  return { source: s.catalogSource!, sourceNamespace: s.catalogSourceNamespace!, channel: s.defaultChannel! };
}

function tooManyOperatorGroups(ns: string, names = ''): string {
  return `Namespace ${ns} has more than one OperatorGroup${names ? ` (${names})` : ''}, so OLM will not install the operator. Delete the extra OperatorGroup (earlier versions of this tool created one named ${NMSTATE_NS}) and try again.`;
}

/**
 * Gives `ns` an OperatorGroup when it has none (OLM installs nothing without
 * one), creating the Namespace first for a new install. Stops with a message
 * when it has more than one.
 */
async function ensureOperatorGroup(
  ns: string,
  labels: Record<string, string>,
  progress: (message: string) => void,
  createNamespace: boolean,
): Promise<void> {
  const groups = await k8sListItems({ model: OperatorGroupModel, queryParams: { ns } });
  if (groups.length > 1) throw new Error(tooManyOperatorGroups(ns, groups.map((g) => g.metadata?.name).join(', ')));
  if (groups.length === 1) return;
  if (createNamespace) {
    progress(`Creating namespace ${ns} and its OperatorGroup`);
    await createOrKeep(NamespaceModel, {
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: ns, labels: { ...labels, 'openshift.io/cluster-monitoring': 'true' } },
    });
  } else {
    progress(`Creating an OperatorGroup in ${ns}: the namespace has none`);
  }
  await createOrKeep(OperatorGroupModel, {
    apiVersion: 'operators.coreos.com/v1',
    kind: 'OperatorGroup',
    metadata: { name: ns, namespace: ns, labels },
    spec: { targetNamespaces: [ns] },
  } as K8sResourceCommon);
}

/** True when the Subscription's installed CSV exists and has Succeeded: the operator works. */
async function installedCsvSucceeded(sub: Subscription): Promise<boolean> {
  const name = sub.status?.installedCSV;
  if (!name) return false;
  try {
    const csv = (await k8sGet({ model: ClusterServiceVersionModel, name, ns: sub.metadata?.namespace })) as Csv;
    return csv.status?.phase === 'Succeeded';
  } catch {
    return false;
  }
}

/**
 * @param progress shows each step to the user
 * @param extension tool id of the calling plugin (e.g. `oct-network-bond`), set
 *   as the {@link EXTENSION_LABEL} label on the objects this creates
 */
export async function installNmstate(progress: (message: string) => void, extension: string): Promise<void> {
  const labels = { [EXTENSION_LABEL]: extension };
  progress('Looking for an existing NMState operator Subscription');
  const existing = await findSubscription();
  const subNs = existing?.metadata?.namespace || NMSTATE_NS;
  const subName = existing?.metadata?.name || NMSTATE_PACKAGE;

  if (existing) {
    progress(`Using the existing Subscription ${subNs}/${subName}`);
    if (!(await installedCsvSucceeded(existing))) await ensureOperatorGroup(subNs, labels, progress, false);
  } else {
    await ensureOperatorGroup(NMSTATE_NS, labels, progress, true);
    const { source, sourceNamespace, channel } = await catalogSource();
    progress(`Creating the Subscription (catalog ${source}, channel ${channel})`);
    await createOrKeep(SubscriptionModel, {
      apiVersion: 'operators.coreos.com/v1alpha1',
      kind: 'Subscription',
      metadata: { name: subName, namespace: subNs, labels },
      spec: { channel, name: NMSTATE_PACKAGE, source, sourceNamespace, installPlanApproval: 'Automatic' },
    } as K8sResourceCommon);
  }

  progress('Waiting for the NMState operator to install');
  await poll('the NMState operator', 15 * 60_000, 10_000, async () => {
    const sub = (await k8sGet({ model: SubscriptionModel, name: subName, ns: subNs })) as Subscription;
    const csvName = sub.status?.installedCSV || sub.status?.currentCSV;
    if (!csvName) return false;
    let csv: Csv;
    try {
      csv = (await k8sGet({ model: ClusterServiceVersionModel, name: csvName, ns: subNs })) as Csv;
    } catch {
      return false;
    }
    if (csv.status?.reason === 'TooManyOperatorGroups') throw new Error(tooManyOperatorGroups(subNs));
    return csv.status?.phase === 'Succeeded';
  });
  progress('Creating the NMState instance');
  await poll('the NMState API', 5 * 60_000, 5_000, async () => {
    try {
      await createOrKeep(NMStateModel, { apiVersion: 'nmstate.io/v1', kind: 'NMState', metadata: { name: 'nmstate', labels } });
      return true;
    } catch (e) {
      if (isNotFound(e)) return false;
      throw e;
    }
  });
  progress('Waiting for nodes to report their interfaces');
  await poll('NodeNetworkState reports', 10 * 60_000, 10_000, async () => {
    try {
      return (await k8sListItems({ model: NodeNetworkStateModel, queryParams: {} })).length > 0;
    } catch {
      return false;
    }
  });
}
