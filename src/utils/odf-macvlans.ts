/**
 * Planning logic for the ODF Macvlans tool: CIDR handling, the per-node
 * NodeNetworkConfigurationPolicies, the two NetworkAttachmentDefinitions and
 * the StorageCluster patch that moves ODF (Ceph) onto Multus.
 *
 * Pure functions only (no Console SDK), so they can be unit tested.
 *
 * Layout follows Red Hat's "Enabling Multus support on an existing OpenShift
 * Data Foundation cluster" (ODF 4.21+): macvlan + whereabouts NADs in
 * openshift-storage, and a macvlan "shim" interface with a static IP on every
 * node so the host (CSI node plugin, kernel RBD/CephFS clients) can reach Ceph
 * pods on the public network. Each CIDR is split in half: the lower half is
 * reserved for the node shims, the upper half is the whereabouts pod range.
 */

export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by';
export const MANAGED_BY = 'oct-odf-macvlans';
/** OCT label on every object the tool creates at runtime. */
export const EXTENSION_LABEL = 'communitytools.io/extension';
/** Labels for every object the tool creates. */
export const toolLabels = (): Record<string, string> => ({ [MANAGED_BY_LABEL]: MANAGED_BY, [EXTENSION_LABEL]: MANAGED_BY });
export const ODF_NAMESPACE = 'openshift-storage';
export const PUBLIC_NAD = 'odf-public-network';
export const CLUSTER_NAD = 'odf-cluster-network';
export const SHIM_IFACE = 'odf-pub-shim';
/** First node shim gets base + SHIM_OFFSET (+1 per node), e.g. .11, .12, ... in a /24. */
export const SHIM_OFFSET = 11;
/** ODF releases that support enabling Multus on an existing cluster. */
export const MIN_ODF = { major: 4, minor: 21 };

// ---------------------------------------------------------------- IPv4 ----

export type Ipv4Cidr = { network: number; prefix: number; size: number };

export function parseIpv4(ip: string): number | undefined {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return undefined;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return undefined;
    const v = Number(p);
    if (v > 255) return undefined;
    n = n * 256 + v;
  }
  return n;
}

