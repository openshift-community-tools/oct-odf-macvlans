/**
 * Cluster actions for the ODF Macvlans tool. Everything runs with the
 * logged-in console user's permissions through the Console SDK proxy.
 */
import {
  K8sResourceCommon,
  consoleFetchText,
  k8sCreate,
  k8sDelete,
  k8sGet,
  k8sListItems,
  k8sPatch,
} from '@openshift-console/dynamic-plugin-sdk';

import {
  CephClusterModel,
  ConfigMapModel,
  RoleBindingModel,
  RoleModel,
  DeploymentModel,
  JobModel,
  NamespaceModel,
  NetworkAttachmentDefinitionModel,
  NodeNetworkConfigurationEnactmentModel,
  NodeNetworkConfigurationPolicyModel,
  NodeNetworkStateModel,
  PodModel,
  StorageClusterModel,
} from './k8s-resources';
import { installNmstate as installSharedNmstate } from './nmstate-install';
import {
  K8sObject,
  ODF_NAMESPACE,
  PUBLIC_NAD,
  Plan,
  SHIM_IFACE,
  osdStoppedItself,
  toolLabels,
  unsettledChecks,
  validationArgs,
} from './odf-macvlans';

export type Progress = (message: string) => void;

export function errorMessage(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  const o = err as { message?: string; json?: { message?: string } };
  return o.json?.message || o.message || String(err);
}

export function errorCode(err: unknown): number | undefined {
  const o = err as { json?: { code?: number }; status?: number; code?: number };
  return o.json?.code ?? o.status ?? o.code;
}

export function isMissingCrd(err: unknown): boolean {
  if (errorCode(err) === 404) return true;
  const m = errorMessage(err).toLowerCase();
  return m.includes('could not find the requested resource') || m.includes('no matches for kind');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(what: string, timeoutMs: number, everyMs: number, check: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(everyMs);
  }
}

async function createOrKeep(model: typeof NamespaceModel, data: K8sResourceCommon): Promise<void> {
  try {
    await k8sCreate({ model, data });
  } catch (e) {
    if (errorCode(e) !== 409) throw e;
  }
}

// ------------------------------------------------------- NMState install ---

/** One-click NMState install; see the shared nmstate-install.ts. */
export const installNmstate = (progress: Progress): Promise<void> => installSharedNmstate(progress, 'oct-odf-macvlans');

// ------------------------------------------------------------- applying ---

/** Creates the object, or replaces the spec (and adds the labels) of an existing one. Returns its generation. */
async function createOrReplace(model: typeof NamespaceModel, obj: K8sObject): Promise<number> {
  try {
    const created = await k8sCreate({ model, data: obj as unknown as K8sResourceCommon });
    return created.metadata?.generation ?? 1;
  } catch (e) {
    if (errorCode(e) !== 409) throw e;
    const cur = (await k8sGet({ model, name: obj.metadata.name, ns: obj.metadata.namespace })) as K8sResourceCommon & {
      spec?: unknown;
    };
    const updated = (await k8sPatch({
      model,
      resource: cur,
      data: [
        { op: 'add', path: '/metadata/labels', value: { ...cur.metadata?.labels, ...obj.metadata.labels } },
        { op: 'replace', path: '/spec', value: obj.spec },
      ],
    })) as K8sResourceCommon;
    return updated.metadata?.generation ?? 0;
  }
}

type Condition = { type?: string; status?: string; reason?: string; message?: string };
type Enactment = { status?: { policyGeneration?: number; conditions?: Condition[] } };

/**
 * Applies the per-node host policies one node at a time: each policy must be
 * Available on its node (for the generation just written) before the next
 * one is created. Stops at the first failure.
 */
export async function applyPolicies(policies: K8sObject[], progress: Progress): Promise<void> {
  for (let i = 0; i < policies.length; i++) {
    const name = policies[i].metadata.name;
    const step = `Node ${i + 1} of ${policies.length}`;
    progress(`${step}: applying ${name}`);
    const generation = await createOrReplace(NodeNetworkConfigurationPolicyModel, policies[i]);
    await poll(`policy ${name}`, 10 * 60_000, 5_000, async () => {
      // The enactment is the per-node result; its policyGeneration tells a
      // result for this write apart from an earlier one.
      const [nnce] = (await k8sListItems({
        model: NodeNetworkConfigurationEnactmentModel,
        queryParams: { labelSelector: { matchLabels: { 'nmstate.io/policy': name } } },
      })) as Enactment[];
      const current = (nnce?.status?.policyGeneration ?? 0) >= generation;
      const cond = (type: string) => nnce?.status?.conditions?.find((c) => c.type === type && c.status === 'True');
      const failed = current ? cond('Failing') || cond('Aborted') : undefined;
      if (failed) {
        const left = policies.slice(i + 1).map((x) => x.metadata.name);
        throw new Error(
          `NMState could not apply ${name}: ${failed.message || failed.reason}. Stopped; ${left.length ? `not applied yet: ${left.join(', ')}. ` : ''}Nothing was changed in ODF.`,
        );
      }
      const done = current && !!cond('Available');
      progress(`${step}: waiting for NMState to apply ${name}${done ? ' — done' : ''}`);
      return done ? true : undefined;
    });
  }
}

