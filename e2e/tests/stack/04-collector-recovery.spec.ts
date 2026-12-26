/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// Collectors get their targets back after a crash (plans/collector-crash-recovery.md,
// tests E1-E6 and E8; E7 is in 06-vnet-restart). The Targets service (the probler-orm pod) sends each collector the
// list of all its targets every 3 minutes (10 seconds in KIND: TARGETS_SYNC_INTERVAL),
// and these specs wait for the real lists.
// Run with `npm run test:stack`, alone: they stop collectors and probler-orm.

import { test, expect } from '../../fixtures/test';
import { Api } from '../../fixtures/api';
import { crashPod, processOf, replicasOf, scale, stopPod, waitPodGone } from '../../fixtures/kube';
import { TARGETS, TARGET_DOWN, TARGET_UP, setTargetState } from '../../fixtures/targets';
import {
    ADCON, COLLECTORS, SYNC_MS, collectorPods, expectAdconUntouched, expectUntouched, moreLists, resetCollectors, settled,
    stateOf, statesOf, targetsInState
} from '../../fixtures/collectors';

const MINUTE = 60_000;
const REPLICAS = 3;
const PODS = collectorPods(REPLICAS);
const ORM = 'probler-orm-0';
const TYPES = [1, 2]; // network devices, GPUs
const ONLINE = 1;
const OFFLINE = 2;

let replicasBefore = REPLICAS;
let adconBefore = '';

/** Start All / Stop All, exactly as the Targets page sends it. */
async function setAll(api: Api, state: number): Promise<void> {
    for (const actionType of TYPES) await api.post(TARGETS, { actionType, actionState: state });
}

interface NetworkDevice { id: string; equipmentinfo?: { deviceStatus?: number } }
interface GpuDevice { id: string; deviceInfo?: { deviceStatus?: number } }

/** The status of each device in the inventory, by ID. */
async function deviceStatuses(api: Api): Promise<Map<string, number>> {
    const net = await api.query<NetworkDevice>('/0/NCache', 'select * from NetworkDevice limit 500 page 0');
    const gpu = await api.query<GpuDevice>('/2/GCache', 'select * from GpuDevice limit 500 page 0');
    return new Map([...net.list.map((d) => [d.id, d.equipmentinfo?.deviceStatus ?? 0] as const),
        ...gpu.list.map((d) => [d.id, d.deviceInfo?.deviceStatus ?? 0] as const)]);
}

test.beforeAll(() => {
    replicasBefore = replicasOf(COLLECTORS);
    adconBefore = processOf(ADCON);
    scale(COLLECTORS, REPLICAS);
});

test.afterAll(async () => {
    test.setTimeout(10 * MINUTE);
    try {
        const api = await Api.login();
        await setAll(api, TARGET_UP);
        await api.dispose();
    } finally {
        await resetCollectors(replicasBefore);
    }
});

test('E1: every Up target is polled by exactly one collector, spread evenly', async ({ api }) => {
    test.setTimeout(12 * MINUTE);
    await settled(api, PODS);
});

test('E2: a crashed collector polls the same targets again, and the others do nothing', async ({ api }) => {
    test.setTimeout(20 * MINUTE);
    await settled(api, PODS);
    const [first, crashed, last] = statesOf(PODS);
    const targets = [...crashed.running.keys()].sort();

    await crashPod(PODS[1]);
    await expect.poll(() => [...stateOf(PODS[1]).running].filter(([, polled]) => polled).map(([id]) => id).sort(),
        { message: 'the restarted collector does not poll its targets', timeout: 4 * MINUTE, intervals: [3000] })
        .toEqual(targets);
    expect(stateOf(PODS[1]).starts.sort(), 'the restarted collector started a target twice').toEqual(targets);
    expectUntouched(PODS[0], first);
    expectUntouched(PODS[2], last);
});

test('E3: the same list again starts nothing', async ({ api }) => {
    test.setTimeout(25 * MINUTE);
    await settled(api, PODS);
    const before = statesOf(PODS);
    await moreLists(PODS, 3);
    PODS.forEach((pod, i) => expectUntouched(pod, before[i]));
});

test('E4: targets that are started without any collector are polled once the collectors are back', async ({ api }) => {
    test.setTimeout(20 * MINUTE);
    const orm = processOf(ORM);
    scale(COLLECTORS, 0);
    for (const pod of PODS) await waitPodGone(pod);
    await setAll(api, TARGET_UP);
    scale(COLLECTORS, REPLICAS);
    const ids = await settled(api, PODS);
    expect(statesOf(PODS).flatMap((s) => s.starts).sort(), 'a target was started more than once').toEqual([...ids].sort());
    expect(processOf(ORM), 'the Targets service restarted').toBe(orm);

    const up = await targetsInState(api, TARGET_UP);
    const addresses = up.map((t) => Object.values(Object.values(t.hosts)[0].configs)[0].addr!);
    await expect.poll(async () => {
        const statuses = await deviceStatuses(api);
        return addresses.filter((a) => statuses.get(a) !== ONLINE);
    }, { message: 'these devices are not up in the inventory', timeout: 5 * MINUTE, intervals: [3000] }).toEqual([]);
});

test('E5: a restart of the Targets service stops, releases and starts nothing', async ({ api }) => {
    test.setTimeout(20 * MINUTE);
    await settled(api, PODS);
    const before = statesOf(PODS);
    const ready = stopPod(ORM);
    await ready();
    await moreLists(PODS, 2);
    PODS.forEach((pod, i) => expectUntouched(pod, before[i]));
});

test('E6: a stopped target stays stopped, and so do all of them after Stop All', async ({ api }) => {
    test.setTimeout(45 * MINUTE);
    const ids = await settled(api, PODS);
    const one = (await targetsInState(api, TARGET_UP)).find((t) => t.inventoryType === 1)!;
    const address = Object.values(Object.values(one.hosts)[0].configs)[0].addr!;
    const running = () => statesOf(PODS).flatMap((s) => [...s.running.keys()]).sort();
    const others = ids.filter((id) => id !== one.targetId).sort();

    await setTargetState(api, one.targetId, TARGET_DOWN);
    await expect.poll(running, { message: 'the target was not stopped', timeout: MINUTE, intervals: [2000] }).toEqual(others);
    await expect.poll(async () => (await deviceStatuses(api)).get(address),
        { message: 'the stopped device is not down in the inventory', timeout: 2 * MINUTE, intervals: [3000] }).toBe(OFFLINE);
    await moreLists(PODS, 2);
    expect(running(), 'the lists started the stopped target again').toEqual(others);
    await setTargetState(api, one.targetId, TARGET_UP);
    await settled(api, PODS);

    await setAll(api, TARGET_DOWN);
    await expect.poll(running, { message: 'Stop All did not stop all targets', timeout: 2 * MINUTE, intervals: [2000] }).toEqual([]);
    // Without Up targets no lists are sent, so there is no event to wait for: let two intervals pass.
    const stoppedAt = Date.now();
    await expect.poll(() => Date.now() - stoppedAt > 2 * SYNC_MS + 30_000, { timeout: 2 * SYNC_MS + MINUTE, intervals: [5000] }).toBe(true);
    expect(running(), 'targets started again after Stop All').toEqual([]);
    await setAll(api, TARGET_UP);
    await settled(api, PODS);
});

test('E8: the Kubernetes targets of adcon were started once and never stopped', async () => {
    expectAdconUntouched(adconBefore);
});
