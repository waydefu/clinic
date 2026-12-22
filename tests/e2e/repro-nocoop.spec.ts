import { measure } from './support/stall-repro';

measure({ name: 'drain-f', drain: true, count: Number(process.env.N ?? 1000) });
