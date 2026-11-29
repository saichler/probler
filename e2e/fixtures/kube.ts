/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// The KIND cluster, for the stack specs: pod events (restart, crash, loss) on
// the deployed images, and read-only checks of what chat-orm stored.

import { execFileSync } from 'child_process';
import { expect } from '@playwright/test';

const NODE = 'probler-control-plane';
const ORM = ['exec', '-i', 'probler-chat-orm-0', '-c', 'probler-chat-orm', '--'];

function run(cmd: string, args: string[], input?: string): string {
    return execFileSync(cmd, args, { encoding: 'utf8', input, timeout: 300_000, maxBuffer: 64 << 20 }).trim();
}

export function kubectl(args: string[], input?: string): string {
    return run('kubectl', ['--context', 'kind-probler', '-n', 'probler', ...args], input);
}

/** Runs a read-only query on the chat database; returns the rows, columns split by "|". */
export function sql(query: string): string[][] {
    const out = kubectl([...ORM, 'su', 'postgres', '-c', 'psql -d problerchat -qAt -v ON_ERROR_STOP=1'],
        `set default_transaction_read_only=on;\n${query};\n`);
    return out === '' ? [] : out.split('\n').map((line) => line.split('|'));
}

/** The stored members of a conversation: user -> saved read position. */
export function storedMembers(conversationId: string): Record<string, number> {
    const rows = sql(`select userid, coalesce(lastreadseq,0) from chatmember where parentkey like '%${uuid(conversationId)}%'`);
    expect(new Set(rows.map((r) => r[0])).size, 'a member is stored twice').toBe(rows.length);
    return Object.fromEntries(rows.map(([user, seq]) => [user, Number(seq)]));
}

export function storedLastSeq(conversationId: string): number {
    const rows = sql(`select coalesce(lastseq,0) from chatconversation where conversationid='${uuid(conversationId)}'`);
    return rows.length ? Number(rows[0][0]) : -1;
}

function uuid(id: string): string {
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    return id;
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

export function scaleChat(replicas: number): void {
    kubectl(['scale', 'statefulset/probler-chat', `--replicas=${replicas}`]);
    kubectl(['rollout', 'status', 'statefulset/probler-chat', '--timeout=240s']);
}

export async function waitPodGone(name: string): Promise<void> {
    await expect.poll(() => pod(name) === null, { message: `${name} never ended`, timeout: 120_000, intervals: [1000] }).toBe(true);
}
