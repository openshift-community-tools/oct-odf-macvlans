import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import {
  PlanInput, buildPlan, interfaceChoices, odfVersionSupported, parseCidr, shimAddresses, splitCidr,
  storageClusterPatch, targetNodes, validatePlan, formatCidr, osdStoppedItself, unsettledChecks, usesToolNetworks,
  validationArgs, reservedRanges, installConfigMachineNetworks, brExChain, removedInterfaces, missingShimPolicies,
  K8sObject, nncpName, interfacesInUse, planNotes, nadHostInterface,
} from './odf-macvlans';

const base: PlanInput = {
  iface: 'bond0',
  nodes: ['node3', 'node1', 'node2'],
  publicNet: { vlan: '2101', cidr: '192.168.20.0/24' },
  clusterEnabled: true,
  clusterNet: { vlan: '2102', cidr: '192.168.21.0/24' },
  reserved: [
    { cidr: '10.128.0.0/14', what: 'the cluster network' },
    { cidr: '172.30.0.0/16', what: 'the service network' },
    { cidr: '198.51.100.0/24', what: 'the machine network' },
  ],
};

test('CIDR parsing and split', () => {
  assert.equal(parseCidr('192.168.20.1/24'), undefined, 'host bits set');
  const c = parseCidr('192.168.20.0/24')!;
  const s = splitCidr(c);
  assert.equal(formatCidr(s.nodes), '192.168.20.0/25');
  assert.equal(formatCidr(s.pods), '192.168.20.128/25');
});

test('shim IPs are stable, sorted and start at .11', () => {
  assert.deepEqual(shimAddresses(parseCidr('192.168.20.0/24')!, ['node3', 'node1', 'node2']),
    { node1: '192.168.20.11', node2: '192.168.20.12', node3: '192.168.20.13' });
});

test('valid plan has no issues; builds one policy per node and two NADs', () => {
  assert.deepEqual(validatePlan(base), []);
  const plan = buildPlan(base);
  assert.equal(plan.policies.length, 3);
  assert.equal(plan.nads.length, 2);
  const p1 = plan.policies[0] as any;
  assert.equal(p1.metadata.name, 'oct-odf-macvlans-node1');
  assert.deepEqual(p1.spec.nodeSelector, { 'kubernetes.io/hostname': 'node1' });
  const ifs = p1.spec.desiredState.interfaces;
  assert.deepEqual(ifs.map((i: any) => i.name), ['bond0.2101', 'bond0.2102', 'odf-pub-shim']);
  assert.equal(ifs[2]['mac-vlan']['base-iface'], 'bond0.2101');
  assert.deepEqual(ifs[2].ipv4.address, [{ ip: '192.168.20.11', 'prefix-length': 24 }]);
  const pubCfg = JSON.parse((plan.nads[0].spec as any).config);
  assert.equal(pubCfg.type, 'macvlan'); assert.equal(pubCfg.master, 'bond0.2101'); assert.equal(pubCfg.mode, 'bridge');
  assert.deepEqual(pubCfg.ipam, { type: 'whereabouts', range: '192.168.20.0/24', exclude: ['192.168.20.0/25'], routes: [{ dst: '192.168.20.0/24' }] });
  assert.equal(plan.nads[0].metadata.namespace, 'openshift-storage');
  for (const o of [...plan.policies, ...plan.nads]) {
    assert.equal(o.metadata.labels?.['communitytools.io/extension'], 'oct-odf-macvlans', `${o.kind} is labelled`);
  }
  assert.deepEqual(storageClusterPatch(plan), { spec: { network: {
    provider: 'multus',
    selectors: { public: 'openshift-storage/odf-public-network', cluster: 'openshift-storage/odf-cluster-network' },
    addressRanges: { public: ['192.168.20.0/24'], cluster: ['192.168.21.0/24'] },
  } } });
});

test('public-only plan: no cluster NAD, VLAN interface or selector', () => {
  const plan = buildPlan({ ...base, clusterEnabled: false });
  assert.equal(plan.nads.length, 1);
  assert.deepEqual((plan.policies[0] as any).spec.desiredState.interfaces.map((i: any) => i.name), ['bond0.2101', 'odf-pub-shim']);
  assert.deepEqual(Object.keys((plan.storageClusterNetwork as any).selectors), ['public']);
});

test('untagged public network: shim sits directly on the interface', () => {
  const plan = buildPlan({ ...base, clusterEnabled: false, publicNet: { vlan: '', cidr: '192.168.20.0/24' } });
  const ifs = (plan.policies[0] as any).spec.desiredState.interfaces;
  assert.deepEqual(ifs.map((i: any) => i.name), ['odf-pub-shim']);
  assert.equal(ifs[0]['mac-vlan']['base-iface'], 'bond0');
});

