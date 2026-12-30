/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// A vnet that restarted is connected to the vnets of the other nodes again
// (plans/logs-ui-multi-node-fixes.md, bug 3, T2). Of two vnets the one with the
// higher IP connects, so the vnet with the lowest IP depends on all the others.
// Run with `npm run test:leader`.

import { test, expect } from '@playwright/test';
import { crashPod, vnetConnections, vnetPods } from '../../fixtures/kube';
import { NODES } from '../../fixtures/nodes';

const MINUTE = 60_000;
/** The vnets announce themselves once a minute: enough time for each of them to do it. */
const RECONNECT = 2 * MINUTE;
/** Several announcements: none of them may add a connection. */
const STABLE = 3 * MINUTE;

for (const [name, port] of [['probler-logs', 27000], ['probler-vnet', 26000]] as const) {
    test(`T2: after the ${name} with the lowest IP crashes, there is one connection per pair of vnets`, async () => {
        test.setTimeout(RECONNECT + STABLE + 5 * MINUTE);
        const pods = vnetPods(name);
        expect(pods.length, `${name} does not run on every node: use NODES=3 k8s/kind-start.sh`).toBe(NODES.length);
        // Each vnet connects once to every vnet with a lower IP.
        const onePerPair = pods.flatMap((from, i) => pods.slice(0, i).map((to) => `${from.ip} -> ${to.ip}`)).sort();
        expect(vnetConnections(port), 'the vnets are not connected before the crash').toEqual(onePerPair);

        await crashPod(pods[0].name);
        await expect.poll(() => vnetConnections(port),
            { message: `${pods[0].name} (${pods[0].ip}) is not connected again`, timeout: RECONNECT, intervals: [2000] }).toEqual(onePerPair);

        const end = Date.now() + STABLE;
        await expect.poll(() => {
            expect(vnetConnections(port), 'the connections changed').toEqual(onePerPair);
            return Date.now() >= end;
        }, { timeout: STABLE + MINUTE, intervals: [5000] }).toBe(true);
    });
}