export function formatIpv4(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/** Parses "a.b.c.d/p"; the address must be the network address. */
export function parseCidr(cidr: string): Ipv4Cidr | undefined {
  const m = cidr.trim().match(/^([\d.]+)\/(\d{1,2})$/);
  if (!m) return undefined;
  const ip = parseIpv4(m[1]);
  const prefix = Number(m[2]);
  if (ip === undefined || prefix > 32) return undefined;
  const size = 2 ** (32 - prefix);
  if (ip % size !== 0) return undefined;
  return { network: ip, prefix, size };
}

export function formatCidr(c: Ipv4Cidr): string {
  return `${formatIpv4(c.network)}/${c.prefix}`;
}

export function cidrsOverlap(a: Ipv4Cidr, b: Ipv4Cidr): boolean {
  return a.network < b.network + b.size && b.network < a.network + a.size;
}

export function cidrContains(c: Ipv4Cidr, ip: number): boolean {
  return ip >= c.network && ip < c.network + c.size;
}

/** Lower half (node shims) and upper half (pods) of a CIDR. */
export function splitCidr(c: Ipv4Cidr): { nodes: Ipv4Cidr; pods: Ipv4Cidr } {
  const half = c.size / 2;
  return {
    nodes: { network: c.network, prefix: c.prefix + 1, size: half },
    pods: { network: c.network + half, prefix: c.prefix + 1, size: half },
  };
}

/**
 * Static shim IPs for the given nodes in the lower half of the CIDR, from
 * .11 up (nodes sorted by name). With this tool's existing policies
 * (`previous`), a node keeps the shim IP its policy already has while that IP
 * is still in the lower half, and IPs held by policies of other nodes (a
 * cordoned worker keeps its policy) are never handed out again. Nodes that
 * don't fit are left out.
 */
export function shimAddresses(c: Ipv4Cidr, nodeNames: string[], previous: K8sObject[] = []): Record<string, string> {
  const sorted = [...nodeNames].sort();
  const first = c.network + SHIM_OFFSET;
  const end = c.network + c.size / 2;
  const used = new Set(previous.filter((p) => !sorted.includes(policyNode(p) as string)).map(shimIpOf));
  const ips = new Map<string, number>();
  for (const n of sorted) {
    const ip = shimIpOf(previous.find((p) => p.metadata.name === nncpName(n)));
    if (ip !== undefined && ip >= first && ip < end && !used.has(ip)) {
      ips.set(n, ip);
      used.add(ip);
    }
  }
  let next = first;
  for (const n of sorted) {
    if (ips.has(n)) continue;
    while (used.has(next)) next++;
    if (next >= end) break;
    ips.set(n, next);
    used.add(next);
  }
  const out: Record<string, string> = {};
  for (const n of sorted) {
    const ip = ips.get(n);
    if (ip !== undefined) out[n] = formatIpv4(ip);
  }
  return out;
}

// --------------------------------------------------------------- input ----

export type NetworkInput = { vlan: string; cidr: string };

/** An address range the ODF networks must not overlap, with what uses it. */
export type ReservedRange = { cidr: string; what: string };

export type PlanInput = {
  iface: string;
  nodes: string[];
  publicNet: NetworkInput;
  clusterEnabled: boolean;
  clusterNet: NetworkInput;
  /** Ranges already used by the cluster (see reservedRanges). */
  reserved: ReservedRange[];
  /** Target nodes where the chosen interface is part of br-ex: both networks need a VLAN there. */
  brExNodes?: string[];
  /** This tool's existing node policies: re-applying removes VLAN interfaces they no longer need. */
  previousPolicies?: K8sObject[];
  /** Interfaces in use elsewhere (see interfacesInUse); never set absent. */
  otherInterfaces?: string[];
  /** Current node state: a VLAN interface that exists already is refused when something may use it (see existingVlan). */
  nnsList?: NodeNetworkStateLite[];
};

export type PlanIssue = { field: string; message: string };

export function parseVlan(v: string): number | undefined | null {
  if (v.trim() === '') return undefined;
  if (!/^\d+$/.test(v.trim())) return null;
  const n = Number(v);
  return n >= 1 && n <= 4094 ? n : null;
}

/** Interface the macvlan sits on for a network: "<iface>.<vlan>" or the interface itself. */
export function parentInterface(iface: string, vlan?: number): string {
  return vlan ? `${iface}.${vlan}` : iface;
}

const isLinkLocal = (ip: string | undefined): boolean => /^169\.254\.|^fe[89ab][0-9a-f]:/i.test((ip || '').trim());

/**
 * Target nodes where the VLAN interface for `vlan` on the chosen interface
 * exists already. The policy would take it over (and a later re-apply could
 * remove it), so it is refused (`foreign`) when it carries br-ex (`onBrEx`), or
 * when anything else may use it: it has another name, a controller, a
 * non-link-local address, another policy or a NAD refers to it, or something
 * other than this tool's shim sits on it. One this tool's policy for that node
 * declares is `own` (a re-apply). A bare leftover (a failed rollout, or this
 * tool's policies deleted: NMState keeps the interface) is `adopted`.
 */
export function existingVlan(input: PlanInput, vlan: number): { onBrEx: string[]; foreign: string[]; own: string[]; adopted: string[] } {
  const out = { onBrEx: [] as string[], foreign: [] as string[], own: [] as string[], adopted: [] as string[] };
  const name = parentInterface(input.iface, vlan);
  for (const nns of input.nnsList || []) {
    const node = nns.metadata.name;
    if (!input.nodes.includes(node)) continue;
    const ifaces = nns.status?.currentState?.interfaces || [];
    const existing = ifaces.find((i) =>
      i.name === name || (i.type === 'vlan' && i.vlan?.['base-iface'] === input.iface && i.vlan?.id === vlan));
    if (!existing?.name) continue;
    const own = policyInterfaces(input.previousPolicies?.find((p) => p.metadata.name === nncpName(node)))
      .some((i) => i.name === existing.name && i.state !== 'absent');
    const addresses = [...(existing.ipv4?.address || []), ...(existing.ipv6?.address || [])];
    const carriesOther = ifaces.some((i) => i.name !== SHIM_IFACE && i.name !== existing.name &&
      (i.controller === existing.name || referencedInterfaces(i).includes(existing.name as string)));
    if (brExChain(nns).has(existing.name)) out.onBrEx.push(node);
    else if (own) out.own.push(node);
    else if (existing.name !== name || existing.controller || addresses.some((a) => !isLinkLocal(a.ip))
      || input.otherInterfaces?.includes(existing.name) || carriesOther) out.foreign.push(node);
    else out.adopted.push(node);
  }
  return out;
}

/** Notes for a valid plan: VLAN interfaces left on nodes that the policies take over. */
export function planNotes(input: PlanInput): PlanIssue[] {
  const notes: PlanIssue[] = [];
  const nets: Array<[string, NetworkInput]> = [['public', input.publicNet]];
  if (input.clusterEnabled) nets.push(['cluster', input.clusterNet]);
  for (const [field, net] of nets) {
    const vlan = parseVlan(net.vlan);
    if (!vlan || !input.iface) continue;
    const left = existingVlan(input, vlan).adopted;
    if (left.length) {
      notes.push({ field: `${field}-vlan`, message: `${parentInterface(input.iface, vlan)} already exists on ${left.join(', ')} with nothing else on it: the policy takes it over.` });
    }
  }
  return notes;
}

export function validatePlan(input: PlanInput): PlanIssue[] {
  const issues: PlanIssue[] = [];
  if (!input.iface) issues.push({ field: 'iface', message: 'Select the node interface that carries the ODF networks.' });
  if (input.nodes.length === 0) issues.push({ field: 'iface', message: 'No target nodes found.' });

  const checkNet = (label: string, field: string, net: NetworkInput): Ipv4Cidr | undefined => {
    const vlan = parseVlan(net.vlan);
    if (vlan === null) issues.push({ field: `${field}-vlan`, message: `${label} VLAN ID must be a number from 1 to 4094, or empty for no VLAN.` });
    const c = parseCidr(net.cidr);
    if (!c) {
      issues.push({ field: `${field}-cidr`, message: `${label} CIDR must be an IPv4 network address such as 192.168.20.0/24.` });
      return undefined;
    }
    if (c.prefix < 16 || c.prefix > 27) {
      issues.push({ field: `${field}-cidr`, message: `${label} CIDR must be between /16 and /27.` });
      return c;
    }
    for (const r of input.reserved) {
      const rc = parseCidr(r.cidr);
      if (rc && cidrsOverlap(c, rc)) {
        issues.push({ field: `${field}-cidr`, message: `${label} CIDR overlaps ${r.what} (${r.cidr}).` });
        break;
      }
    }
    if (input.brExNodes?.length && vlan === undefined) {
      issues.push({
        field: `${field}-vlan`,
        message: `${input.iface} carries br-ex (the cluster network) on ${input.brExNodes.join(', ')}: give the ${label.toLowerCase()} network a VLAN ID.`,
      });
    }
    if (vlan && input.iface) {
      const { onBrEx, foreign } = existingVlan(input, vlan);
      if (onBrEx.length) {
        issues.push({ field: `${field}-vlan`, message: `VLAN ${vlan} on ${input.iface} carries br-ex (the cluster network) on ${onBrEx.join(', ')}: use another VLAN ID.` });
      } else if (foreign.length) {
        issues.push({ field: `${field}-vlan`, message: `VLAN ${vlan} on ${input.iface} already exists on ${foreign.join(', ')} and may be in use outside this tool's policies: use another VLAN ID.` });
      }
    }
    return c;
  };

  const pub = checkNet('Public', 'public', input.publicNet);
  if (pub && pub.prefix <= 27 && Object.keys(shimAddresses(pub, input.nodes, input.previousPolicies)).length < input.nodes.length) {
    issues.push({
      field: 'public-cidr',
      message: `Public CIDR is too small: the lower half must hold one shim address per node (${input.nodes.length}) from .${SHIM_OFFSET}, besides any that this tool's policies on other nodes still hold.`,
    });
  }
  if (input.clusterEnabled) {
    const clu = checkNet('Cluster', 'cluster', input.clusterNet);
    if (pub && clu && cidrsOverlap(pub, clu)) issues.push({ field: 'cluster-cidr', message: 'Public and cluster CIDRs must not overlap.' });
    const pv = parseVlan(input.publicNet.vlan);
    const cv = parseVlan(input.clusterNet.vlan);
    if (pv !== null && cv !== null && pv === cv) {
      issues.push({
        field: 'cluster-vlan',
        message: pv === undefined
          ? 'Use VLANs to keep the public and cluster networks apart: both cannot sit untagged on the same interface.'
          : 'Public and cluster networks need different VLAN IDs.',
      });
    }
  }
  return issues;
}

// ------------------------------------------------------------ builders ----

export type K8sObject = {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  spec: Record<string, unknown>;
};

/**
 * kubernetes-nmstate labels each enactment with its policy name
 * (`nmstate.io/policy`), and label values are at most 63 characters, so a
 * longer NNCP name never gets enacted. Same rule as capPolicyName in
 * oct-network-bond and -bridge.
 */
export const NNCP_NAME_MAX = 63;

function shortHash(value: string): string {
  // FNV-1a, 32 bit.
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, '0').slice(-7);
}

