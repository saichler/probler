/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// E7 of plans/collector-crash-recovery.md: the vnet restarts, so every collector
// reconnects with the same UUID. It has its own file, and runs last, because all
// services must restart after it (see the known bug below).

import { test, expect } from '../../fixtures/test';
import { Api } from '../../fixtures/api';
import { processOf, replicasOf, restartAll, scale, statefulSets, stopPod } from '../../fixtures/kube';
import { TARGETS } from '../../fixtures/targets';
import {
    ADCON, COLLECTORS, SYNC_MS, collectorPods, expectAdconUntouched, expectUntouched, moreLists, problems, resetCollectors,
    settled, statesOf
} from '../../fixtures/collectors';

const MINUTE = 60_000;
const REPLICAS = 3;
const PODS = collectorPods(REPLICAS);
const VNET = 'probler-vnet-0';
const KEEP = ['probler-vnet', 'probler-logs']; // the two vnets

let replicasBefore = REPLICAS;

interface Health { replica?: string; services?: { serviceToAreas?: Record<string, { areas?: Record<string, boolean> }> } }

test.beforeAll(() => {
    replicasBefore = replicasOf(COLLECTORS);
    scale(COLLECTORS, REPLICAS);
});

test.afterAll(async () => {
    test.setTimeout(15 * MINUTE);
    restartAll(statefulSets().filter((s) => !KEEP.includes(s)));
    await resetCollectors(replicasBefore);
});

test('E7: after the vnet restarts, the collectors are back and still poll every target once', async ({ api }) => {
    test.setTimeout(30 * MINUTE);
    const adcon = processOf(ADCON);
    const ids = await settled(api, PODS);
    const before = statesOf(PODS);

    const ready = stopPod(VNET);
    await ready();
    await expect.poll(async () => {
        const health = await api.query<Health>('/0/Health', 'select * from L8Health limit 500 page 0').catch(() => null);
        return (health?.list ?? []).filter((h) => h.services?.serviceToAreas?.Coll?.areas?.['0']).map((h) => h.replica).sort();
    }, { message: 'the collectors are not back in health with their replica numbers', timeout: 5 * MINUTE, intervals: [3000] })
        .toEqual(PODS.map((_, i) => String(i)));

    await moreLists(PODS, Math.max(4, Math.ceil((2 * MINUTE) / SYNC_MS)));
    expect(problems(statesOf(PODS), ids)).toEqual([]);
    PODS.forEach((pod, i) => expectUntouched(pod, before[i]));
    expectAdconUntouched(adcon);
});

test('after the vnet restarts, the web API reaches the services again', async () => {
    // KNOWN UPSTREAM BUG (l8services ServiceActivate publishService): a service is
    // announced to the vnet once, when it is activated, and not again after a
    // reconnect. A restarted vnet knows no service, so requests by service name
    // (the web API, collector -> parser) fail until each service restarts.
    test.fail(true, 'services are not announced again after a reconnect');
    const api = await Api.rawLogin();
    try { await api.query(TARGETS, 'select * from L8PTarget limit 10 page 0'); } finally { await api.dispose(); }
});
