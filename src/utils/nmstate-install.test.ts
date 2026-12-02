// nmstate-install.ts is shared with oct-network-bond, -bridge and -vlan, which
// test it fully (vitest). These cases cover the two install paths here.
import { beforeEach, test } from 'node:test';
import * as assert from 'node:assert/strict';

type Obj = { kind?: string; metadata?: { name?: string; namespace?: string; labels?: Record<string, string> }; spec?: Record<string, unknown>; status?: Record<string, unknown> };
type Args = { model: { kind: string }; data?: Obj; name?: string; ns?: string; queryParams?: { ns?: string } };

const cluster: Record<string, Obj[]> = {};
const notFound = () => Object.assign(new Error('not found'), { code: 404 });
/** Kinds the user may not list (403). */
const forbidden = new Set<string>();

// Stand-in for the console SDK, put in the require cache before nmstate-install loads it.
const sdk = {
  k8sCreate: async ({ model, data }: Args) => {
    const list = (cluster[model.kind] ||= []);
    if (list.some((o) => o.metadata?.name === data!.metadata?.name && o.metadata?.namespace === data!.metadata?.namespace)) {
      throw Object.assign(new Error('exists'), { code: 409 });
    }
    list.push(data!);
    return data;
  },
  k8sGet: async ({ model, name, ns }: Args) => {
    if (model.kind === 'Subscription') {
      const sub = (cluster.Subscription || []).find((o) => o.metadata?.name === name && o.metadata?.namespace === ns);
      if (!sub) throw notFound();
      return { ...sub, status: { installedCSV: 'nmstate.v1' } };
    }
    if (model.kind === 'ClusterServiceVersion') return { status: { phase: 'Succeeded' } };
    throw notFound();
  },
  k8sListItems: async ({ model, queryParams }: Args) => {
    if (forbidden.has(model.kind)) throw Object.assign(new Error('forbidden'), { code: 403 });
    if (model.kind === 'NodeNetworkState') return [{ metadata: { name: 'node-1' } }];
    return (cluster[model.kind] || []).filter((o) => !queryParams?.ns || o.metadata?.namespace === queryParams.ns);
  },
};
const sdkPath = require.resolve('@openshift-console/dynamic-plugin-sdk');
require.cache[sdkPath] = { id: sdkPath, filename: sdkPath, loaded: true, exports: sdk } as unknown as NodeJS.Module;
const { EXTENSION_LABEL, NMSTATE_NS, NMSTATE_PACKAGE, installNmstate } = require('./nmstate-install') as typeof import('./nmstate-install');

const install = () => installNmstate(() => undefined, 'oct-odf-macvlans');

beforeEach(() => {
  for (const k of Object.keys(cluster)) delete cluster[k];
  forbidden.clear();
});

test('fresh cluster: creates and labels the namespace, OperatorGroup, Subscription and NMState', async () => {
  await install();
  for (const kind of ['Namespace', 'OperatorGroup', 'Subscription', 'NMState']) {
    assert.equal(cluster[kind]?.length, 1, kind);
    assert.equal(cluster[kind][0].metadata?.labels?.[EXTENSION_LABEL], 'oct-odf-macvlans', kind);
  }
  assert.equal(cluster.Subscription[0].spec?.source, 'redhat-operators', 'fallback without a PackageManifest');
});

test('OperatorHub install: reuses the Subscription and adds no OperatorGroup', async () => {
  cluster.OperatorGroup = [{ metadata: { name: 'openshift-nmstate-abcde', namespace: NMSTATE_NS } }];
  cluster.Subscription = [{ metadata: { name: NMSTATE_PACKAGE, namespace: NMSTATE_NS }, spec: { name: NMSTATE_PACKAGE } }];
  await install();
  assert.equal(cluster.OperatorGroup.length, 1);
  assert.equal(cluster.Subscription.length, 1);
  assert.equal(cluster.Namespace, undefined);
  assert.equal(cluster.NMState?.length, 1);
});

test('"Finish NMState setup" on a working operator does not list OperatorGroups', async () => {
  forbidden.add('OperatorGroup');
  cluster.Subscription = [{ metadata: { name: NMSTATE_PACKAGE, namespace: NMSTATE_NS }, spec: { name: NMSTATE_PACKAGE }, status: { installedCSV: 'nmstate.v1' } }];
  await install();
  assert.equal(cluster.OperatorGroup, undefined);
  assert.equal(cluster.NMState?.length, 1);
});