/**
 * `oct-odf-macvlans-<node>`. Names over 63 characters (long node FQDNs) keep
 * their head and get a short hash of the full name, so distinct nodes keep
 * distinct names. Shorter names are unchanged.
 */
export function nncpName(node: string): string {
  const name = `oct-odf-macvlans-${node}`;
  if (name.length <= NNCP_NAME_MAX) return name;
  const suffix = `-${shortHash(name)}`;
  // Node names hold dots; a label may not end in "." or "-" before the suffix.
  return `${name.slice(0, NNCP_NAME_MAX - suffix.length).replace(/[-.]+$/, '')}${suffix}`;
}

function vlanInterface(iface: string, vlan: number, purpose: string): Record<string, unknown> {
  return {
    name: parentInterface(iface, vlan),
    type: 'vlan',
    state: 'up',
    description: `ODF ${purpose} network (VLAN ${vlan}), managed by oct-odf-macvlans`,
    vlan: { 'base-iface': iface, id: vlan },
    ipv4: { enabled: false },
    ipv6: { enabled: false },
  };
}

/** NNCP for one node: optional VLAN interfaces plus the public-network shim. */
export function buildNodePolicy(input: PlanInput, node: string, shimIp: string): K8sObject {
  const pub = parseCidr(input.publicNet.cidr) as Ipv4Cidr;
  const pubVlan = parseVlan(input.publicNet.vlan) || undefined;
  const cluVlan = input.clusterEnabled ? parseVlan(input.clusterNet.vlan) || undefined : undefined;
  const interfaces: Record<string, unknown>[] = [];
  if (pubVlan) interfaces.push(vlanInterface(input.iface, pubVlan, 'public'));
  if (cluVlan) interfaces.push(vlanInterface(input.iface, cluVlan, 'cluster'));
  interfaces.push({
    name: SHIM_IFACE,
    type: 'mac-vlan',
    state: 'up',
    description: 'Shim so the host can reach ODF pods on the public network, managed by oct-odf-macvlans',
    'mac-vlan': { 'base-iface': parentInterface(input.iface, pubVlan), mode: 'bridge', promiscuous: true },
    ipv4: { enabled: true, dhcp: false, address: [{ ip: shimIp, 'prefix-length': pub.prefix }] },
    ipv6: { enabled: false },
  });
  return {
    apiVersion: 'nmstate.io/v1',
    kind: 'NodeNetworkConfigurationPolicy',
    metadata: { name: nncpName(node), labels: toolLabels() },
    spec: { nodeSelector: { 'kubernetes.io/hostname': node }, desiredState: { interfaces } },
  };
}