export async function createNads(plan: Plan, progress: Progress): Promise<void> {
  for (const nad of plan.nads) {
    progress(`Creating NetworkAttachmentDefinition ${nad.metadata.name}`);
    await createOrReplace(NetworkAttachmentDefinitionModel, nad);
  }
}

/** Confirms every node reports the shim with its planned address. */
export async function verifyShims(shimIps: Record<string, string>, progress: Progress): Promise<void> {
  await poll('the public-network shim on every node', 5 * 60_000, 5_000, async () => {
    const missing: string[] = [];
    for (const [node, ip] of Object.entries(shimIps)) {
      const nns = (await k8sGet({ model: NodeNetworkStateModel, name: node })) as {
        status?: { currentState?: { interfaces?: Array<{ name?: string; ipv4?: { address?: Array<{ ip?: string }> } }> } };
      };
      const shim = nns.status?.currentState?.interfaces?.find((i) => i.name === SHIM_IFACE);
      if (!shim?.ipv4?.address?.some((a) => a.ip === ip)) missing.push(node);
    }
    progress(missing.length ? `Waiting for the shim on ${missing.join(', ')}` : 'Shim is up on every node');
    return missing.length ? undefined : true;
  });
}

/** Switches the StorageCluster to Multus (keeps any other spec.network fields). */
export async function patchStorageCluster(name: string, plan: Plan, progress: Progress): Promise<void> {
  progress(`Updating StorageCluster ${name} to use the Multus networks`);
  const sc = (await k8sGet({ model: StorageClusterModel, name, ns: ODF_NAMESPACE })) as K8sResourceCommon & {
    spec?: { network?: Record<string, unknown> };
  };
  const ops = sc.spec?.network
    ? Object.entries(plan.storageClusterNetwork).map(([k, v]) => ({ op: 'add', path: `/spec/network/${k}`, value: v }))
    : [{ op: 'add', path: '/spec/network', value: plan.storageClusterNetwork }];
  await k8sPatch({ model: StorageClusterModel, resource: sc, data: ops });
}

type PodLite = K8sResourceCommon & {
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string>; creationTimestamp?: string; deletionTimestamp?: string };
  status?: { conditions?: Condition[]; phase?: string };
};

const onMultus = (p: PodLite) => (p.metadata.annotations?.['k8s.v1.cni.cncf.io/networks'] || '').includes(PUBLIC_NAD);
const isReady = (p: PodLite) =>
  !p.metadata.deletionTimestamp && !!p.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True');

async function pods(selector: string, key = 'app'): Promise<PodLite[]> {
  return (await k8sListItems({
    model: PodModel,
    queryParams: { ns: ODF_NAMESPACE, labelSelector: { matchLabels: { [key]: selector } } },
  })) as PodLite[];
}

async function podLog(pod: string, container: string, tailLines: number): Promise<string> {
  return consoleFetchText(
    `/api/kubernetes/api/v1/namespaces/${ODF_NAMESPACE}/pods/${encodeURIComponent(pod)}/log?container=${container}&tailLines=${tailLines}`,
  );
}

/** Waits until Rook has rolled the OSDs onto the public network. */
export async function waitOsdsOnMultus(progress: Progress): Promise<void> {
  await poll('the OSDs to move to the Multus network', 45 * 60_000, 15_000, async () => {
    const osds = await pods('rook-ceph-osd');
    const done = osds.filter((p) => onMultus(p) && isReady(p)).length;
    progress(`OSDs on the public network and Ready: ${done}/${osds.length}`);
    return osds.length > 0 && done === osds.length ? true : undefined;
  });
}

/**
 * MDS pods do not move to the Multus network on their own (Red Hat docs):
 * restart them one at a time, waiting for each replacement to be Ready.
 */
