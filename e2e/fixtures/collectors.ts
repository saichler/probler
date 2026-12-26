/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// Which collector polls which target, read from the [COLLECTOR-*] lines that
// l8collector prints (plans/collector-crash-recovery.md):
//   LIST targets=N             a list of the Targets service arrived
//   START target=T host=H      polling started
//   POLLED target=T host=H     the first answer of the device since START
//   STOP target=T host=H reason=down|released

import { expect } from '@playwright/test';
import { Api } from './api';
import { kubectl, processOf, scale, stopPod } from './kube';
import { TARGETS } from './targets';

export const COLLECTORS = 'probler-collector';
export const ADCON = 'l8collector-admission-0';
/** The interval at which the Targets service sends the lists, as deployed. */
export const SYNC_MS = syncInterval();
/** Extra time for a restart: of the pods, the database and the start delay of the Targets service. */
const RESTART_MS = 180_000;

function syncInterval(): number {
    const value = kubectl(['get', 'statefulset', 'probler-orm', '-o',
        `jsonpath={.spec.template.spec.containers[0].env[?(@.name=="TARGETS_SYNC_INTERVAL")].value}`]);
    if (value === '') return 180_000; // the default of the service
    const m = /^([1-9][0-9]*)(s|m)$/.exec(value);
    if (!m) throw new Error(`TARGETS_SYNC_INTERVAL=${value}: expected seconds or minutes, such as 10s`);
    return Number(m[1]) * (m[2] === 'm' ? 60_000 : 1000);
}

const K8S_LINKS = 'K8sC'; // polled by adcon, not by the collectors
const POLL = [3000];

export interface CollectorState {
    lists: number;
    starts: string[];             // the target of each START
    stops: string[];              // "target reason" of each STOP
    running: Map<string, boolean>; // target -> did its device answer since the start
}

export interface UpTarget { targetId: string; linksId: string; inventoryType: number; state: number;
    hosts: Record<string, { configs: Record<string, { addr?: string }> }> }

export function collectorPods(replicas: number): string[] {
    return Array.from({ length: replicas }, (_, i) => `${COLLECTORS}-${i}`);
}

/** What the running process of the pod did since it started. */
export function stateOf(pod: string): CollectorState {
    const state: CollectorState = { lists: 0, starts: [], stops: [], running: new Map() };
    const hosts = new Map<string, string>(); // "target host" -> target, of the running ones
    for (const line of kubectl(['logs', pod, '-c', pod === ADCON ? 'admission' : COLLECTORS]).split('\n')) {
        const m = /\[COLLECTOR-(LIST|START|POLLED|STOP)\] (.*)/.exec(line);
        if (!m) continue;
        const f = Object.fromEntries(m[2].split(' ').map((kv) => kv.split('=')));
        if (m[1] === 'LIST') { state.lists++; continue; }
        const key = `${f.target} ${f.host}`;
        if (m[1] === 'START') {
            expect(hosts.has(key), `${pod} started ${key} while it was running`).toBe(false);
            hosts.set(key, f.target);
            state.starts.push(f.target);
            state.running.set(f.target, false);
        } else if (m[1] === 'POLLED') {
            if (hosts.has(key)) state.running.set(f.target, true);
        } else {
            hosts.delete(key);
            state.stops.push(`${f.target} ${f.reason}`);
            if (![...hosts.values()].includes(f.target)) state.running.delete(f.target);
        }
    }
    return state;
}

export function statesOf(pods: string[]): CollectorState[] {
    return pods.map(stateOf);
}

let readSeq = 0;
/** The targets of the collectors with this state. The limit varies: see findTarget in 11-inventory-targets. */
export async function targetsInState(api: Api, state: number): Promise<UpTarget[]> {
    const limit = 400 + (readSeq++ % 97);
    const { list } = await api.query<UpTarget>(TARGETS, `select * from L8PTarget where state=${state} limit ${limit} page 0`);
    expect(list.length, 'more targets than one page').toBeLessThan(limit);
    return list.filter((t) => t.linksId !== K8S_LINKS);
}

/** What is wrong with the way the collectors poll these targets; empty when every one is polled by exactly one, evenly. */
export function problems(states: CollectorState[], targets: string[]): string[] {
    const out: string[] = [];
    for (const id of targets) {
        const by = states.flatMap((s, i) => (s.running.has(id) ? [i] : []));
        if (by.length !== 1) out.push(`${id} is started by [${by}]`);
        else if (!states[by[0]].running.get(id)) out.push(`${id} was never polled by ${by[0]}`);
    }
    states.forEach((s, i) => {
        for (const id of s.running.keys()) if (!targets.includes(id)) out.push(`${i} polls ${id}, which is not Up`);
    });
    const sizes = states.map((s) => s.running.size);
    if (Math.max(...sizes) - Math.min(...sizes) > 1) out.push(`uneven: ${sizes}`);
    return out;
}

/** Waits until every Up target is polled by exactly one collector, spread evenly. Returns the targets. */
export async function settled(api: Api, pods: string[], timeout = 3 * SYNC_MS + RESTART_MS): Promise<string[]> {
    const ids = (await targetsInState(api, 2)).map((t) => t.targetId);
    expect(ids.length, 'too few Up targets to test with').toBeGreaterThan(pods.length * 3);
    await expect.poll(() => problems(statesOf(pods), ids),
        { message: 'not every Up target is polled by exactly one collector', timeout, intervals: POLL }).toEqual([]);
    return ids;
}

/** Waits until each pod got n more lists. */
export async function moreLists(pods: string[], n: number): Promise<void> {
    const before = statesOf(pods).map((s) => s.lists);
    await expect.poll(() => Math.min(...statesOf(pods).map((s, i) => s.lists - before[i])),
        { message: `the collectors did not get ${n} more lists`, timeout: (n + 1) * SYNC_MS + RESTART_MS, intervals: POLL })
        .toBeGreaterThanOrEqual(n);
}

/** Asserts that a collector started and stopped nothing since `before`. */
export function expectUntouched(pod: string, before: CollectorState): void {
    const now = stateOf(pod);
    expect(now.starts, `${pod} started targets`).toEqual(before.starts);
    expect(now.stops, `${pod} stopped targets`).toEqual(before.stops);
}

/** The targets that some collector polls and whose device answered, sorted. */
export function polledTargets(pods: string[]): string[] {
    return statesOf(pods).flatMap((s) => [...s.running].filter(([, polled]) => polled).map(([id]) => id)).sort();
}

/**
 * adcon starts its own targets, one for each Kubernetes resource type. They are
 * not in the Targets database, so it gets no lists. `process` is its processOf
 * from before the tests: a restart would hide what its earlier log shows.
 */
export function expectAdconUntouched(process: string): void {
    expect(processOf(ADCON), 'adcon restarted during the tests').toBe(process);
    const adcon = stateOf(ADCON);
    expect(adcon.starts.length, 'adcon polls nothing').toBeGreaterThan(0);
    expect(adcon.starts, 'adcon started a target again').toEqual([...new Set(adcon.starts)]);
    expect(adcon.stops, 'adcon stopped a target').toEqual([]);
}

/**
 * Back to `replicas` collectors that poll all targets. A collector that is down
 * keeps its targets, so after scaling down the Targets service must restart to
 * give them to the collectors that are left.
 */
export async function resetCollectors(replicas: number): Promise<void> {
    scale(COLLECTORS, replicas);
    const ready = stopPod('probler-orm-0');
    await ready();
    const api = await Api.login();
    try { await settled(api, collectorPods(replicas)); } finally { await api.dispose(); }
}