test('validation catches the mistakes users make', () => {
  const msgs = (i: PlanInput) => validatePlan(i).map((x) => x.field);
  assert.ok(msgs({ ...base, publicNet: { vlan: '5000', cidr: '192.168.20.0/24' } }).includes('public-vlan'));
  assert.ok(msgs({ ...base, publicNet: { vlan: '2101', cidr: '192.168.20.5/24' } }).includes('public-cidr'));
  assert.ok(msgs({ ...base, publicNet: { vlan: '2101', cidr: '172.30.4.0/24' } }).includes('public-cidr'), 'overlaps service network');
  assert.ok(msgs({ ...base, clusterNet: { vlan: '2101', cidr: '192.168.21.0/24' } }).includes('cluster-vlan'), 'same VLAN');
  assert.ok(msgs({ ...base, publicNet: { vlan: '', cidr: '192.168.20.0/24' }, clusterNet: { vlan: '', cidr: '192.168.21.0/24' } }).includes('cluster-vlan'), 'both untagged');
  assert.ok(msgs({ ...base, clusterNet: { vlan: '2102', cidr: '192.168.20.128/25' } }).includes('cluster-cidr'), 'overlap');
  const many = Array.from({ length: 20 }, (_, i) => `n${i}`);
  assert.ok(msgs({ ...base, nodes: many, publicNet: { vlan: '2101', cidr: '192.168.20.0/27' } }).includes('public-cidr'), 'too small');
  // A /27 has five shim addresses (.11 to .15): five nodes fit, six don't.
  const five = Array.from({ length: 5 }, (_, i) => `n${i}`);
  assert.ok(!msgs({ ...base, nodes: five, publicNet: { vlan: '2101', cidr: '192.168.20.0/27' } }).includes('public-cidr'), 'five nodes fit a /27');
  assert.ok(msgs({ ...base, nodes: [...five, 'n5'], publicNet: { vlan: '2101', cidr: '192.168.20.0/27' } }).includes('public-cidr'), 'six do not');
  assert.ok(msgs({ ...base, iface: '' }).includes('iface'));
});

test('interface choices: present on all target nodes, bonds first, bond members hidden', () => {
  const nns = (name: string, extra: any[] = []) => ({ metadata: { name }, status: { currentState: { interfaces: [
    { name: 'bond0', type: 'bond', state: 'up', controller: 'br-ex' },
    { name: 'eno1', type: 'ethernet', state: 'up', controller: 'bond0' },
    { name: 'eno3', type: 'ethernet', state: 'up' },
    { name: 'br-ex', type: 'ovs-bridge', state: 'up' },
    ...extra,
  ] } } });
  const choices = interfaceChoices([nns('node1', [{ name: 'eno4', type: 'ethernet', state: 'up' }]), nns('node2')], ['node1', 'node2']);
  assert.deepEqual(choices.map((c) => c.name), ['bond0', 'eno3'], 'eno4 is missing on node2, eno1 is a bond member');
  assert.deepEqual(choices.find((c) => c.name === 'bond0')?.brExNodes, ['node1', 'node2'], 'bond0 carries br-ex: VLANs only');
  assert.deepEqual(choices.find((c) => c.name === 'eno3')?.brExNodes, []);
});

test('br-ex chain: OVS ports, bond members and VLAN bases', () => {
  const nns = (interfaces: any[]) => ({ metadata: { name: 'n' }, status: { currentState: { interfaces } } });
  // br-ex directly on a NIC.
  assert.deepEqual(Array.from(brExChain(nns([
    { name: 'br-ex', type: 'ovs-bridge', bridge: { port: [{ name: 'eno1' }, { name: 'br-ex' }] } },
    { name: 'br-ex', type: 'ovs-interface' },
    { name: 'eno1', type: 'ethernet', controller: 'br-ex' },
    { name: 'eno2', type: 'ethernet' },
  ]))).sort(), ['br-ex', 'eno1']);
  // br-ex on a VLAN of a bond: the bond and its members are in the chain.
  assert.deepEqual(Array.from(brExChain(nns([
    { name: 'br-ex', type: 'ovs-bridge', bridge: { port: [{ name: 'bond0.100' }] } },
    { name: 'bond0.100', type: 'vlan', controller: 'br-ex', vlan: { 'base-iface': 'bond0', id: 100 } },
    { name: 'bond0', type: 'bond', 'link-aggregation': { port: ['eno1', 'eno2'] } },
    { name: 'eno1', type: 'ethernet', controller: 'bond0' },
    { name: 'eno2', type: 'ethernet', controller: 'bond0' },
    { name: 'eno3', type: 'ethernet' },
  ]))).sort(), ['bond0', 'bond0.100', 'br-ex', 'eno1', 'eno2']);
  assert.equal(brExChain(nns([{ name: 'eno1', type: 'ethernet' }])).size, 0, 'no br-ex');

  // The br-ex uplink NIC is offered, but only for VLANs.
  const single = { metadata: { name: 'node1' }, status: { currentState: { interfaces: [
    { name: 'br-ex', type: 'ovs-bridge', state: 'up', bridge: { port: [{ name: 'eno1' }] } },
    { name: 'eno1', type: 'ethernet', state: 'up', controller: 'br-ex' },
  ] } } };
  const [eno1] = interfaceChoices([single], ['node1']);
  assert.equal(eno1.name, 'eno1');
  assert.deepEqual(eno1.brExNodes, ['node1']);
});