/** macvlan + whereabouts NAD; pods get the upper half of the CIDR. */
export function buildNad(name: string, parent: string, cidr: string): K8sObject {
  const c = parseCidr(cidr) as Ipv4Cidr;
  const { nodes } = splitCidr(c);
  const config = {
    cniVersion: '0.3.1',
    type: 'macvlan',
    master: parent,
    mode: 'bridge',
    ipam: {
      type: 'whereabouts',
      range: formatCidr(c),
      exclude: [formatCidr(nodes)],
      routes: [{ dst: formatCidr(c) }],
    },
  };
  return {
    apiVersion: 'k8s.cni.cncf.io/v1',
    kind: 'NetworkAttachmentDefinition',
    metadata: { name, namespace: ODF_NAMESPACE, labels: toolLabels() },
    spec: { config: JSON.stringify(config, null, 2) },
  };
}

type PolicyInterface = { name?: string; type?: string; state?: string };

const policyInterfaces = (p: K8sObject | undefined): PolicyInterface[] =>
  ((p?.spec?.desiredState as { interfaces?: PolicyInterface[] } | undefined)?.interfaces || []);

type ShimInterface = PolicyInterface & { ipv4?: { address?: Array<{ ip?: string; 'prefix-length'?: number }> } };
/** The shim entry (with an address) of one of this tool's node policies. */
const shimOf = (p: K8sObject | undefined) => (policyInterfaces(p) as ShimInterface[]).find((i) => i.name === SHIM_IFACE && i.ipv4?.address?.length);
const shimIpOf = (p: K8sObject | undefined) => parseIpv4(shimOf(p)?.ipv4?.address?.[0]?.ip || '');
/** Node a policy of this tool targets (its kubernetes.io/hostname selector). */
const policyNode = (p: K8sObject) => (p.spec?.nodeSelector as Record<string, string> | undefined)?.['kubernetes.io/hostname'];

/**
 * VLAN interfaces an earlier version of this node's policy brought up that the
 * new one no longer declares (VLAN or parent changed), as `state: absent`
 * entries so NMState removes them. Interfaces in `keep` (interfacesInUse) stay.
 */
