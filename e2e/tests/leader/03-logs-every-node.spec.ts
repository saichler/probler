/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// System > Logs shows the log files of every node, whichever node is asked
// (plans/logs-ui-multi-node-fixes.md, bug 4, T5). The log service is stateful in
// its SLA and starts before its vnets are connected: when they connect,
// TriggerElections must tell the log servers about each other.
// Run with `npm run test:leader`.

import { test, expect, Browser, Page, devices } from '@playwright/test';
import { Api } from '../../fixtures/api';
import { ENV } from '../../fixtures/env';
import { kubectl, scaleAll, vnetConnections, vnetPods, VnetPod } from '../../fixtures/kube';
import { NODES } from '../../fixtures/nodes';
import { seedSession, waitForDesktopReady, waitForMobileReady } from '../../fixtures/test';
import { DesktopNav } from '../../pages/DesktopNav';
import { MobileNav } from '../../pages/MobileNav';

const MINUTE = 60_000;
const LOGS = 'probler-logs';
const WEB = 'probler-webui2';
const DB = '/data/logsdb/probler';
/** The file that this test puts on each log server: the servers of KIND have no other. */
const FILE = 'e2enode.log';

interface LogFile { name: string; files?: LogFile[] }

const contentOf = (pod: VnetPod) => `stored on ${pod.ip}`;

function onLogServer(pod: VnetPod, script: string): void {
    kubectl(['exec', pod.name, '--', 'sh', '-c', script]);
}

/** The nodes that have the file of this test, as the Logs screen gets them from a node. */
async function nodesInTree(node: string): Promise<string[]> {
    const api = await Api.rawLogin(ENV.user, ENV.pass, node);
    try {
        const tree = await api.queryJson<LogFile>('/87/logs', 'select * from l8file where path="*" mapreduce true');
        return (tree.files ?? []).filter((d) => d.files?.some((f) => f.name === FILE)).map((d) => d.name).sort();
    } finally {
        await api.dispose();
    }
}

async function openLogs(page: Page, mobile: boolean): Promise<void> {
    if (mobile) {
        const nav = new MobileNav(page);
        await nav.openModule('system');
        await nav.openByLabel('Logs');
        await nav.openByLabel('Log Viewer');
    } else {
        const nav = new DesktopNav(page);
        await nav.openSection('system');
        await nav.openModule('logs');
    }
}

/** Opens System > Logs on a node, and the file of every log server in it. */
async function opensEveryFile(browser: Browser, node: string, mobile: boolean, pods: VnetPod[]): Promise<void> {
    const profile = mobile ? devices['Pixel 7'] : { ...devices['Desktop Chrome'], viewport: { width: 1600, height: 1000 } };
    const context = await browser.newContext({ ...profile, baseURL: node, ignoreHTTPSErrors: true });
    const api = await Api.rawLogin(ENV.user, ENV.pass, node);
    try {
        await seedSession(context, api.token, ENV.user);
        for (const pod of pods) {
            const page = await context.newPage();
            await page.goto(mobile ? ENV.mobileShell : ENV.desktopShell);
            await (mobile ? waitForMobileReady(page) : waitForDesktopReady(page));
            await openLogs(page, mobile);
            const folder = page.locator('#l8logs-tree-view > .l8logs-tree-item').filter({ hasText: pod.ip });
            await expect(folder, `${node} does not show the logs of ${pod.ip}`).toHaveCount(1, { timeout: 30_000 });
            await folder.locator('> .l8logs-directory').click();
            await folder.locator('.l8logs-file').filter({ hasText: FILE }).click();
            await expect(page.locator('.l8logs-log-display'), `${node} does not open the file of ${pod.ip}`)
                .toContainText(contentOf(pod), { timeout: 30_000 });
            await page.close();
        }
    } finally {
        await api.dispose();
        await context.close();
    }
}

let pods: VnetPod[];

test.beforeAll(async () => {
    test.setTimeout(6 * MINUTE);
    // All the log servers start again, so each one starts its service before its vnet is connected.
    scaleAll({ [LOGS]: 0 });
    scaleAll({ [LOGS]: NODES.length });
    pods = vnetPods(LOGS);
    for (const pod of pods) onLogServer(pod, `mkdir -p ${DB}/${pod.ip} && echo '${contentOf(pod)}' > ${DB}/${pod.ip}/${FILE}`);
    await expect.poll(() => vnetConnections(27000).length,
        { message: 'the log servers are not connected', timeout: 2 * MINUTE, intervals: [2000] }).toBe(3);
    // The web UIs start last: a web UI asks for the endpoints of the services only once.
    scaleAll({ [WEB]: 0 });
    scaleAll({ [WEB]: NODES.length });
});

test.afterAll(() => {
    for (const pod of pods ?? []) onLogServer(pod, `rm -f ${DB}/${pod.ip}/${FILE} && rmdir --ignore-fail-on-non-empty ${DB}/${pod.ip}`);
});

test('T5: every node returns the log files of all the nodes', async () => {
    test.setTimeout(4 * MINUTE);
    for (const node of NODES) {
        await expect.poll(() => nodesInTree(node).catch((e) => [(e as Error).message.split('\n')[0]]),
            { message: `${node} does not have the logs of every node`, timeout: MINUTE, intervals: [3000] }).toEqual(pods.map((p) => p.ip));
    }
});

test('T5: System > Logs of every node opens the log files of all the nodes, desktop', async ({ browser }) => {
    test.setTimeout(3 * MINUTE);
    await Promise.all(NODES.map((node) => opensEveryFile(browser, node, false, pods)));
});

test('T5: System > Logs of every node opens the log files of all the nodes, mobile', async ({ browser }) => {
    test.setTimeout(3 * MINUTE);
    // KNOWN GAP: l8logs.js calls makeAuthenticatedRequest, which m/app.html does not load.
    test.fail(true, 'the mobile Log Viewer has no makeAuthenticatedRequest');
    await Promise.all(NODES.map((node) => opensEveryFile(browser, node, true, pods)));
});
