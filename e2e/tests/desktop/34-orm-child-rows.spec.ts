/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
// l8orm child rows (Targets: target -> hosts -> configs). A read by ID, a paged
// read and a filtered list must all return each record with all of its own
// children, at every level, and none of another record's. A PUT replaces the
// whole record, so the children that are not in it are deleted.

import { randomInt, randomUUID } from 'crypto';
import { test, expect } from '../../fixtures/test';
import { Api, safeCleanup } from '../../fixtures/api';
import { TARGETS, TARGET_DOWN } from '../../fixtures/targets';

interface Config { protocol?: number; addr?: string; port?: number; credId?: string; timeout?: string }
interface Host { hostId: string; configs: Record<string, Config> }
interface Target { targetId: string; linksId: string; state: number; inventoryType: number; hosts: Record<string, Host> }

// The Targets service never releases an address, so each run needs new ones.
// They are from the range reserved for benchmarks (198.18.0.0/15), and the
// targets are down: nothing is polled.
const used = new Set<string>();
function newAddr(): string {
    for (;;) {
        const addr = `198.${randomInt(18, 20)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;
        if (!used.has(addr)) {
            used.add(addr);
            return addr;
        }
    }
}

/** A target with hosts h1..hN, each with the configs "1" and "2". */
function target(hosts: number): Target {
    const list: Record<string, Host> = {};
    for (let h = 1; h <= hosts; h++) {
        const addr = newAddr();
        const config = (protocol: number, port: number): Config => ({ protocol, addr, port, credId: 'sim', timeout: '60' });
        list[`h${h}`] = { hostId: `h${h}`, configs: { '1': config(1, 22), '2': config(2, 161) } };
    }
    return { targetId: randomUUID(), linksId: 'NetDev', state: TARGET_DOWN, inventoryType: 1, hosts: list };
}

/** Every host and every "host/config=addr:port" of a target, to compare whole subtrees. */
function children(t?: Partial<Target>): string[] {
    return Object.entries(t?.hosts || {}).flatMap(([h, host]) => [h, ...Object.entries(host.configs || {})
        .map(([c, conf]) => `${h}/${c}=${conf.addr}:${conf.port}`)]).sort();
}

/** The stored target must be exactly t: it exists, with t's children and no others. */
async function expectStored(api: Api, t: Target, what: string, paging = ''): Promise<void> {
    await expect.poll(async () => {
        const list = (await api.query<Target>(TARGETS, `select * from L8PTarget where targetId=${t.targetId}${paging}`)).list;
        return list.map((found) => ({ id: found.targetId, children: children(found) }));
    }, { message: what, timeout: 30_000 }).toEqual([{ id: t.targetId, children: children(t) }]);
}

async function cleanup(api: Api, targets: Target[]): Promise<void> {
    for (const t of targets) {
        await safeCleanup(`target ${t.targetId}`, () => api.deleteById(TARGETS, 'L8PTarget', 'targetId', t.targetId));
    }
}

test('records are read with all of their own children and no others', async ({ api }) => {
    const want = [1, 2, 3].map((hosts) => target(hosts));
    try {
        for (const t of want) await api.post(TARGETS, t);
        for (const t of want) {
            expect(children(t).length).toBe(Object.keys(t.hosts).length * 3);
            for (const paging of ['', ' limit 5 page 0']) {
                await expectStored(api, t, `${t.targetId} read by id${paging}`, paging);
            }
        }
        for (const paging of ['', ' limit 10 page 0']) {
            const list = (await api.query<Target>(TARGETS,
                `select * from L8PTarget where targetId=${want[0].targetId} or targetId=${want[2].targetId}${paging}`)).list;
            expect(list.map((t) => t.targetId).sort()).toEqual([want[0].targetId, want[2].targetId].sort());
            for (const t of list) {
                expect(children(t), `${t.targetId} in a list${paging}`)
                    .toEqual(children(want.find((x) => x.targetId === t.targetId)));
            }
        }
        const none = await api.query<Target>(TARGETS, `select * from L8PTarget where targetId=${randomUUID()}`);
        expect(none.list).toEqual([]);
    } finally {
        await cleanup(api, want);
    }
});

test('a PUT replaces the whole record, with its children at every level', async ({ api }) => {
    const original = target(3);
    const other = target(2);
    try {
        await api.post(TARGETS, original);
        await api.post(TARGETS, other);
        await expectStored(api, original, 'the target was not stored');
        await expectStored(api, other, 'the other target was not stored');

        const fewer = structuredClone(original);
        delete fewer.hosts.h3;
        delete fewer.hosts.h1.configs['2'];
        await api.put(TARGETS, fewer);
        await expectStored(api, fewer, 'a host and a config that are not in the PUT are still stored');

        // h3 comes back with one config: its old second one must not.
        const back = structuredClone(fewer);
        back.hosts.h3 = { hostId: 'h3', configs: { '1': original.hosts.h3.configs['1'] } };
        await api.put(TARGETS, back);
        await expectStored(api, back, 'a config of the deleted host was still stored');

        const empty: Target = { ...back, hosts: {} };
        await api.put(TARGETS, empty);
        await expectStored(api, empty, 'the hosts are still stored after a PUT without any');

        await expectStored(api, other, 'the PUTs changed another target');
    } finally {
        await cleanup(api, [original, other]);
    }
});
