import { measure } from './support/stall-repro';

measure({ name: 'interrupt-noroute', route: false, count: Number(process.env.N ?? 1500) });