export async function restartMds(progress: Progress): Promise<void> {
  const mds = (await pods('rook-ceph-mds')).filter((p) => !onMultus(p));
  if (mds.length === 0) {
    progress('MDS pods are already on the public network');
    return;
  }
  for (const pod of mds) {
    const readyOnMultus = (await pods('rook-ceph-mds')).filter((p) => isReady(p) && onMultus(p)).length;
    progress(`Restarting ${pod.metadata.name}`);
    await k8sDelete({ model: PodModel, resource: pod });
    // One restart at a time: wait for the old pod to go and one more MDS to
    // be Ready on the public network before touching the next one.
    await poll(`a replacement for ${pod.metadata.name}`, 10 * 60_000, 10_000, async () => {
      const all = await pods('rook-ceph-mds');
      const stillOld = all.some((p) => p.metadata.name === pod.metadata.name);
      const now = all.filter((p) => isReady(p) && onMultus(p)).length;
      return !stillOld && now > readyOnMultus ? true : undefined;
    });
  }
  progress('MDS pods restarted on the public network');
}

// ------------------------------------------------------ settling Ceph ----

/**
 * Restarts OSDs whose ceph-osd process exited after being marked down too
 * often while the networks changed (see osdStoppedItself). One at a time,
 * waiting for each replacement pod to be Ready. Returns how many restarted.
 */
export async function restartStoppedOsds(progress: Progress): Promise<number> {
  const stopped: PodLite[] = [];
  for (const p of await pods('rook-ceph-osd')) {
    if (p.metadata.deletionTimestamp) continue;
    const log = await podLog(p.metadata.name, 'osd', 300).catch(() => '');
    if (osdStoppedItself(log)) stopped.push(p);
  }
  for (const pod of stopped) {
    const id = pod.metadata.labels?.['ceph-osd-id'];
    progress(`Restarting ${pod.metadata.name}: Ceph marked it down too often while the networks changed and it stopped`);
    await k8sDelete({ model: PodModel, resource: pod });
    await poll(`a replacement for ${pod.metadata.name}`, 10 * 60_000, 10_000, async () => {
      const all = id ? await pods(id, 'ceph-osd-id') : [];
      const stillOld = all.some((p) => p.metadata.name === pod.metadata.name);
      return !stillOld && all.some((p) => isReady(p) && onMultus(p)) ? true : undefined;
    });
  }
  return stopped.length;
}

type CephStatus = { status?: { ceph?: { health?: string; lastChecked?: string; details?: Record<string, { message?: string }> } } };

/**
 * Waits until Ceph reports every OSD up and every PG active, restarting OSDs
 * that stopped themselves along the way. Only health reports newer than the
 * last restart count (Rook refreshes them about once a minute).
 */
export async function settleCeph(progress: Progress): Promise<void> {
  let since = Date.now();
  if (await restartStoppedOsds(progress)) since = Date.now();
  let lastRepair = Date.now();
  await poll('Ceph to report all OSDs up and all PGs active', 30 * 60_000, 15_000, async () => {
    const list = (await k8sListItems({ model: CephClusterModel, queryParams: { ns: ODF_NAMESPACE } })) as CephStatus[];
    const ceph = list[0]?.status?.ceph;
    const fresh = !!ceph?.lastChecked && Date.parse(ceph.lastChecked) > since;
    const open = unsettledChecks(ceph?.details);
    if (fresh && open.length === 0) {
      progress(`Ceph: all OSDs up and all PGs active (${ceph?.health})`);
      return true;
    }
    progress(fresh ? `Ceph: ${open.join('; ')}` : 'Waiting for a fresh Ceph health report');
    // An OSD can stop itself late in the rollout: look again every few minutes.
    if (fresh && Date.now() - lastRepair > 3 * 60_000) {
      lastRepair = Date.now();
      if (await restartStoppedOsds(progress)) since = Date.now();
    }
    return undefined;
  });
}

// ------------------------------------------------------- validation ----

type JobStatus = K8sResourceCommon & { status?: { succeeded?: number; failed?: number } };

/**
 * Runs Rook's Multus validation tool (`rook multus validation run`, shipped
 * in the ODF Rook operator image) as a Job with the operator's image and
 * service account. Before ODF uses the networks it runs the full test (a web
 * server and clients on the NADs, plus host checks through the shims); once
 * Ceph is on Multus it runs host checks only, as the tool recommends.
 * Returns the tool's output; throws with the output if the test fails.
 */
/** Rook's validation tool marks its test objects as owned by this ConfigMap. */
const VALIDATION_OWNER_CM = 'multus-validation-test-owner';
/** Temporary grant the validation tool needs; created and removed around each run. */
const VALIDATION_GRANT = 'oct-odf-macvlans-validation';

async function deleteIfPresent(model: typeof JobModel, name: string): Promise<void> {
  try {
    const obj = (await k8sGet({ model, name, ns: ODF_NAMESPACE })) as K8sResourceCommon;
    await k8sDelete({
      model,
      resource: obj,
      json: { kind: 'DeleteOptions', apiVersion: 'v1', propagationPolicy: 'Background' },
    });
  } catch (e) {
    if (errorCode(e) !== 404) throw e;
  }
}

