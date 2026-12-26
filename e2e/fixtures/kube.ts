/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// The KIND cluster, for the stack specs: pod events (restart, crash, loss) on
// the deployed images. What chat-orm stored is read through the web API
// (chatstore.ts), never from the database.

import { execFileSync } from 'child_process';
import { expect } from '@playwright/test';

const NODE = 'probler-control-plane';

function run(cmd: string, args: string[], input?: string): string {
    return execFileSync(cmd, args, { encoding: 'utf8', input, timeout: 300_000, maxBuffer: 64 << 20 }).trim();
}

export function kubectl(args: string[], input?: string): string {
    return run('kubectl', ['--context', 'kind-probler', '-n', 'probler', ...args], input);
}

interface Pod { metadata: { uid: string }; status: { containerStatuses?: { ready: boolean; restartCount: number; containerID: string }[] } }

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
    const status = pod(name)!.status.containerStatuses![0];
    const pid = run('docker', ['exec', NODE, 'crictl', 'inspect', '-o', 'go-template', '--template', '{{.info.pid}}',
        status.containerID.split('//')[1]]);
    expect(pid).toMatch(/^[1-9][0-9]*$/);
    run('docker', ['exec', NODE, 'kill', '-9', pid]);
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