test('an untagged network on a br-ex interface is refused; VLANs on it are fine', () => {
  const fields = (i: PlanInput) => validatePlan(i).map((x) => x.field);
  assert.deepEqual(fields({ ...base, brExNodes: ['node1'] }), [], 'VLANs on bond0 keep working');
  assert.ok(fields({ ...base, brExNodes: ['node1'], publicNet: { vlan: '', cidr: '192.168.20.0/24' } }).includes('public-vlan'));
  assert.ok(fields({ ...base, brExNodes: ['node1'], clusterNet: { vlan: '', cidr: '192.168.21.0/24' } }).includes('cluster-vlan'));
  assert.deepEqual(fields({ ...base, clusterEnabled: false, publicNet: { vlan: '', cidr: '192.168.20.0/24' } }), [], 'untagged on a free NIC');
});

test('install-config machine networks', () => {
  const ic = [
    'apiVersion: v1',
    'networking:',
    '  clusterNetwork:',
    '  - cidr: 10.128.0.0/14',
    '    hostPrefix: 23',
    '  machineNetwork:',
    '  - cidr: 192.0.2.0/24',
    '  - cidr: "203.0.113.0/25"',
    '  - cidr: fd00::/64',
    '  networkType: OVNKubernetes',
    '  serviceNetwork:',
    '  - 172.30.0.0/16',
  ].join('\n');
  assert.deepEqual(installConfigMachineNetworks(ic), ['192.0.2.0/24', '203.0.113.0/25']);
  assert.deepEqual(installConfigMachineNetworks(undefined), []);
  assert.deepEqual(installConfigMachineNetworks('networking:\n  networkType: OVNKubernetes\n'), []);
});