export function removedInterfaces(previous: K8sObject | undefined, next: K8sObject, keep: string[] = []): PolicyInterface[] {
  const wanted = new Set(policyInterfaces(next).map((i) => i.name));
  return policyInterfaces(previous)
    .filter((i) => i.name && i.type === 'vlan' && i.state !== 'absent' && !wanted.has(i.name) && !keep.includes(i.name))
    .map((i) => ({ name: i.name, type: 'vlan', state: 'absent' }));
}

/** Interfaces an nmstate interface entry refers to: bridge, bond and VRF ports, and the base of a VLAN, macvlan, VXLAN, ... */
function referencedInterfaces(iface: unknown): string[] {
  const out: string[] = [];
  for (const v of Object.values((iface && typeof iface === 'object' ? iface : {}) as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const o = v as Record<string, unknown>;
    if (typeof o['base-iface'] === 'string') out.push(o['base-iface']);
    for (const p of [o.port, o.ports].flatMap((l) => (Array.isArray(l) ? l : []))) {
      if (typeof p === 'string') out.push(p);
      else if (p && typeof p === 'object') {
        const name = (p as { name?: unknown }).name;
        if (typeof name === 'string') out.push(name);
        out.push(...referencedInterfaces(p)); // an OVS bond port lists its members under link-aggregation
      }
    }
  }
  return out;
}

export type NadLite = { metadata: { name?: string; namespace?: string; labels?: Record<string, string> }; spec?: { config?: string } };

/**
 * Host interface a NAD attaches pods to directly (macvlan/ipvlan "master",
 * host-device "device"). Same as nadHostInterface in oct-network-bond.
 */
export function nadHostInterface(nad: NadLite): string | undefined {
  try {
    const cfg = JSON.parse(nad.spec?.config || '{}') as {
      type?: string;
      master?: string;
      device?: string;
      plugins?: Array<{ type?: string; master?: string; device?: string }>;
    };
    const first = cfg.plugins?.[0] || cfg;
    const type = (first.type || '').toLowerCase();
    if (type === 'macvlan' || type === 'ipvlan') return first.master || undefined;
    if (type === 'host-device') return first.device || undefined;
  } catch {
    /* unparsable config: not a direct user */
  }
  return undefined;
}

/**
 * Interfaces a re-apply must never set absent: everything other policies
 * declare or refer to (ports, VLAN and macvlan bases), the host interface of
 * every NAD that isn't this tool's, and, from the nodes' current state, every
 * interface that is a port of something (has a controller) or the base of
 * anything other than this tool's shim.
 */
export function interfacesInUse(otherPolicies: K8sObject[], nnsList: NodeNetworkStateLite[], nads: NadLite[] = []): string[] {
  const keep = new Set<string>();
  for (const p of otherPolicies) {
    for (const i of policyInterfaces(p)) {
      if (i.name) keep.add(i.name);
      referencedInterfaces(i).forEach((n) => keep.add(n));
    }
  }
  for (const nad of nads) {
    if (nad.metadata.labels?.[MANAGED_BY_LABEL] === MANAGED_BY) continue;
    const host = nadHostInterface(nad);
    if (host) keep.add(host);
  }
  for (const nns of nnsList) {
    for (const i of nns.status?.currentState?.interfaces || []) {
      if (i.name && i.controller) keep.add(i.name);
      if (i.name !== SHIM_IFACE) referencedInterfaces(i).forEach((n) => keep.add(n));
    }
  }
  return Array.from(keep).sort();
}

export type Plan = {
  policies: K8sObject[];
  nads: K8sObject[];
  shimIps: Record<string, string>;
  storageClusterNetwork: Record<string, unknown>;
};

export function buildPlan(input: PlanInput): Plan {
  const pub = parseCidr(input.publicNet.cidr) as Ipv4Cidr;
  const shimIps = shimAddresses(pub, input.nodes, input.previousPolicies);
  const policies = [...input.nodes].sort().map((n) => {
    const p = buildNodePolicy(input, n, shimIps[n]);
    const previous = input.previousPolicies?.find((x) => x.metadata.name === p.metadata.name);
    (p.spec.desiredState as { interfaces: PolicyInterface[] }).interfaces.push(...removedInterfaces(previous, p, input.otherInterfaces));
    return p;
  });
  const pubVlan = parseVlan(input.publicNet.vlan) || undefined;
  const nads = [buildNad(PUBLIC_NAD, parentInterface(input.iface, pubVlan), input.publicNet.cidr)];
  const selectors: Record<string, string> = { public: `${ODF_NAMESPACE}/${PUBLIC_NAD}` };
  const addressRanges: Record<string, string[]> = { public: [formatCidr(pub)] };
  if (input.clusterEnabled) {
    const cluVlan = parseVlan(input.clusterNet.vlan) || undefined;
    nads.push(buildNad(CLUSTER_NAD, parentInterface(input.iface, cluVlan), input.clusterNet.cidr));
    selectors.cluster = `${ODF_NAMESPACE}/${CLUSTER_NAD}`;
    addressRanges.cluster = [formatCidr(parseCidr(input.clusterNet.cidr) as Ipv4Cidr)];
  }
  return {
    policies,
    nads,
    shimIps,
    storageClusterNetwork: { provider: 'multus', selectors, addressRanges },
  };
}

/** JSON merge patch for the StorageCluster (keeps other spec.network fields). */
export function storageClusterPatch(plan: Plan): Record<string, unknown> {
  return { spec: { network: plan.storageClusterNetwork } };
}

// ----------------------------------------------------------- discovery ----

export type NmstateInterface = {
  name?: string;
  type?: string;
  state?: string;
  controller?: string;
  mtu?: number;
  'link-aggregation'?: { port?: string[] };
  vlan?: { 'base-iface'?: string; id?: number };
  bridge?: { port?: Array<{ name?: string }> };
  ipv4?: { enabled?: boolean; address?: Array<{ ip?: string; 'prefix-length'?: number }> };
  ipv6?: { enabled?: boolean; address?: Array<{ ip?: string; 'prefix-length'?: number }> };
};

export type NodeNetworkStateLite = {
  metadata: { name: string };
  status?: {
    currentState?: {
      interfaces?: NmstateInterface[];
      routes?: { running?: Array<{ destination?: string; 'next-hop-address'?: string }> };
      'dns-resolver'?: { running?: { server?: string[] } };
    };
  };
};

export type InterfaceChoice = {
  name: string;
  type: string;
  nodes: string[];
  /** Set when the interface is enslaved elsewhere (OVS bridge, bond). */
  controller?: string;
  /** Nodes where the interface is part of br-ex's uplink: usable with VLANs only. */
  brExNodes: string[];
};

const CANDIDATE_TYPES = new Set(['ethernet', 'bond']);

/**
 * br-ex (the cluster network) and everything under it: its ports, their bond
 * members and the base of any VLAN in the chain. A macvlan cannot sit directly
 * on these (OVS owns their traffic), but VLAN interfaces on them work.
 */
export function brExChain(nns: NodeNetworkStateLite): Set<string> {
  const ifaces = nns.status?.currentState?.interfaces || [];
  const chain = new Set<string>();
  const queue = ifaces.some((i) => i.name === 'br-ex') ? ['br-ex'] : [];
  while (queue.length) {
    const name = queue.pop() as string;
    if (chain.has(name)) continue;
    chain.add(name);
    for (const i of ifaces) {
      if (i.name === name) {
        (i.bridge?.port || []).forEach((p) => p.name && queue.push(p.name));
        (i['link-aggregation']?.port || []).forEach((p) => queue.push(p));
        if (i.vlan?.['base-iface']) queue.push(i.vlan['base-iface']);
      }
      if (i.name && i.controller === name) queue.push(i.name);
    }
  }
  return chain;
}

/**
 * Interfaces usable as the parent for the ODF networks: physical NICs and
 * bonds that are up, reported per node. Only interfaces present on every
 * target node are selectable. Interfaces in br-ex's uplink are offered for
 * VLANs only (validatePlan refuses an untagged network on them).
 */
export function interfaceChoices(nnsList: NodeNetworkStateLite[], targetNodes: string[]): InterfaceChoice[] {
  const byName = new Map<string, InterfaceChoice>();
  for (const nns of nnsList) {
    if (!targetNodes.includes(nns.metadata.name)) continue;
    const brEx = brExChain(nns);
    for (const i of nns.status?.currentState?.interfaces || []) {
      if (!i.name || !CANDIDATE_TYPES.has(i.type || '') || i.state !== 'up') continue;
      // NICs that are bond members are reached through the bond instead.
      if (i.type === 'ethernet' && i.controller && i.controller !== 'br-ex') continue;
      const c = byName.get(i.name) || { name: i.name, type: i.type as string, nodes: [], controller: i.controller, brExNodes: [] };
      c.nodes.push(nns.metadata.name);
      if (brEx.has(i.name)) c.brExNodes.push(nns.metadata.name);
      byName.set(i.name, c);
    }
  }
  return Array.from(byName.values())
    .filter((c) => targetNodes.every((n) => c.nodes.includes(n)))
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'bond' ? -1 : 1));
}

