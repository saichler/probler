/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// Mobile parity of 05-target-actions.spec.ts. The mobile Targets page has no
// toggle, Start All or Stop All: a target is stopped and started with the State
// field of its edit form.

import { test, expect, assertNoPageErrors } from '../../fixtures/test';
import { MobileNav, MobileTable } from '../../pages/MobileNav';
import { replicasOf } from '../../fixtures/kube';
import { TARGET_DOWN, TARGET_UP, setTargetState } from '../../fixtures/targets';
import { COLLECTORS, collectorPods, polledTargets } from '../../fixtures/collectors';

const START = { timeout: 90_000, intervals: [2000] };

test('the State field of the edit form stops and starts the polling', async ({ mobile, api, consoleErrors }) => {
    test.setTimeout(5 * 60_000);
    const polled = () => polledTargets(collectorPods(replicasOf(COLLECTORS)));
    const nav = new MobileNav(mobile);
    const table = new MobileTable(mobile);
    await nav.waitForHome();
    await nav.openService('inventory', 'Targets', 'Targets', 'L8PTarget');
    expect(await table.waitForResolved()).toBe('cards');
    const edit = mobile.locator('.mobile-edit-table-action-btn.edit').first();
    const id = (await edit.getAttribute('data-id'))!;
    await expect.poll(polled, START).toContain(id);

    const setState = async (state: number) => {
        await mobile.locator(`.mobile-edit-table-action-btn.edit[data-id="${id}"]`).click();
        await mobile.locator('#m-target-state').selectOption(String(state));
        await table.rerender(() => mobile.locator('.mobile-popup-overlay.open .mobile-popup-btn-save').click());
    };
    try {
        await setState(TARGET_DOWN);
        await expect.poll(polled, { message: 'the target was not stopped', ...START }).not.toContain(id);
        await setState(TARGET_UP);
        await expect.poll(polled, { message: 'the target was not started', ...START }).toContain(id);
    } finally {
        await setTargetState(api, id, TARGET_UP);
    }
    assertNoPageErrors(consoleErrors);
});