test('reserved ranges come from the cluster: machine network, VIPs, gateway, DNS, node subnets', () => {
  const reserved = reservedRanges({
    network: { status: { clusterNetwork: [{ cidr: '10.128.0.0/14' }], serviceNetwork: ['172.30.0.0/16'] } },
    infrastructure: { status: { platformStatus: { type: 'BareMetal', baremetal: {
      apiServerInternalIP: '192.0.2.5', apiServerInternalIPs: ['192.0.2.5', 'fd00::5'], ingressIPs: ['192.0.2.6'], machineNetworks: ['192.0.2.0/24'],
    } } } },
    installConfig: 'networking:\n  machineNetwork:\n  - cidr: 192.0.2.0/24\n',
    nodes: [{ metadata: { name: 'node1' }, status: { addresses: [{ type: 'InternalIP', address: '192.0.2.21' }, { type: 'InternalIP', address: 'fd00::21' }] } }],
    nnsList: [{ metadata: { name: 'node1' }, status: { currentState: {
      routes: { running: [{ destination: '0.0.0.0/0', 'next-hop-address': '198.51.100.1' }, { destination: '10.0.0.0/8', 'next-hop-address': '198.51.100.9' }] },
      'dns-resolver': { running: { server: ['198.51.100.53', 'fd00::53'] } },
      interfaces: [
        { name: 'br-ex', type: 'ovs-interface', ipv4: { enabled: true, address: [{ ip: '192.0.2.21', 'prefix-length': 24 }] } },
        { name: 'odf-pub-shim', type: 'mac-vlan', ipv4: { enabled: true, address: [{ ip: '192.168.20.11', 'prefix-length': 24 }] } },
        { name: 'lo', type: 'loopback', ipv4: { enabled: true, address: [{ ip: '127.0.0.1', 'prefix-length': 8 }] } },
      ],
    } } }],
  });
  const has = (cidr: string) => reserved.find((r) => r.cidr === cidr)?.what;
  assert.equal(has('10.128.0.0/14'), 'the cluster network');
  assert.equal(has('172.30.0.0/16'), 'the service network');
  assert.equal(has('192.0.2.0/24'), 'the machine network');
  assert.equal(has('192.0.2.5/32'), 'the API VIP');
  assert.equal(has('192.0.2.6/32'), 'the ingress VIP');
  assert.equal(has('192.0.2.21/32'), 'the IP of node node1');
  assert.equal(has('198.51.100.1/32'), 'the default gateway of node1');
  assert.equal(has('198.51.100.9/32'), undefined, 'only the default route');
  assert.equal(has('198.51.100.53/32'), 'a DNS server of node1');
  assert.equal(has('192.168.20.0/24'), undefined, "the tool's own shim is not reserved");
  assert.equal(has('127.0.0.0/8'), undefined);
  assert.equal(reserved.filter((r) => r.cidr === '192.0.2.0/24').length, 1, 'deduplicated');
  assert.ok(!reserved.some((r) => r.cidr.includes(':')), 'IPv6 ignored');

  // A public CIDR holding the API VIP, gateway or DNS server, but no node IP, is refused.
  const vipOnly = reservedRanges({ infrastructure: { status: { platformStatus: { vsphere: { apiServerInternalIPs: ['192.168.20.200'] } } } } });
  const issue = validatePlan({ ...base, reserved: vipOnly }).find((i) => i.field === 'public-cidr');
  assert.match(issue?.message || '', /API VIP \(192\.168\.20\.200\/32\)/);
  const gw = reservedRanges({ nnsList: [{ metadata: { name: 'n' }, status: { currentState: { routes: { running: [{ destination: '0.0.0.0/0', 'next-hop-address': '192.168.21.1' }] } } } }] });
  assert.ok(validatePlan({ ...base, reserved: gw }).some((i) => i.field === 'cluster-cidr'), 'gateway inside the cluster CIDR');
  const dns = reservedRanges({ nnsList: [{ metadata: { name: 'n' }, status: { currentState: { 'dns-resolver': { running: { server: ['192.168.20.53'] } } } } }] });
  assert.ok(validatePlan({ ...base, reserved: dns }).some((i) => i.field === 'public-cidr'), 'DNS server inside the public CIDR');
  assert.ok(validatePlan({ ...base, publicNet: { vlan: '2101', cidr: '198.51.0.0/16' } }).some((i) => i.field === 'public-cidr'), 'contains the machine network');
});

test('re-applying with another VLAN removes the old VLAN interfaces', () => {
  const previous = buildPlan(base).policies;
  const plan = buildPlan({ ...base, publicNet: { vlan: '2201', cidr: '192.168.20.0/24' }, previousPolicies: previous });
  const ifs = (plan.policies[0].spec as any).desiredState.interfaces;
  assert.deepEqual(ifs.map((i: any) => `${i.name}:${i.state}`), ['bond0.2201:up', 'bond0.2102:up', 'odf-pub-shim:up', 'bond0.2101:absent']);

  // Same plan again: nothing to remove.
  const again = buildPlan({ ...base, previousPolicies: previous });
  assert.ok(!(again.policies[0].spec as any).desiredState.interfaces.some((i: any) => i.state === 'absent'));

  // New parent interface: both old VLANs go; an interface another policy declares stays.
  const moved = buildPlan({ ...base, iface: 'bond1', previousPolicies: previous, otherInterfaces: ['bond0.2102'] });
  assert.deepEqual(
    (moved.policies[0].spec as any).desiredState.interfaces.filter((i: any) => i.state === 'absent').map((i: any) => i.name),
    ['bond0.2101'],
  );
  // Earlier absent entries are not repeated.
  assert.deepEqual(removedInterfaces(plan.policies[0], buildPlan(base).policies[0]).map((i) => i.name), ['bond0.2201']);
});