// ------------------------------------------------------ reserved ranges ----

export type ClusterSources = {
  /** config.openshift.io Network "cluster". */
  network?: { status?: { clusterNetwork?: Array<{ cidr?: string }>; serviceNetwork?: string[] } };
  /** config.openshift.io Infrastructure "cluster". */
  infrastructure?: { status?: { platformStatus?: Record<string, unknown> } };
  /** data["install-config"] of kube-system/cluster-config-v1. */
  installConfig?: string;
  nodes?: Array<{ metadata: { name: string }; status?: { addresses?: Array<{ type: string; address: string }> } }>;
  nnsList?: NodeNetworkStateLite[];
};

/** machineNetwork CIDRs from an install-config YAML (no YAML parser needed for this one list). */
export function installConfigMachineNetworks(yaml: string | undefined): string[] {
  const lines = (yaml || '').split('\n');
  const start = lines.findIndex((l) => /^\s*machineNetwork:\s*$/.test(l));
  if (start < 0) return [];
  const indent = lines[start].search(/\S/);
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (!l.trim()) continue;
    const at = l.search(/\S/);
    if (at < indent || (at === indent && !l.trim().startsWith('-'))) break;
    const m = l.match(/cidr:\s*["']?([\d.]+\/\d+)/);
    if (m) out.push(m[1]);
  }
  return out;
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []).filter((x) => typeof x === 'string');

/**
 * Everything the ODF networks must not overlap, read from the cluster. The
 * node shim adds a route for the whole public CIDR, so a CIDR that contains
 * a VIP, the gateway or a DNS server would capture that traffic on every node.
 */
export function reservedRanges(src: ClusterSources): ReservedRange[] {
  const out: ReservedRange[] = [];
  const add = (cidr: string | undefined, what: string) => {
    if (cidr && !out.some((r) => r.cidr === cidr)) out.push({ cidr, what });
  };
  const host = (ip: string | undefined, what: string) => parseIpv4(ip || '') !== undefined && add(`${(ip as string).trim()}/32`, what);

  (src.network?.status?.clusterNetwork || []).forEach((c) => add(c.cidr, 'the cluster network'));
  (src.network?.status?.serviceNetwork || []).forEach((c) => add(c, 'the service network'));
  installConfigMachineNetworks(src.installConfig).forEach((c) => add(c, 'the machine network'));
  for (const p of Object.values(src.infrastructure?.status?.platformStatus || {})) {
    if (!p || typeof p !== 'object') continue;
    const ps = p as Record<string, unknown>;
    asList(ps.machineNetworks).forEach((c) => add(c, 'the machine network'));
    [...asList(ps.apiServerInternalIPs), ...asList(ps.apiServerInternalIP)].forEach((ip) => host(ip, 'the API VIP'));
    [...asList(ps.ingressIPs), ...asList(ps.ingressIP)].forEach((ip) => host(ip, 'the ingress VIP'));
  }
  for (const n of src.nodes || []) {
    (n.status?.addresses || []).filter((a) => a.type === 'InternalIP').forEach((a) => host(a.address, `the IP of node ${n.metadata.name}`));
  }
  for (const nns of src.nnsList || []) {
    const node = nns.metadata.name;
    const cur = nns.status?.currentState;
    (cur?.routes?.running || [])
      .filter((r) => r.destination === '0.0.0.0/0')
      .forEach((r) => host(r['next-hop-address'], `the default gateway of ${node}`));
    (cur?.['dns-resolver']?.running?.server || []).forEach((ip) => host(ip, `a DNS server of ${node}`));
    // Subnets the node is already on (machine network and any other).
    for (const i of cur?.interfaces || []) {
      if (!i.name || i.name === SHIM_IFACE || i.name === 'lo' || i.ipv4?.enabled === false) continue;
      for (const a of i.ipv4?.address || []) {
        const ip = parseIpv4(a.ip || '');
        const prefix = a['prefix-length'];
        if (ip === undefined || prefix === undefined || prefix < 1 || prefix > 32) continue;
        const size = 2 ** (32 - prefix);
        add(formatCidr({ network: ip - (ip % size), prefix, size }), `the ${i.name} network on ${node}`);
      }
    }
  }
  return out;
}

// --------------------------------------------------------- new workers ----

/**
 * Shim policies for target nodes that have none yet (workers added after the
 * switch), copied from an existing policy of this tool with the next free shim
 * addresses in the lower half of the public CIDR. Nothing while the policy
 * list is still loading (`loaded` false): every node would look missing.
 */
export function missingShimPolicies(
  existing: K8sObject[],
  nodes: string[],
  loaded = true,
): { nodes: string[]; policies: K8sObject[]; shimIps: Record<string, string>; error?: string } {
  if (!loaded) return { nodes: [], policies: [], shimIps: {} };
  const missing = [...nodes].sort().filter((n) => !existing.some((p) => p.metadata.name === nncpName(n)));
  const empty = { nodes: missing, policies: [], shimIps: {} };
  if (missing.length === 0) return empty;
  const template = [...existing].sort((a, b) => a.metadata.name.localeCompare(b.metadata.name)).find(shimOf);
  const addr = template && shimOf(template)?.ipv4?.address?.[0];
  const ip = parseIpv4(addr?.ip || '');
  const prefix = addr?.['prefix-length'];
  if (!template || ip === undefined || !prefix) return { ...empty, error: 'No existing shim policy of this tool to copy from.' };
  const size = 2 ** (32 - prefix);
  // The missing nodes have no policy, so every existing shim IP stays reserved.
  const shimIps = shimAddresses({ network: ip - (ip % size), prefix, size }, missing, existing);
  if (missing.some((n) => !shimIps[n])) {
    return { ...empty, error: 'The lower half of the public CIDR has no free shim address left.' };
  }
  const policies: K8sObject[] = [];
  for (const node of missing) {
    const interfaces = policyInterfaces(template)
      .filter((i) => i.state !== 'absent')
      .map((i) => (i.name === SHIM_IFACE ? { ...i, ipv4: { enabled: true, dhcp: false, address: [{ ip: shimIps[node], 'prefix-length': prefix }] } } : i));
    policies.push({
      apiVersion: 'nmstate.io/v1',
      kind: 'NodeNetworkConfigurationPolicy',
      metadata: { name: nncpName(node), labels: toolLabels() },
      spec: { nodeSelector: { 'kubernetes.io/hostname': node }, desiredState: { interfaces } },
    });
  }
  return { nodes: missing, policies, shimIps };
}

/** Node names that need the shim: schedulable workers (the CSI node plugin runs there). */
export function targetNodes(
  nodes: Array<{ metadata: { name: string; labels?: Record<string, string> }; spec?: { unschedulable?: boolean } }>,
): string[] {
  return nodes
    .filter((n) => n.metadata.labels && 'node-role.kubernetes.io/worker' in n.metadata.labels && !n.spec?.unschedulable)
    .map((n) => n.metadata.name)
    .sort();
}

export function odfVersionSupported(csvName: string | undefined): boolean {
  const m = (csvName || '').match(/v(\d+)\.(\d+)\./);
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > MIN_ODF.major || (major === MIN_ODF.major && minor >= MIN_ODF.minor);
}

// ------------------------------------------------------ after the switch ----

/** True when the StorageCluster already points at this tool's public NAD. */
export function usesToolNetworks(network: { provider?: string; selectors?: Record<string, string> } | undefined): boolean {
  return network?.provider === 'multus' && network.selectors?.public === `${ODF_NAMESPACE}/${PUBLIC_NAD}`;
}

/**
 * While Rook rolls OSDs onto the new networks, OSDs on the old and new
 * networks cannot heartbeat each other and keep marking each other down. After
 * osd_max_markdown_count markdowns an OSD exits, but Rook's wrapper keeps the
 * container running, so the pod still looks Ready. Its log shows why.
 */
export function osdStoppedItself(log: string): boolean {
  return /osd_max_markdown_count|shutdown OSD via async signal/.test(log);
}

/** Ceph health checks that mean data is not fully available yet. */
const UNSETTLED_CHECKS = ['OSD_DOWN', 'OSD_HOST_DOWN', 'PG_AVAILABILITY'];

export function unsettledChecks(details: Record<string, { message?: string }> | undefined): string[] {
  return Object.entries(details || {})
    .filter(([k]) => UNSETTLED_CHECKS.includes(k))
    .map(([k, v]) => v.message || k);
}

/** Arguments for Rook's Multus validation tool (`rook multus validation run`). */
export function validationArgs(clusterNetwork: boolean, hostCheckOnly: boolean, serviceAccount: string): string[] {
  const args = [
    'multus', 'validation', 'run',
    `--namespace=${ODF_NAMESPACE}`,
    `--service-account=${serviceAccount}`,
    `--public-network=${ODF_NAMESPACE}/${PUBLIC_NAD}`,
  ];
  if (clusterNetwork) args.push(`--cluster-network=${ODF_NAMESPACE}/${CLUSTER_NAD}`);
  if (hostCheckOnly) args.push('--host-check-only');
  return args;
}
