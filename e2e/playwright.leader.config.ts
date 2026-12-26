/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
import { defineConfig } from '@playwright/test';
import base from './playwright.config';

// The leader specs need the 3-node cluster of `NODES=3 k8s/kind-start.sh`, and
// restart everything on it: they run alone, one at a time and without retries.
// Each spec opens the desktop and the mobile UI of every node itself.
export default defineConfig({
    ...base,
    fullyParallel: false,
    workers: 1,
    retries: 0,
    projects: [{ name: 'leader', testDir: './tests/leader' }]
});