test('interfaces in use: other policies\' ports and bases, node ports and bases except the shim', () => {
  const policy = (interfaces: any[]): K8sObject => ({ apiVersion: 'nmstate.io/v1', kind: 'NodeNetworkConfigurationPolicy', metadata: { name: 'p' }, spec: { desiredState: { interfaces } } });
  const inUse = interfacesInUse([
    policy([{ name: 'br-vm', type: 'linux-bridge', bridge: { port: [{ name: 'bond0.2101' }] } }]),
    policy([{ name: 'bond1', type: 'bond', 'link-aggregation': { mode: 'active-backup', port: ['eno5', 'eno6'] } }]),
    policy([{ name: 'qinq', type: 'vlan', vlan: { 'base-iface': 'bond0.2102', id: 10 } }]),
    policy([{ name: 'mv0', type: 'mac-vlan', 'mac-vlan': { 'base-iface': 'bond0.2103', mode: 'bridge' } }]),
    policy([{ name: 'br-ovs', type: 'ovs-bridge', bridge: { port: [{ name: 'ovs-bond', 'link-aggregation': { mode: 'balance-slb', port: [{ name: 'eno7' }] } }] } }]),
  ], [{ metadata: { name: 'node1' }, status: { currentState: { interfaces: [
    { name: 'bond0.2104', type: 'vlan', controller: 'br-hand', vlan: { 'base-iface': 'bond0', id: 2104 } },
    { name: 'mv1', type: 'mac-vlan', 'mac-vlan': { 'base-iface': 'bond0.2105' } } as any,
    { name: 'odf-pub-shim', type: 'mac-vlan', 'mac-vlan': { 'base-iface': 'bond0.2106' } } as any,
    { name: 'bond0.2106', type: 'vlan', vlan: { 'base-iface': 'bond0', id: 2106 } },
  ] } } }]);
  for (const n of ['br-vm', 'bond0.2101', 'eno5', 'eno6', 'qinq', 'bond0.2102', 'bond0.2103', 'ovs-bond', 'eno7', 'bond0.2104', 'bond0.2105']) {
    assert.ok(inUse.includes(n), n);
  }
  assert.ok(!inUse.includes('bond0.2106'), "only this tool's shim sits on it");
});

test('re-applying never removes a VLAN interface that is in use', () => {
  const previous = buildPlan(base).policies; // bond0.2101 (shim base), bond0.2102
  const nns = (name: string) => ({ metadata: { name }, status: { currentState: { interfaces: [
    { name: 'bond0.2102', type: 'vlan', controller: 'br-hand', vlan: { 'base-iface': 'bond0', id: 2102 } },
    { name: 'odf-pub-shim', type: 'mac-vlan', 'mac-vlan': { 'base-iface': 'bond0.2101' } } as any,
  ] } } });
  const nnsList = ['node1', 'node2', 'node3'].map(nns);
  const plan = buildPlan({
    ...base, publicNet: { vlan: '2201', cidr: '192.168.20.0/24' }, clusterNet: { vlan: '2202', cidr: '192.168.21.0/24' },
    previousPolicies: previous, otherInterfaces: interfacesInUse([], nnsList), nnsList,
  });
  assert.deepEqual(
    (plan.policies[0].spec as any).desiredState.interfaces.filter((i: any) => i.state === 'absent').map((i: any) => i.name),
    ['bond0.2101'], 'bond0.2102 is a bridge port on the node, so it stays',
  );
});

test('a VLAN that already exists and may be in use outside this tool\'s policies, or carries br-ex, is refused', () => {
  const nns = (name: string, interfaces: any[]) => ({ metadata: { name }, status: { currentState: { interfaces } } });
  const issue = (i: PlanInput, field: string) => validatePlan(i).find((x) => x.field === field)?.message || '';

  // br-ex sits on bond0.2101.
  const brEx = [nns('node1', [
    { name: 'br-ex', type: 'ovs-bridge', bridge: { port: [{ name: 'bond0.2101' }] } },
    { name: 'bond0.2101', type: 'vlan', controller: 'br-ex', vlan: { 'base-iface': 'bond0', id: 2101 } },
  ])];
  assert.match(issue({ ...base, nnsList: brEx }, 'public-vlan'), /carries br-ex .* node1/);
  assert.match(issue({ ...base, nnsList: brEx, previousPolicies: buildPlan(base).policies }, 'public-vlan'), /br-ex/, 'even if declared');

  // bond0.2102 was made by hand on node2 and holds an address.
  const hand = [nns('node2', [{ name: 'bond0.2102', type: 'vlan', vlan: { 'base-iface': 'bond0', id: 2102 },
    ipv4: { enabled: true, address: [{ ip: '192.0.2.7', 'prefix-length': 24 }] } }])];
  assert.match(issue({ ...base, nnsList: hand }, 'cluster-vlan'), /already exists on node2/);
  // A controller, an IPv6 global address, another macvlan on it, or another policy or NAD referring to it.
  const bare = { name: 'bond0.2102', type: 'vlan', vlan: { 'base-iface': 'bond0', id: 2102 } };
  const refused = (interfaces: any[], extra: Partial<PlanInput> = {}) => issue({ ...base, nnsList: [nns('node2', interfaces)], ...extra }, 'cluster-vlan');
  assert.match(refused([{ ...bare, controller: 'br-vm' }]), /already exists on node2/, 'bridge port');
  assert.match(refused([{ ...bare, ipv6: { enabled: true, address: [{ ip: '2001:db8::7', 'prefix-length': 64 }] } }]), /already exists/, 'IPv6 address');
  assert.match(refused([bare, { name: 'mv0', type: 'mac-vlan', 'mac-vlan': { 'base-iface': 'bond0.2102' } }]), /already exists/, 'other macvlan');
  assert.match(refused([bare], { otherInterfaces: ['bond0.2102'] }), /already exists/, 'other NNCP or NAD');
  // Same VLAN under another name.
  const renamed = [nns('node2', [{ name: 'vlan2102', type: 'vlan', vlan: { 'base-iface': 'bond0', id: 2102 } }])];
  assert.match(issue({ ...base, nnsList: renamed }, 'cluster-vlan'), /already exists on node2/);

  // Re-applying the tool's own plan is fine, and so is a VLAN that exists only on a non-target node.
  assert.deepEqual(validatePlan({ ...base, nnsList: hand, previousPolicies: buildPlan(base).policies }), []);
  assert.deepEqual(validatePlan({ ...base, nnsList: [nns('master1', hand[0].status.currentState.interfaces)] }), []);
  assert.deepEqual(validatePlan({ ...base, nnsList: [nns('node1', [{ name: 'bond0.300', type: 'vlan', vlan: { 'base-iface': 'bond0', id: 300 } }])] }), []);
});

