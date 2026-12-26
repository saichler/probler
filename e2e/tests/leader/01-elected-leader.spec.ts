/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// Every node sends to the same leader (plans/elected-leader-routing.md, L1-L4), on a
// cluster where each node has its own vnet, inventory services and web UI.
// Run with `npm run test:leader`.

import { test, expect } from '@playwright/test';
import { Api } from '../../fixtures/api';
import { crashPod, replicasOf, scaleAll, statefulSets } from '../../fixtures/kube';
import { INVENTORIES, NODES, devicesThrough, everyNodeShowsAll, expectedDevices } from '../../fixtures/nodes';
import { PRESENCE_ROUND, presenceIsRight } from '../../fixtures/presence';

const MINUTE = 60_000;
/** Time for the services to start and for the collectors to poll every device again. */
const FILL = 10 * MINUTE;
/** The order in which the vnets hear about the services differs per start, so L1 starts more than once. */
const STARTS = 3;
const WEB = 'probler-webui2';
/** Its services ChatStat and ChatGroup are in one service group, so they have one elected leader. */
const GROUPED = 'probler-chat-users';

let expected: Awaited<ReturnType<typeof expectedDevices>>;

test.beforeAll(async () => {
    for (const name of ['probler-vnet', 'probler-box', 'probler-gpu', 'probler-webui2', GROUPED]) {
        expect(replicasOf(name), `${name} does not run on every node: use NODES=3 k8s/kind-start.sh`).toBe(NODES.length);
    }
    const api = await Api.login();
    expected = await expectedDevices(api);
    await api.dispose();
});

test('L1: after everything starts at the same time, the UI of every node shows every device', async ({ browser }) => {
    test.setTimeout(STARTS * (FILL + 10 * MINUTE));
    const all = statefulSets();
    const replicas = new Map(all.map((name) => [name, replicasOf(name)]));
    const scale = (names: string[], n?: number) => scaleAll(Object.fromEntries(names.map((name) => [name, n ?? replicas.get(name)!])));
    for (let i = 1; i <= STARTS; i++) {
        await test.step(`start ${i}`, async () => {
            scale(all, 0);
            // The web UIs start last: a web UI asks for the endpoints of the services only once.
            scale(all.filter((name) => name !== WEB));
            scale([WEB]);
            await everyNodeShowsAll(browser, expected, FILL);
        });
    }
});

test('L2: every node returns the same full list of devices', async () => {
    test.setTimeout(3 * MINUTE);
    const lists = await Promise.all(NODES.map(devicesThrough));
    for (const inventory of INVENTORIES) {
        const [first, ...others] = lists.map((l) => l[inventory.name]);
        expect(first, `${inventory.name} of ${NODES[0]}`).toEqual(expect.arrayContaining(expected.get(inventory)!));
        others.forEach((list, i) => expect(list, `${inventory.name} of ${NODES[i + 1]}`).toEqual(first));
    }
});

for (const name of ['probler-box', 'probler-gpu']) {
    test(`L3: after each ${name} pod crashes, so also the leader, the UI of every node shows every device again`, async ({ browser }) => {
        test.setTimeout(NODES.length * (FILL + MINUTE));
        for (let i = 0; i < NODES.length; i++) {
            await test.step(`crash ${name}-${i}`, async () => {
                await crashPod(`${name}-${i}`);
                await everyNodeShowsAll(browser, expected, FILL);
            });
        }
    });
}

// Users report their presence to the leader of ChatStat, and the leader elected by the group sets a user it no
// longer hears from to offline. Both only work together when every vnet sends to the elected leader.
test('L4: the leader of a service group is the leader of its services: the chat shows who is online', async ({ browser }) => {
    test.setTimeout(2 * PRESENCE_ROUND + NODES.length * 5 * MINUTE);
    await test.step('first leader', () => presenceIsRight(browser, NODES[0]));
    await test.step(`crash every ${GROUPED}, so also the leader`, async () => {
        for (let i = 0; i < NODES.length; i++) await crashPod(`${GROUPED}-${i}`);
        await presenceIsRight(browser, NODES[1]);
    });
});
