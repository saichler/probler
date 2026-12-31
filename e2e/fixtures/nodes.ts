/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// The web UI of every node of the 3-node KIND cluster (kindctl start probler 3 0 --port 2443),
// and what each of them shows of the inventory.

import { Browser, Page, devices, expect } from '@playwright/test';
import { Api } from './api';
import { ENV } from './env';
import { seedSession, waitForDesktopReady, waitForMobileReady } from './test';
import { targetsInState } from './collectors';
import { TARGET_UP } from './targets';
import { DesktopNav } from '../pages/DesktopNav';
import { DesktopTable } from '../pages/DesktopTable';
import { MobileNav, MobileTable } from '../pages/MobileNav';

/** The web UI of each node: kindctl maps them to consecutive ports. */
export const NODES = ['https://localhost:2443', 'https://localhost:2444', 'https://localhost:2445'];

interface Inventory {
    type: number;                // the inventory type of its targets
    name: string; endpoint: string; model: string;
    section: string; table: string;                   // desktop
    module: string; subModule: string; service: string; // mobile
}

export const INVENTORIES: Inventory[] = [
    { type: 1, name: 'Network Devices', endpoint: '/0/NCache', model: 'NetworkDevice',
      section: 'network', table: '#network-devices-table',
      module: 'network', subModule: 'Network Devices', service: 'Network Devices' },
    { type: 2, name: 'GPUs', endpoint: '/2/GCache', model: 'GpuDevice',
      section: 'gpus', table: '#gpu-table',
      module: 'gpus', subModule: 'GPU Devices', service: 'GPU Devices' }
];

/** The addresses of the devices that must be in each inventory: those of its Up targets. */
export async function expectedDevices(api: Api): Promise<Map<Inventory, string[]>> {
    const up = await targetsInState(api, TARGET_UP);
    const out = new Map<Inventory, string[]>();
    for (const inventory of INVENTORIES) {
        const addresses = up.filter((t) => t.inventoryType === inventory.type)
            .map((t) => Object.values(Object.values(t.hosts)[0].configs)[0].addr!);
        expect(addresses.length, `no Up targets for ${inventory.name}`).toBeGreaterThan(1);
        out.set(inventory, addresses.sort());
    }
    return out;
}

/** The text of all the pages of a table. */
async function allPages(text: () => Promise<string[]>, next: () => Promise<boolean>): Promise<string> {
    let all = '';
    do all += (await text()).join('\n') + '\n'; while (await next());
    return all;
}

async function desktopText(page: Page, inventory: Inventory): Promise<string> {
    await new DesktopNav(page).openSection(inventory.section);
    const table = new DesktopTable(page, inventory.table);
    if (await table.waitForResolved() === 'empty') return '';
    const button = table.root.locator('.l8-page-btn[data-action="next"]');
    return allPages(() => table.rows().allInnerTexts(), async () => {
        if (!(await button.count()) || await button.isDisabled()) return false;
        return table.rerender(() => button.click());
    });
}

async function mobileText(page: Page, inventory: Inventory): Promise<string> {
    const nav = new MobileNav(page);
    await nav.goHome();
    await nav.openService(inventory.module, inventory.subModule, inventory.service, inventory.model);
    const table = new MobileTable(page);
    if (await table.waitForResolved() !== 'cards') return '';
    const button = table.pagination().locator('[data-action="next"]');
    return allPages(() => table.cards().allInnerTexts(), async () => {
        if (!(await button.count()) || await button.isDisabled()) return false;
        return table.rerender(() => button.click());
    });
}

function missing(text: string, addresses: string[]): string[] {
    return addresses.filter((a) => !new RegExp(`(^|[^0-9.])${a.replace(/\./g, '\\.')}([^0-9.]|$)`, 'm').test(text));
}

/** The devices that the UI of a node does not show, on desktop and mobile. Empty when it shows every one. */
async function missingInUi(browser: Browser, node: string, expected: Map<Inventory, string[]>): Promise<string[]> {
    const out: string[] = [];
    const api = await Api.login(ENV.user, ENV.pass, node);
    try {
        for (const mobile of [false, true]) {
            const profile = mobile ? devices['Pixel 7'] : { ...devices['Desktop Chrome'], viewport: { width: 1600, height: 1000 } };
            const context = await browser.newContext({ ...profile, baseURL: node, ignoreHTTPSErrors: true });
            try {
                await seedSession(context, api.token, ENV.user);
                const page = await context.newPage();
                await page.goto(mobile ? ENV.mobileShell : ENV.desktopShell);
                await (mobile ? waitForMobileReady(page) : waitForDesktopReady(page));
                for (const [inventory, addresses] of expected) {
                    const text = await (mobile ? mobileText(page, inventory) : desktopText(page, inventory));
                    const gone = missing(text, addresses);
                    if (gone.length > 0) {
                        out.push(`${node} ${mobile ? 'mobile' : 'desktop'} ${inventory.name}: ` +
                            `${gone.length} of ${addresses.length} missing: ${gone.join(' ')}`);
                    }
                }
            } finally {
                await context.close();
            }
        }
    } finally {
        await api.dispose();
    }
    return out;
}

/**
 * Waits until the UI of every node shows every device, on desktop and mobile,
 * twice in a row: a leader that is about to change can still have them all once.
 */
export async function everyNodeShowsAll(browser: Browser, expected: Map<Inventory, string[]>, timeout: number): Promise<void> {
    let complete = 0;
    let last: string[] = [];
    await expect.poll(async () => {
        last = (await Promise.all(NODES.map((node) =>
            missingInUi(browser, node, expected).catch((e) => [`${node}: ${(e as Error).message.split('\n')[0]}`])))).flat();
        complete = last.length === 0 ? complete + 1 : 0;
        return complete >= 2 ? [] : last.length > 0 ? last : ['complete once, checking again'];
    }, { message: 'the UI of a node does not show every device', timeout, intervals: [5000] }).toEqual([]);
}

/** The IDs of the devices that a node returns, for each inventory. */
export async function devicesThrough(node: string): Promise<Record<string, string[]>> {
    const api = await Api.login(ENV.user, ENV.pass, node);
    try {
        const out: Record<string, string[]> = {};
        for (const inventory of INVENTORIES) {
            const { list } = await api.query<{ id: string }>(inventory.endpoint, `select * from ${inventory.model} limit 500 page 0`);
            out[inventory.name] = list.map((d) => d.id).sort();
        }
        return out;
    } finally {
        await api.dispose();
    }
}