test('a bare leftover VLAN interface (failed rollout, deleted policies) is taken over, with a note', () => {
  const nns = (name: string, interfaces: any[]) => ({ metadata: { name }, status: { currentState: { interfaces } } });
  // NMState keeps bond0.2101 (with the shim on it) and bond0.2102 after a failed rollout or deleted policies.
  const left = (name: string) => nns(name, [
    { name: 'bond0.2101', type: 'vlan', vlan: { 'base-iface': 'bond0', id: 2101 }, ipv4: { enabled: false },
      ipv6: { enabled: true, address: [{ ip: 'fe80::1', 'prefix-length': 64 }] } },
    { name: 'odf-pub-shim', type: 'mac-vlan', 'mac-vlan': { 'base-iface': 'bond0.2101' }, ipv4: { enabled: true, address: [{ ip: '192.168.20.11', 'prefix-length': 24 }] } },
    { name: 'bond0.2102', type: 'vlan', vlan: { 'base-iface': 'bond0', id: 2102 } },
  ]);
  const nnsList = ['node1', 'node2'].map(left);
  const input = { ...base, nnsList, otherInterfaces: interfacesInUse([], nnsList) };
  assert.deepEqual(validatePlan(input), []);
  assert.deepEqual(planNotes(input).map((n) => n.field), ['public-vlan', 'cluster-vlan']);
  assert.match(planNotes(input)[0].message, /bond0\.2101 already exists on node1, node2 .*takes it over/);
  // A re-apply of the tool's own plan needs no note.
  assert.deepEqual(planNotes({ ...input, previousPolicies: buildPlan(base).policies }), []);
});

test('NAD host interfaces: other NADs\' master or device is kept, this tool\'s NADs are not', () => {
  const nad = (name: string, config: object, labels?: Record<string, string>) => ({ metadata: { name, namespace: 'apps', labels }, spec: { config: JSON.stringify(config) } });
  assert.equal(nadHostInterface(nad('a', { type: 'macvlan', master: 'bond0.2101' })), 'bond0.2101');
  assert.equal(nadHostInterface(nad('b', { plugins: [{ type: 'host-device', device: 'eno9' }] })), 'eno9');
  assert.equal(nadHostInterface(nad('c', { type: 'bridge', bridge: 'br1' })), undefined);
  assert.equal(nadHostInterface({ metadata: { name: 'd' }, spec: { config: '{' } }), undefined);
  const own = buildPlan(base).nads[0];
  const inUse = interfacesInUse([], [], [nad('user', { type: 'ipvlan', master: 'bond0.2102' }), own]);
  assert.deepEqual(inUse, ['bond0.2102'], "this tool's public NAD on bond0.2101 does not count");
  // A user NAD on the old VLAN keeps it on re-apply with another VLAN.
  const plan = buildPlan({ ...base, publicNet: { vlan: '2201', cidr: '192.168.20.0/24' }, clusterNet: { vlan: '2202', cidr: '192.168.21.0/24' },
    previousPolicies: buildPlan(base).policies, otherInterfaces: inUse });
  assert.deepEqual((plan.policies[0].spec as any).desiredState.interfaces.filter((i: any) => i.state === 'absent').map((i: any) => i.name), ['bond0.2101']);
});