/** Removes a previous run's test objects (deleting the owner ConfigMap cascades to all of them). */
async function cleanupValidationObjects(): Promise<void> {
  await deleteIfPresent(ConfigMapModel, VALIDATION_OWNER_CM);
  await poll('the previous validation test objects to be removed', 3 * 60_000, 5_000, async () => {
    try {
      await k8sGet({ model: ConfigMapModel, name: VALIDATION_OWNER_CM, ns: ODF_NAMESPACE });
      return undefined;
    } catch (e) {
      return errorCode(e) === 404 ? true : undefined;
    }
  });
}

/**
 * The validation tool sets blockOwnerDeletion on its test objects. OpenShift
 * only allows that for an account that may update configmaps/finalizers, which
 * the Rook operator's service account cannot. Grant exactly that, in
 * openshift-storage, for the duration of the test.
 */
async function grantValidation(sa: string): Promise<void> {
  const labels = toolLabels();
  await createOrKeep(RoleModel, {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'Role',
    metadata: { name: VALIDATION_GRANT, namespace: ODF_NAMESPACE, labels },
    rules: [{ apiGroups: [''], resources: ['configmaps/finalizers'], verbs: ['update'] }],
  } as K8sResourceCommon);
  await createOrKeep(RoleBindingModel, {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'RoleBinding',
    metadata: { name: VALIDATION_GRANT, namespace: ODF_NAMESPACE, labels },
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: VALIDATION_GRANT },
    subjects: [{ kind: 'ServiceAccount', name: sa, namespace: ODF_NAMESPACE }],
  } as K8sResourceCommon);
}

async function revokeValidation(): Promise<void> {
  await deleteIfPresent(RoleBindingModel, VALIDATION_GRANT).catch(() => undefined);
  await deleteIfPresent(RoleModel, VALIDATION_GRANT).catch(() => undefined);
}

export async function runValidation(clusterNetwork: boolean, hostCheckOnly: boolean, progress: Progress): Promise<string> {
  const op = (await k8sGet({ model: DeploymentModel, name: 'rook-ceph-operator', ns: ODF_NAMESPACE })) as {
    spec?: { template?: { spec?: { serviceAccountName?: string; containers?: Array<{ image?: string }> } } };
  };
  const tpl = op.spec?.template?.spec;
  const image = tpl?.containers?.[0]?.image;
  const sa = tpl?.serviceAccountName;
  if (!image || !sa) throw new Error('Could not read the image and service account of deployment rook-ceph-operator.');
  const labels = toolLabels();
  progress('Preparing the Multus validation test');
  await cleanupValidationObjects();
  await grantValidation(sa);
  let ok = false;
  let log = '';
  let jobName = '';
  try {
    progress(hostCheckOnly ? 'Starting the Multus host check' : 'Starting the Multus validation test');
    const job = (await k8sCreate({
      model: JobModel,
      data: {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: { generateName: 'oct-odf-macvlans-validate-', namespace: ODF_NAMESPACE, labels },
        spec: {
          backoffLimit: 0,
          ttlSecondsAfterFinished: 3600,
          template: {
            metadata: { labels },
            spec: {
              serviceAccountName: sa,
              restartPolicy: 'Never',
              containers: [{ name: 'validate', image, command: ['rook'], args: validationArgs(clusterNetwork, hostCheckOnly, sa) }],
            },
          },
        },
      } as K8sResourceCommon,
    })) as JobStatus;
    jobName = job.metadata?.name as string;
    const output = async () => {
      const [pod] = await pods(jobName, 'job-name');
      return pod ? podLog(pod.metadata.name, 'validate', 400).catch(() => '') : '';
    };
    ok = await poll(`validation job ${jobName}`, 30 * 60_000, 10_000, async () => {
      const cur = (await k8sGet({ model: JobModel, name: jobName, ns: ODF_NAMESPACE })) as JobStatus;
      if (cur.status?.succeeded) return true;
      if (cur.status?.failed) return false;
      const last = (await output()).trim().split('\n').pop();
      progress(`Validation job ${jobName}${last ? `: ${last}` : ''}`);
      return undefined;
    });
    log = await output();
  } finally {
    await revokeValidation();
    // A failed test leaves its objects running "for manual debugging"; the
    // output is kept in the Job's pod log, so remove them.
    if (!ok) await cleanupValidationObjects().catch(() => undefined);
  }
  if (!ok) {
    const err = new Error(`The Multus validation test failed (job ${jobName}).${hostCheckOnly ? '' : ' Nothing was changed in ODF.'}`) as Error & { output?: string };
    err.output = log;
    throw err;
  }
  return log;
}
