/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// The KIND cluster, for the stack specs: pod events (restart, crash, loss) on
// the deployed images. What chat-orm stored is read through the web API
// (chatstore.ts), never from the database.

import { execFileSync } from 'child_process';
import { expect } from '@playwright/test';

function run(cmd: string, args: string[], input?: string): string {
    return execFileSync(cmd, args, { encoding: 'utf8', input, timeout: 300_000, maxBuffer: 64 << 20 }).trim();
}

export function kubectl(args: string[], input?: string): string {
    return run('kubectl', ['--context', 'kind-probler', '-n', 'probler', ...args], input);
}

interface Pod { metadata: { uid: string }; spec: { nodeName: string }; status: { hostIP: string; containerStatuses?: { ready: boolean; restartCount: number; containerID: string }[] } }

function pod(name: string): Pod | null {
    const out = kubectl(['get', 'pod', name, '--ignore-not-found', '-o', 'json']);
    return out ? JSON.parse(out) : null;
}

async function waitReady(name: string, isNew: (p: Pod) => boolean): Promise<void> {
    await expect.poll(() => {
        const p = pod(name);
        return !!p && isNew(p) && !!p.status.containerStatuses?.[0]?.ready;
    }, { message: `${name} never became ready again`, timeout: 240_000, intervals: [2000] }).toBe(true);
}

/** Deletes the pod (SIGTERM, a graceful shutdown); returns once it has ended. */
export function stopPod(name: string): () => Promise<void> {
    const uid = pod(name)!.metadata.uid;
    kubectl(['delete', 'pod', name, '--wait=true']);
    return () => waitReady(name, (p) => p.metadata.uid !== uid);
}

/** Kills the pod's process (SIGKILL: nothing is flushed) and waits for its restart. */
export async function crashPod(name: string): Promise<void> {
    const before = pod(name)!;
    const status = before.status.containerStatuses![0];
    const node = before.spec.nodeName;
    const pid = run('docker', ['exec', node, 'crictl', 'inspect', '-o', 'go-template', '--template', '{{.info.pid}}',
        status.containerID.split('//')[1]]);
    expect(pid).toMatch(/^[1-9][0-9]*$/);
    run('docker', ['exec', node, 'kill', '-9', pid]);
    await waitReady(name, (p) => (p.status.containerStatuses?.[0]?.restartCount ?? 0) > status.restartCount);
}

export function scale(statefulSet: string, replicas: number): void {
    kubectl(['scale', `statefulset/${statefulSet}`, `--replicas=${replicas}`]);
    kubectl(['rollout', 'status', `statefulset/${statefulSet}`, '--timeout=240s']);
}

export function scaleChat(replicas: number): void {
    scale('probler-chat', replicas);
}

export function replicasOf(statefulSet: string): number {
    return Number(kubectl(['get', 'statefulset', statefulSet, '-o', 'jsonpath={.spec.replicas}']));
}

/** Identifies the running process of a pod: it changes when the pod is replaced or its container restarts. */
export function processOf(name: string): string {
    const p = pod(name);
    expect(p, `there is no pod ${name}`).toBeTruthy();
    return p!.status.containerStatuses?.[0]?.containerID ?? '';
}

export async function waitPodGone(name: string): Promise<void> {
    await expect.poll(() => pod(name) === null, { message: `${name} never ended`, timeout: 120_000, intervals: [1000] }).toBe(true);
}

/** Restarts these StatefulSets at the same time and waits until they are ready. */
export function restartAll(statefulSets: string[]): void {
    kubectl(['rollout', 'restart', ...statefulSets.map((s) => `statefulset/${s}`)]);
    for (const s of statefulSets) kubectl(['rollout', 'status', `statefulset/${s}`, '--timeout=240s']);
}

export function statefulSets(): string[] {
    return kubectl(['get', 'statefulsets', '-o', 'jsonpath={.items[*].metadata.name}']).split(' ');
}

/** Scales these StatefulSets at the same time and waits until they are done. */
export function scaleAll(replicas: Record<string, number>): void {
    for (const [name, n] of Object.entries(replicas)) kubectl(['scale', `statefulset/${name}`, `--replicas=${n}`]);
    for (const [name, n] of Object.entries(replicas)) {
        if (n > 0) kubectl(['rollout', 'status', `statefulset/${name}`, '--timeout=280s']);
        else kubectl(['wait', 'pod', '-l', `app=${name}`, '--for=delete', '--timeout=280s']);
    }
}

export interface VnetPod { name: string; ip: string }

/** The pods of a vnet StatefulSet (one on each node, on the node's own address), lowest IP first. */
export function vnetPods(statefulSet: string): VnetPod[] {
    const pods = JSON.parse(kubectl(['get', 'pods', '-l', `app=${statefulSet}`, '-o', 'json'])).items as (Pod & { metadata: { name: string } })[];
    // Compared as text, as the discovery does.
    return pods.map((p) => ({ name: p.metadata.name, ip: p.status.hostIP })).sort((a, b) => a.ip < b.ip ? -1 : 1);
}

/** The open connections between the vnets of different nodes, as "<from> -> <to>": one entry for each connection. */
export function vnetConnections(port: number): string[] {
    const nodes = JSON.parse(kubectl(['get', 'nodes', '-o', 'json'])).items as { metadata: { name: string }; status: { addresses: { type: string; address: string }[] } }[];
    const ips = new Map(nodes.map((n) => [n.metadata.name, n.status.addresses.find((a) => a.type === 'InternalIP')!.address]));
    const out: string[] = [];
    for (const [node, ip] of ips) {
        const lines = run('docker', ['exec', node, 'ss', '-tnH', 'state', 'established', `( dport = :${port} )`]);
        for (const line of lines.split('\n').filter(Boolean)) {
            const [from, to] = line.trim().split(/\s+/).slice(-2).map((a) => a.slice(0, a.lastIndexOf(':')));
            if (from === ip && to !== ip && [...ips.values()].includes(to)) out.push(`${from} -> ${to}`);
        }
    }
    return out.sort();
}