test('re-applying keeps shim IPs and never reuses one a cordoned node still holds', () => {
  const ipsOf = (policies: K8sObject[]) => Object.fromEntries(policies.map((p) => [
    p.metadata.name.replace('oct-odf-macvlans-', ''),
    (p.spec as any).desiredState.interfaces.find((i: any) => i.name === 'odf-pub-shim').ipv4.address[0].ip,
  ]));
  const previous = buildPlan(base).policies; // node1 .11, node2 .12, node3 .13

  // node1 is cordoned, so it is no target and keeps its policy with .11.
  const cordoned = buildPlan({ ...base, nodes: ['node2', 'node3'], previousPolicies: previous });
  assert.deepEqual(cordoned.shimIps, { node2: '192.168.20.12', node3: '192.168.20.13' });
  assert.deepEqual(ipsOf(cordoned.policies), { node2: '192.168.20.12', node3: '192.168.20.13' });

  // A new worker that sorts first gets the next free IP; the others keep theirs.
  const added = buildPlan({ ...base, nodes: ['node0', 'node1', 'node2', 'node3'], previousPolicies: previous });
  assert.deepEqual(added.shimIps, { node0: '192.168.20.14', node1: '192.168.20.11', node2: '192.168.20.12', node3: '192.168.20.13' });

  // A node replacing the cordoned one does not get its .11.
  const replaced = buildPlan({ ...base, nodes: ['node2', 'node3', 'node4'], previousPolicies: previous });
  assert.equal(replaced.shimIps.node4, '192.168.20.14');

  // Another public CIDR: the old IPs are outside it, so addresses start again at .11.
  const moved = buildPlan({ ...base, publicNet: { vlan: '2101', cidr: '203.0.113.0/24' }, previousPolicies: previous });
  assert.deepEqual(moved.shimIps, { node1: '203.0.113.11', node2: '203.0.113.12', node3: '203.0.113.13' });

  // A duplicate left by an older version is repaired: the cordoned node keeps .11, node2 moves.
  const dup = [...buildPlan({ ...base, nodes: ['node1'] }).policies, ...buildPlan({ ...base, nodes: ['node2'] }).policies];
  assert.deepEqual(shimAddresses(parseCidr('192.168.20.0/24')!, ['node2'], dup), { node2: '192.168.20.12' });

  // IPs held on other nodes count against the lower half.
  const small = { ...base, publicNet: { vlan: '2101', cidr: '192.168.20.0/27' } };
  const held = buildPlan({ ...small, nodes: ['a', 'b', 'c', 'd'] }).policies; // .11-.14
  assert.deepEqual(validatePlan({ ...small, nodes: ['a', 'b', 'c', 'd'], previousPolicies: held }), [], 'same nodes fit');
  assert.ok(validatePlan({ ...small, nodes: ['e', 'f', 'g', 'h'], previousPolicies: held }).some((i) => i.field === 'public-cidr'));
});

test('missing shims: new workers get a copy of an existing policy with the next free address', () => {
  const existing = buildPlan(base).policies; // node1 .11, node2 .12, node3 .13
  assert.deepEqual(missingShimPolicies(existing, ['node1', 'node2', 'node3']).nodes, []);
  const { nodes, policies, shimIps, error } = missingShimPolicies(existing, ['node1', 'node2', 'node3', 'node0', 'node9']);
  assert.equal(error, undefined);
  assert.deepEqual(nodes, ['node0', 'node9']);
  assert.deepEqual(shimIps, { node0: '192.168.20.14', node9: '192.168.20.15' });
  const p = policies[0] as any;
  assert.equal(p.metadata.name, 'oct-odf-macvlans-node0');
  assert.equal(p.metadata.labels['communitytools.io/extension'], 'oct-odf-macvlans');
  assert.deepEqual(p.spec.nodeSelector, { 'kubernetes.io/hostname': 'node0' });
  const ifs = p.spec.desiredState.interfaces;
  assert.deepEqual(ifs.map((i: any) => i.name), ['bond0.2101', 'bond0.2102', 'odf-pub-shim']);
  assert.deepEqual(ifs[2].ipv4.address, [{ ip: '192.168.20.14', 'prefix-length': 24 }]);
  assert.equal(ifs[2]['mac-vlan']['base-iface'], 'bond0.2101');
  // The template is not modified.
  assert.deepEqual((existing[0].spec as any).desiredState.interfaces[2].ipv4.address, [{ ip: '192.168.20.11', 'prefix-length': 24 }]);

  // A freed address (removed node) is reused before going higher.
  const gap = missingShimPolicies(existing.filter((x) => x.metadata.name !== 'oct-odf-macvlans-node2'), ['node1', 'node3', 'node4']);
  assert.deepEqual(gap.shimIps, { node4: '192.168.20.12' });

  // Full lower half, or nothing to copy from.
  const small = buildPlan({ ...base, nodes: ['a', 'b', 'c', 'd'], publicNet: { vlan: '2101', cidr: '192.168.20.0/27' } }).policies;
  assert.ok(missingShimPolicies(small, ['a', 'b', 'c', 'd', 'e', 'f']).error);
  const none: K8sObject[] = [];
  assert.ok(missingShimPolicies(none, ['a']).error);
});

