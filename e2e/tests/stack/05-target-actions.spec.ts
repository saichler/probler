/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// Starting and stopping targets on the desktop Targets page reaches the
// collectors: the row toggle, Stop All and Start All. The collectors' own log
// lines show what they poll (fixtures/collectors.ts). A stack spec, because
// Stop All takes the devices away from every other spec.

import { test, expect, assertNoPageErrors } from '../../fixtures/test';
import { Page } from '@playwright/test';
import { DesktopNav } from '../../pages/DesktopNav';
import { replicasOf } from '../../fixtures/kube';
import { TARGETS, TARGET_UP, targetOfIp } from '../../fixtures/targets';
import { COLLECTORS, collectorPods, polledTargets, targetsInState } from '../../fixtures/collectors';

const NETWORK = 1;
const START = { timeout: 90_000, intervals: [2000] }; // the sync waits 5s for more requests
const pods = () => collectorPods(replicasOf(COLLECTORS));

async function bulk(app: Page, button: string): Promise<void> {
    await app.frameLocator('#targets-iframe').locator(button).click();
    const confirm = app.locator('.confirm-actions .confirm-btn:not(.confirm-btn-cancel)');
    await expect(confirm).toBeVisible();
    await confirm.click();
}

test.afterEach(async ({ api, consoleErrors }) => {
    await api.post(TARGETS, { actionType: NETWORK, actionState: TARGET_UP });
    assertNoPageErrors(consoleErrors);
});

test('the row toggle, Stop All and Start All stop and start the polling', async ({ app, api }) => {
    test.setTimeout(8 * 60_000);
    const network = (await targetsInState(api, TARGET_UP)).filter((t) => t.inventoryType === NETWORK).map((t) => t.targetId).sort();
    const { targetId } = await targetOfIp(api, '10.20.30.1');
    const polled = () => polledTargets(pods()).filter((id) => network.includes(id));
    expect(network).toContain(targetId);
    await expect.poll(polled, START).toEqual(network);

    await new DesktopNav(app).openSection('inventory');
    const f = app.frameLocator('#targets-iframe');
    const row = f.locator('#targets-table-container tbody tr').filter({ hasText: targetId }).first();
    const filter = f.locator('#targets-table-container .l8-filter-input[data-column="targetId"]');
    await filter.fill(targetId);
    await expect(row).toBeVisible({ timeout: 20_000 });

    await row.locator('.l8-btn-toggle').click();
    await expect.poll(polled, { message: 'the toggle did not stop the target', ...START })
        .toEqual(network.filter((id) => id !== targetId));
    await row.locator('.l8-btn-toggle').click();
    await expect.poll(polled, { message: 'the toggle did not start the target', ...START }).toEqual(network);

    await bulk(app, '#stop-all-btn');
    await expect.poll(polled, { message: 'Stop All did not stop the targets', ...START }).toEqual([]);
    await bulk(app, '#start-all-btn');
    await expect.poll(polled, { message: 'Start All did not start the targets', ...START }).toEqual(network);
});