test('no "missing shim" result while the policy list is still loading', () => {
  const loading = missingShimPolicies([], ['node1', 'node2'], false);
  assert.deepEqual(loading, { nodes: [], policies: [], shimIps: {} });
  assert.deepEqual(missingShimPolicies(buildPlan(base).policies, ['node1', 'node2', 'node3', 'node4'], true).nodes, ['node4']);
});

test('policy names fit the 63-character nmstate.io/policy label', () => {
  assert.equal(nncpName('node1'), 'oct-odf-macvlans-node1', 'short names are unchanged');
  const fqdn = (n: number) => `worker-${n}.storage-cluster.datacenter-one.example.com`;
  const a = nncpName(fqdn(1));
  const b = nncpName(fqdn(2));
  assert.ok(a.length <= 63 && b.length <= 63);
  assert.notEqual(a, b, 'distinct nodes keep distinct names');
  assert.equal(a, nncpName(fqdn(1)), 'stable');
  assert.ok(a.startsWith('oct-odf-macvlans-worker-1.'));
  // A DNS-1123 subdomain: every dot-separated part starts and ends with a letter or digit.
  for (const name of [a, b, nncpName(`${'x'.repeat(39)}.y.example.com`)]) {
    assert.match(name, /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/, name);
  }
  // Built policies and the new-worker check use the capped name.
  const plan = buildPlan({ ...base, nodes: [fqdn(1)] });
  assert.equal(plan.policies[0].metadata.name, a);
  assert.deepEqual(missingShimPolicies(plan.policies, [fqdn(1)]).nodes, []);
});

test('target nodes and ODF version gate', () => {
  assert.deepEqual(targetNodes([
    { metadata: { name: 'b', labels: { 'node-role.kubernetes.io/worker': '' } } },
    { metadata: { name: 'a', labels: { 'node-role.kubernetes.io/worker': '' } } },
    { metadata: { name: 'infra', labels: { 'node-role.kubernetes.io/infra': '' } } },
    { metadata: { name: 'cordoned', labels: { 'node-role.kubernetes.io/worker': '' } }, spec: { unschedulable: true } },
  ]), ['a', 'b']);
  assert.equal(odfVersionSupported('odf-operator.v4.22.6-rhodf'), true);
  assert.equal(odfVersionSupported('odf-operator.v4.21.14-rhodf'), true);
  assert.equal(odfVersionSupported('odf-operator.v4.20.3-rhodf'), false);
  assert.equal(odfVersionSupported(undefined), false);
});

test('after the switch: own networks, stopped OSDs, Ceph settle checks, validation args', () => {
  assert.equal(usesToolNetworks({ provider: 'multus', selectors: { public: 'openshift-storage/odf-public-network' } }), true);
  assert.equal(usesToolNetworks({ provider: 'multus', selectors: { public: 'openshift-storage/public-net' } }), false);
  assert.equal(usesToolNetworks(undefined), false);
  assert.equal(osdStoppedItself('osd.0 329 _committed_osd_maps marked down 6 > osd_max_markdown_count 5 in last 600.000000 seconds, shutting down'), true);
  assert.equal(osdStoppedItself('osd.0 boot\nosd.0 state: booting -> active'), false);
  assert.deepEqual(unsettledChecks({
    AUTH_INSECURE_KEYS_ALLOWED: { message: 'insecure' },
    OSD_DOWN: { message: '3 osds down' },
    PG_AVAILABILITY: { message: '20 pgs inactive' },
    SLOW_OPS: { message: 'slow' },
  }), ['3 osds down', '20 pgs inactive']);
  assert.deepEqual(unsettledChecks(undefined), []);
  assert.deepEqual(validationArgs(true, false, 'sa'), [
    'multus', 'validation', 'run', '--namespace=openshift-storage', '--service-account=sa',
    '--public-network=openshift-storage/odf-public-network', '--cluster-network=openshift-storage/odf-cluster-network',
  ]);
  assert.ok(validationArgs(false, true, 'sa').includes('--host-check-only'));
  assert.ok(!validationArgs(false, true, 'sa').some((a) => a.startsWith('--cluster-network')));
});
